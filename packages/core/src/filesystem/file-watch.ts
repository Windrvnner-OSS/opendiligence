export * as FileWatch from "./file-watch.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { FileSystem } from "@opencode/schema/filesystem"
import type { Location } from "@opencode/schema/location"
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect"
import { Bus } from "../bus.js"
import { Watcher } from "./watcher.js"

export const TTL = Duration.hours(24)
export const SWEEP_INTERVAL = Duration.minutes(5)
export const MAX_PER_LOCATION = 256
// Alerts alone miss a colleague's edit on a network share, which may send none.
// Each watch also compares the file's size and modification time this often.
export const POLL_INTERVAL = Duration.seconds(10)
const missing = "missing"

export class DisabledError extends Schema.TaggedError<DisabledError>()("FileWatch.DisabledError", {}) {
  override get message() {
    return "File watching is disabled"
  }
}

export type Input = {
  readonly location: Location.Ref
  /** Absolute path of the file to watch. */
  readonly file: string
}

export interface Interface {
  /** Starts watching a file, or resets its expiry when it is already watched. */
  readonly watch: (input: Input) => Effect.Effect<void, DisabledError>
  readonly unwatch: (input: Input) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/FileWatch") {}

export const Options = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
})
export type Options = typeof Options.Type

type Entry = {
  expires: number
  scope: Scope.Closeable
  ready: Effect.Effect<unknown>
  /** Asks for change alerts again if they ended. */
  listen: Effect.Effect<void>
}

// Global rather than location-scoped so watches outlive idle location eviction.
export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      if (options?.enabled === false) {
        return Service.of({ watch: () => Effect.fail(new DisabledError()), unwatch: () => Effect.void })
      }
      const watcher = yield* Watcher.Service
      const bus = yield* Bus.Service
      const fs = yield* FSUtil.Service
      const scope = yield* Effect.scope
      const lock = yield* Semaphore.make(1)
      const locations = new Map<string, Map<string, Entry>>()
      const locationKey = (location: Location.Ref) => JSON.stringify([location.directory, location.workspaceID])

      const remove = (key: string, file: string) => {
        const files = locations.get(key)
        const entry = files?.get(file)
        if (!files || !entry) return
        files.delete(file)
        if (files.size === 0) locations.delete(key)
        return entry
      }

      const stop = (key: string, file: string) =>
        Effect.suspend(() => {
          const entry = remove(key, file)
          if (!entry) return Effect.void
          return Scope.close(entry.scope, Exit.void)
        })

      // Undefined when the file can't be checked now, for example on a share that stopped answering.
      const stamp = (file: string) =>
        fs.stat(file).pipe(
          Effect.map((info): string | undefined => `${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}`),
          Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? missing : undefined)),
        )

      const start = Effect.fnUntraced(function* (key: string, input: Input) {
        const child = yield* Scope.fork(scope)
        const comparing = yield* Semaphore.make(1)
        // The file as last reported, and whether the timer was first to report it.
        let seen: string | undefined
        let timed = false
        const compare = (alert: boolean) =>
          comparing.withPermit(
            Effect.gen(function* () {
              const current = yield* stamp(input.file)
              const reported = current === seen && (!alert || timed)
              // One alert is the edit the timer reported. The next is another edit, even with the same size and time.
              if (alert) timed = false
              if (current === undefined ? !alert : reported) return
              if (current !== undefined) seen = current
              timed = !alert
              yield* bus.publish(
                FileSystem.Event.Changed,
                { file: input.file, event: current === missing ? "unlink" : "change" },
                { location: input.location },
              )
            }),
          )
        const found = yield* comparing
          .withPermit(Effect.map(stamp(input.file), (current) => void (seen = current)))
          .pipe(Effect.forkIn(child, { startImmediately: true }))
        // The timer lives in the watch's scope, so it stops when the watch is removed. It goes on when alerts
        // end or never start: a share that can't be watched for changes is where it is needed most.
        yield* compare(false).pipe(Effect.delay(POLL_INTERVAL), Effect.forever, Effect.forkIn(child))
        let listening = false
        const listen = Effect.suspend(() => {
          if (listening) return Effect.void
          listening = true
          return Effect.gen(function* () {
            const updates = yield* watcher.subscribe({
              path: input.file,
              type: "file",
              root: input.location.directory,
            })
            yield* Stream.runForEach(updates, () => compare(true))
          }).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.logError("file watch failed", { file: input.file, cause }),
            ),
            // Alerts ended or failed (e.g. the directory vanished): the next watch asks for them again.
            Effect.andThen(Effect.sync(() => void (listening = false))),
            Effect.forkIn(child, { startImmediately: true }),
            Effect.asVoid,
          )
        })
        yield* listen
        return { scope: child, ready: Fiber.await(found), listen }
      })

      const sweep = lock.withPermit(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const expired = [...locations].flatMap(([key, files]) =>
            [...files].filter(([, entry]) => entry.expires <= now).map(([file]) => [key, file] as const),
          )
          yield* Effect.forEach(expired, ([key, file]) => stop(key, file), { discard: true })
        }),
      )
      yield* sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)), Effect.forkScoped)

      return Service.of({
        watch: (input) =>
          lock
            .withPermit(
              Effect.gen(function* () {
                const key = locationKey(input.location)
                const expires = (yield* Clock.currentTimeMillis) + Duration.toMillis(TTL)
                const existing = locations.get(key)?.get(input.file)
                if (existing) {
                  existing.expires = expires
                  yield* existing.listen
                  return existing
                }
                const full = locations.get(key)
                if (full && full.size >= MAX_PER_LOCATION) {
                  const soonest = [...full].reduce((a, b) => (b[1].expires < a[1].expires ? b : a))
                  yield* stop(key, soonest[0])
                }
                const entry = { expires, ...(yield* start(key, input)) }
                const files = locations.get(key) ?? new Map<string, Entry>()
                files.set(input.file, entry)
                locations.set(key, files)
                return entry
              }),
            )
            // Every change after this returns is reported. Waiting outside the lock lets a share
            // that stalls hold up only its own files.
            .pipe(
              Effect.flatMap((entry) => entry.ready),
              Effect.asVoid,
            ),
        unwatch: (input) => lock.withPermit(stop(locationKey(input.location), input.file)),
      })
    }),
  )

export function configured(options?: Options) {
  return makeGlobalNode({ service: Service, layer: layer(options), deps: [Watcher.node, Bus.node, FSUtil.node] })
}

export const node = configured()
