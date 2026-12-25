export * as Watcher from "./watcher.js"

// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper.js"
import type ParcelWatcher from "@parcel/watcher"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Glob } from "@opencode/util/glob"
import { isRecord } from "@opencode/util/record"
import { Cause, Context, Effect, FiberSet, Layer, PubSub, RcMap, Stream } from "effect"
import { lazy } from "../util/lazy.js"
import { watch } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import path from "path"
import loadBinding from "./watcher-binding.js"

const SUBSCRIBE_TIMEOUT_MS = 10_000

const watcher = lazy((): typeof ParcelWatcher | undefined => {
  try {
    return createWrapper(loadBinding()) as typeof ParcelWatcher
  } catch {
    return
  }
})

function getBackend() {
  if (process.platform === "darwin") return "fs-events"
  if (process.platform === "linux") return "inotify"
}

export const hasNativeBinding = () => !!watcher()
export type Update = ParcelWatcher.Event

/**
 * Windows refuses to rename a folder while a watch is open on anything below it, but not while the folder itself is
 * watched. There, a watch with a `root` above its path is opened on that root, so people can still rename it.
 */
type Rooted = { readonly root?: string }

export type WatchInput =
  | ({ readonly path: string; readonly type: "file" } & Rooted)
  | { readonly path: string; readonly type: "entries"; readonly names: readonly string[] }
  | ({ readonly path: string; readonly type: "directory"; readonly ignore?: readonly string[] } & Rooted)

type Subscription = {
  readonly unsubscribe: () => Promise<void>
  /** Backend name for logging, e.g. "node" or "fs-events". */
  readonly backend?: string
}

type Target = {
  readonly target: string
  readonly ignore: readonly string[]
  readonly root?: string
} & (
  | { readonly type: "entries"; readonly names: readonly string[] }
  | { readonly type: "file" | "directory"; readonly names?: readonly string[] }
)

export interface NativeInterface {
  readonly subscribe: (
    input: Target & { readonly publish: (update: Update) => void },
  ) => Effect.Effect<Subscription | undefined>
}

/** Uses fs.watch for immediate entries, and Parcel for recursive directories except on Windows. */
export class Native extends Context.Service<Native, NativeInterface>()("@opencode/Watcher/Native") {}

export interface Interface {
  /** onReady runs after native acquisition and listener registration, when the stream is consumed. */
  readonly subscribe: (input: WatchInput, onReady?: Effect.Effect<void>) => Effect.Effect<Stream.Stream<Update>>
}

export interface Options {
  readonly enabled?: boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Watcher") {}

interface TestInterface extends Interface {
  /** Delivers one update to every active watch whose target covers `update.path`. */
  readonly emit: (update: Update) => Effect.Effect<void>
  /** Returns every subscribe call observed so far, in order. */
  readonly subscriptions: () => Effect.Effect<readonly WatchInput[]>
}

export class Test extends Context.Service<Test, TestInterface>()("@opencode/Watcher/Test") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      if (options?.enabled === false) {
        return Service.of({ subscribe: () => Effect.succeed(Stream.empty) })
      }
      const native = yield* Native

      // Keys compare structurally (effect Equal), so equivalent watches share one entry.
      const watchers = yield* RcMap.make({
        lookup: (key: Target) =>
          Effect.gen(function* () {
            const pubsub = yield* Effect.acquireRelease(PubSub.unbounded<Update>(), (pubsub) => PubSub.shutdown(pubsub))
            const subscription = yield* Effect.acquireRelease(
              native.subscribe({
                ...key,
                publish: (update) => PubSub.publishUnsafe(pubsub, update),
              }),
              (subscription) =>
                subscription
                  ? Effect.promise(() => subscription.unsubscribe()).pipe(
                      Effect.ignoreCause,
                      Effect.andThen(Effect.logInfo("watcher stopped", { path: key.target, type: key.type })),
                    )
                  : Effect.void,
              // Native subscription may stay pending up to SUBSCRIBE_TIMEOUT_MS;
              // scope shutdown must not wait behind an uninterruptible acquisition.
              { interruptible: true },
            )
            if (!subscription) {
              // Unsupported backend: end subscriber streams instead of hanging them.
              yield* PubSub.shutdown(pubsub)
              return pubsub
            }
            yield* Effect.logInfo("watcher started", {
              path: key.target,
              type: key.type,
              backend: subscription.backend,
              ignores: key.ignore.length,
            })
            return pubsub
          }),
      })

      const subscribe = Effect.fnUntraced(function* (input: WatchInput, onReady: Effect.Effect<void> = Effect.void) {
        const target = path.resolve(input.path)
        const ignore = [...new Set(input.type === "directory" ? (input.ignore ?? []) : [])].toSorted()
        const names = [...new Set(input.type === "entries" ? input.names : [])].toSorted()
        const root = input.type !== "entries" && input.root ? path.resolve(input.root) : undefined
        yield* Effect.logInfo("watcher subscribe", {
          path: target,
          type: input.type,
          ignores: ignore.length,
        })
        return Stream.unwrap(
          Effect.gen(function* () {
            const pubsub = yield* RcMap.get(watchers, { type: input.type, target, ignore, names, root })
            const subscription = yield* PubSub.subscribe(pubsub)
            if (yield* PubSub.isShutdown(pubsub)) return Stream.empty
            yield* onReady
            return Stream.fromSubscription(subscription)
          }),
        )
      })

      return Service.of({ subscribe })
    }),
  )

/** Real subscription lifecycle with in-memory, path-filtered event delivery. */
export const testLayer = Layer.effectContext(
  Effect.gen(function* () {
    const subscriptions: WatchInput[] = []
    const active = new Map<(update: Update) => void, (path: string) => boolean>()
    const native = Native.of({
      subscribe: (input) =>
        Effect.sync(() => {
          subscriptions.push(
            input.type === "file"
              ? { path: input.target, type: "file" }
              : input.type === "entries"
                ? { path: input.target, type: "entries", names: input.names }
                : input.ignore.length > 0
                  ? { path: input.target, type: "directory", ignore: input.ignore }
                  : { path: input.target, type: "directory" },
          )
          // Ignore entries resolve against the target like the parcel wrapper's
          // literal paths. Glob entries resolve to paths nothing lives under, so
          // they are inert here rather than compiled the way parcel compiles them.
          const ignored = input.ignore.map((entry) => path.resolve(input.target, entry))
          active.set(input.publish, (target) => {
            if (input.type === "file") return target === input.target
            if (input.type === "entries")
              return path.dirname(target) === input.target && input.names.includes(path.basename(target))
            return FSUtil.contains(input.target, target) && !ignored.some((entry) => FSUtil.contains(entry, target))
          })
          return {
            unsubscribe: () => {
              active.delete(input.publish)
              return Promise.resolve()
            },
          }
        }),
    })
    const context = yield* Layer.build(layer().pipe(Layer.provide(Layer.succeed(Native, native))))
    const test = Test.of({
      subscribe: Context.get(context, Service).subscribe,
      emit: (update) =>
        Effect.sync(() => {
          const target = path.resolve(update.path)
          active.forEach((matches, publish) => {
            if (matches(target)) publish(update)
          })
        }),
      subscriptions: () => Effect.sync(() => [...subscriptions]),
    })
    return Context.empty().pipe(Context.add(Service, test), Context.add(Test, test))
  }),
)

export const nativeLayer = Layer.effect(
  Native,
  Effect.gen(function* () {
    // Native callbacks log through the layer's context, and their fibers end with it.
    const runFork = yield* FiberSet.makeRuntime()
    return Native.of({
      subscribe: (input) => {
        if (process.platform === "win32" && input.root && FSUtil.contains(input.root, input.target))
          return watchTree(input.root, input.ignore, input.publish, runFork, input.target)
        if (input.type === "file" || input.type === "entries") {
          const directory = input.type === "file" ? path.dirname(input.target) : input.target
          const names = new Set(input.type === "file" ? [path.basename(input.target)] : input.names)
          return Effect.try({
            try: () =>
              watch(directory, { recursive: false }, (_event, file) => {
                if (file && !names.has(file)) return
                for (const name of file ? [file] : names) {
                  input.publish({ path: path.join(directory, name), type: "update" })
                }
              }),
            catch: (error) => error,
          }).pipe(
            Effect.map((subscription): Subscription => {
              subscription.on("error", (error: unknown) =>
                runFork(Effect.logError("watcher callback failed", { path: directory, error })),
              )
              return { unsubscribe: () => Promise.resolve(subscription.close()), backend: "node" }
            }),
            // A missing directory (ENOENT) ends subscriber streams instead of crashing the watch.
            Effect.catch((error) =>
              isRecord(error) && error.code === "ENOENT"
                ? Effect.undefined
                : Effect.logError("failed to watch directory", { path: directory, error }).pipe(Effect.as(undefined)),
            ),
          )
        }
        if (process.platform === "win32") return watchTree(input.target, input.ignore, input.publish, runFork)
        return subscribeDirectory(watcher(), getBackend(), input.target, input.ignore, input.publish, runFork)
      },
    })
  }),
)

const nativeNode = makeGlobalNode({ service: Native, layer: nativeLayer, deps: [] })

export function configured(options?: Options) {
  return makeGlobalNode({ service: Service, layer: layer(options), deps: [nativeNode] })
}

export const node = configured()

/**
 * Windows only. Parcel's Windows backend frees a watch while the system can still complete its pending read, which
 * crashes the process (its 2.6.0 still does). fs.watch waits for that read.
 */
function watchTree(
  directory: string,
  ignore: readonly string[],
  publish: (update: Update) => void,
  runFork: (effect: Effect.Effect<void>) => unknown,
  /** The path below `directory` to report on: itself, what is in it, and the folders it is in. */
  target = directory,
): Effect.Effect<Subscription | undefined> {
  // Like Parcel, an entry covers the path it names and everything below it, and a glob covers the folder itself.
  const ignored = ignore.map((entry) => {
    const matches = Glob.matcher(entry.replaceAll("\\", "/"))
    const literal = path.resolve(target, entry)
    return (file: string) => {
      const relative = path.relative(target, file).replaceAll("\\", "/")
      return FSUtil.contains(literal, file) || matches(relative) || matches(`${relative}/`)
    }
  })
  const skipped = (file: string) =>
    (!FSUtil.contains(target, file) && !FSUtil.contains(file, target)) || ignored.some((matches) => matches(file))
  const report = (update: Update) => {
    if (!skipped(update.path)) publish(update)
  }
  // The folder's own entries, to tell which ones a dropped burst removed.
  const entries = new Set<string>()
  const list = (found: (names: readonly string[]) => void) => readdir(directory).then(found, () => {})
  return Effect.try({
    try: () => {
      const subscription = watch(directory, { recursive: true }, (event, file) => {
        // The system drops a burst that outgrows its buffer and reports no name: anything may have changed.
        if (!file) {
          publish({ path: directory, type: "update" })
          void list((names) => {
            const removed = entries.difference(new Set(names))
            removed.forEach((name) => entries.delete(name))
            names.forEach((name) => entries.add(name))
            removed.forEach((name) => report({ path: path.join(directory, name), type: "delete" }))
            names.forEach((name) => report({ path: path.join(directory, name), type: "update" }))
          })
          return
        }
        // Only the watched folder's own removal is reported as a full path, over and over until the watch closes.
        if (path.isAbsolute(file)) {
          subscription.close()
          return publish({ path: directory, type: "delete" })
        }
        const changed = path.join(directory, file)
        if (skipped(changed)) return
        void stat(changed).then(
          (info) => {
            if (path.dirname(file) === ".") entries.add(file)
            if (event === "rename") return publish({ path: changed, type: "create" })
            // A folder changes whenever its entries do, and those are reported themselves.
            if (!info.isDirectory()) publish({ path: changed, type: "update" })
          },
          () => {
            entries.delete(file)
            publish({ path: changed, type: "delete" })
          },
        )
      })
      subscription.on("error", (error: unknown) =>
        runFork(Effect.logError("watcher callback failed", { path: directory, error })),
      )
      return { unsubscribe: () => Promise.resolve(subscription.close()), backend: "node" }
    },
    catch: (error) => error,
  }).pipe(
    Effect.tap((subscription) =>
      Effect.promise(() => list((names) => names.forEach((name) => entries.add(name)))).pipe(
        Effect.onInterrupt(() => Effect.promise(() => subscription.unsubscribe())),
      ),
    ),
    Effect.catch((error) =>
      Effect.logError("failed to subscribe", { directory, cause: error }).pipe(Effect.as(undefined)),
    ),
  )
}

function subscribeDirectory(
  native: typeof ParcelWatcher | undefined,
  backend: ParcelWatcher.BackendType | undefined,
  directory: string,
  ignore: readonly string[],
  publish: (update: Update) => void,
  runFork: (effect: Effect.Effect<void>) => unknown,
): Effect.Effect<Subscription | undefined> {
  if (!native || !backend) {
    return Effect.logError("watcher backend not supported", { directory, platform: process.platform }).pipe(
      Effect.as(undefined),
    )
  }
  const callback: ParcelWatcher.SubscribeCallback = (error, updates) => {
    if (error) runFork(Effect.logError("watcher callback failed", { error }))
    for (const update of updates) publish(update)
  }
  // Copy `ignore`: it aliases the RcMap key, whose structural hash is cached,
  // so the array handed to native code must never be the mutable original.
  const pending = native.subscribe(directory, callback, { ignore: [...ignore], backend })
  return Effect.promise(() => pending).pipe(
    Effect.map((subscription) => ({ unsubscribe: () => subscription.unsubscribe(), backend })),
    // Interruption (including the timeout below) abandons the pending native
    // subscription, so close it once it eventually resolves.
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        pending.then((subscription) => subscription.unsubscribe()).catch(() => {})
      }),
    ),
    Effect.timeout(SUBSCRIBE_TIMEOUT_MS),
    Effect.catchCause((cause) =>
      Effect.logError("failed to subscribe", {
        directory,
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(undefined)),
    ),
  )
}
