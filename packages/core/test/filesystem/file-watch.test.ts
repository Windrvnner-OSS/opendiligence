import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Duration, Effect, Fiber, Layer, Option, PlatformError, Schedule, Stream } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { FileWatch } from "@opencode/core/filesystem/file-watch"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { FileSystem } from "@opencode/schema/filesystem"
import { AbsolutePath } from "@opencode/core/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "../fixture/tmpdir"
import { advance, drain } from "../lib/clock"
import { testEffect } from "../lib/effect"

const services = AppNodeBuilder.build(LayerNode.group([FSUtil.node, Bus.node]))
const it = testEffect(Layer.provideMerge(FileWatch.layer(), Watcher.testLayer).pipe(Layer.provideMerge(services)))
const native = testEffect(
  FileWatch.layer().pipe(
    Layer.provideMerge(Watcher.layer().pipe(Layer.provide(Watcher.nativeLayer))),
    Layer.provideMerge(services),
  ),
)
const describeNative = process.env.CI ? describe.skip : describe

const location = { directory: AbsolutePath.make("/project") }
const file = (name: string) => ({ location, file: path.join(location.directory, name) })

const subscriptions = Effect.gen(function* () {
  const test = yield* Watcher.Test
  return (yield* test.subscriptions()).length
})

describe("FileWatch", () => {
  it.effect("shares one watch per file and resubscribes after unwatch", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      yield* fileWatch.watch(file("a.ts"))
      yield* fileWatch.watch(file("a.ts"))
      expect(yield* subscriptions).toBe(1)
      yield* fileWatch.unwatch(file("a.ts"))
      yield* fileWatch.watch(file("a.ts"))
      expect(yield* subscriptions).toBe(2)
    }),
  )

  it.effect("expires a watch after 24 hours unless it is watched again", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      yield* fileWatch.watch(file("a.ts"))
      yield* fileWatch.watch(file("b.ts"))
      yield* TestClock.adjust(Duration.hours(23))
      yield* fileWatch.watch(file("a.ts"))
      yield* TestClock.adjust(Duration.hours(2))
      expect(yield* subscriptions).toBe(2)
      yield* fileWatch.watch(file("a.ts"))
      expect(yield* subscriptions).toBe(2)
      yield* fileWatch.watch(file("b.ts"))
      expect(yield* subscriptions).toBe(3)
    }),
  )

  it.effect("evicts the watch closest to expiring when a location is full", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      yield* fileWatch.watch(file("oldest.ts"))
      yield* TestClock.adjust(Duration.minutes(1))
      yield* Effect.forEach(
        Array.from({ length: FileWatch.MAX_PER_LOCATION - 1 }, (_, index) => file(`${index}.ts`)),
        (input) => fileWatch.watch(input),
        { discard: true },
      )
      yield* fileWatch.watch({ location: { directory: AbsolutePath.make("/other") }, file: "/other/a.ts" })
      expect(yield* subscriptions).toBe(FileWatch.MAX_PER_LOCATION + 1)
      yield* fileWatch.watch(file("newest.ts"))
      yield* fileWatch.watch(file("0.ts"))
      expect(yield* subscriptions).toBe(FileWatch.MAX_PER_LOCATION + 2)
      yield* fileWatch.watch(file("oldest.ts"))
      expect(yield* subscriptions).toBe(FileWatch.MAX_PER_LOCATION + 3)
    }),
  )

  it.effect("publishes filesystem.changed on the watch's location", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      const test = yield* Watcher.Test
      const bus = yield* Bus.Service
      const tmp = yield* tmpdirScoped()
      const target = path.join(tmp.path, "a.ts")
      yield* Effect.promise(() => fs.writeFile(target, "a"))
      const input = { location: { directory: AbsolutePath.make(tmp.path) }, file: target }
      const first = yield* Deferred.make<void>()
      const events = yield* bus.subscribe(FileSystem.Event.Changed).pipe(
        Stream.tap(() => Deferred.succeed(first, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* fileWatch.watch(input)
      yield* test.emit({ path: target, type: "update" })
      // The watch checks whether the file exists when it handles an update, so remove it only once the first is published.
      yield* Deferred.await(first)
      yield* Effect.promise(() => fs.rm(target))
      yield* test.emit({ path: target, type: "update" })
      const received = yield* Fiber.join(events)
      expect(received.map((event) => ({ directory: event.location?.directory, ...event.data }))).toEqual([
        { directory: AbsolutePath.make(tmp.path), file: target, event: "change" },
        { directory: AbsolutePath.make(tmp.path), file: target, event: "unlink" },
      ])
    }),
  )

  // A network share may send no alert for a colleague's edit, so size and time are compared on a timer.
  it.effect("publishes a change seen only in the file's size and time", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      const bus = yield* Bus.Service
      const tmp = yield* tmpdirScoped()
      const target = path.join(tmp.path, "a.ts")
      yield* Effect.promise(() => fs.writeFile(target, "a"))
      const events = yield* bus
        .subscribe(FileSystem.Event.Changed)
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      yield* fileWatch.watch({ location: { directory: AbsolutePath.make(tmp.path) }, file: target })
      yield* TestClock.adjust(FileWatch.POLL_INTERVAL)
      yield* Effect.promise(() => fs.writeFile(target, "edited by a colleague"))
      yield* TestClock.adjust(FileWatch.POLL_INTERVAL)
      expect((yield* Fiber.join(events)).map((event) => event.data)).toEqual([{ file: target, event: "change" }])
    }),
  )
})

// A share answers for a file with its modification time, says it is gone, fails, or does not answer at all.
type Answer = number | "gone" | "error" | "stalled"
const answers = new Map<string, Answer>()
const share = testEffect(
  FileWatch.layer().pipe(
    Layer.provideMerge(Watcher.testLayer),
    Layer.provide(
      Layer.effect(
        FSUtil.Service,
        Effect.gen(function* () {
          const fs = yield* FSUtil.Service
          const info = yield* fs.stat(import.meta.path)
          const stat = (file: string) => {
            const answer = answers.get(file)
            if (answer === "stalled") return Effect.never
            if (typeof answer === "number") return Effect.succeed({ ...info, mtime: Option.some(new Date(answer)) })
            return Effect.fail(
              PlatformError.systemError({
                _tag: answer === "error" ? "Unknown" : "NotFound",
                module: "FileSystem",
                method: "stat",
              }),
            )
          }
          return FSUtil.Service.of({
            ...fs,
            stat,
            existsSafe: (file) => Effect.isSuccess(stat(file)),
          })
        }),
      ).pipe(Layer.provide(services)),
    ),
    Layer.provideMerge(services),
  ),
)

describe("FileWatch on a network share", () => {
  const input = file("model.xlsx")
  const watched = Effect.gen(function* () {
    const fileWatch = yield* FileWatch.Service
    const watcher = yield* Watcher.Test
    const bus = yield* Bus.Service
    const events: string[] = []
    answers.set(input.file, 1)
    yield* bus.subscribe(FileSystem.Event.Changed).pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event.data.event))),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* fileWatch.watch(input)
    return {
      events,
      alert: watcher.emit({ path: input.file, type: "update" }).pipe(Effect.andThen(drain)),
      timer: TestClock.adjust(FileWatch.POLL_INTERVAL).pipe(Effect.andThen(drain)),
    }
  })

  share.effect("reports one edit once, whether the alert or the timer notices it first", () =>
    Effect.gen(function* () {
      const { events, alert, timer } = yield* watched
      answers.set(input.file, 2)
      yield* alert
      yield* timer
      expect(events).toEqual(["change"])
      answers.set(input.file, 3)
      yield* timer
      yield* alert
      yield* timer
      expect(events).toEqual(["change", "change"])
      answers.set(input.file, 4)
      yield* alert
      expect(events).toEqual(["change", "change", "change"])
    }),
  )

  // A sync tool can replace a file and keep its size and time, so only the alert tells.
  share.effect("the alert for an edit the timer reported hides only that edit", () =>
    Effect.gen(function* () {
      const { events, alert, timer } = yield* watched
      answers.set(input.file, 2)
      yield* timer
      yield* alert
      expect(events).toEqual(["change"])
      yield* alert
      expect(events).toEqual(["change", "change"])
    }),
  )

  share.effect("a share that does not answer is not a deleted file", () =>
    Effect.gen(function* () {
      const { events, timer } = yield* watched
      answers.set(input.file, "error")
      yield* timer
      answers.set(input.file, 1)
      yield* timer
      expect(events).toEqual([])
      answers.set(input.file, "gone")
      yield* timer
      yield* timer
      expect(events).toEqual(["unlink"])
      answers.set(input.file, 1)
      yield* timer
      expect(events).toEqual(["unlink", "change"])
    }),
  )

  share.effect("a stalled share holds up only its own file", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      const stalled = file("stalled.xlsx")
      answers.set(stalled.file, "stalled")
      answers.set(input.file, 1)
      yield* Effect.forkScoped(fileWatch.watch(stalled), { startImmediately: true })
      const other = yield* Effect.forkScoped(fileWatch.watch(input), { startImmediately: true })
      yield* drain
      expect(other.pollUnsafe()).toBeDefined()
      expect(yield* subscriptions).toBe(2)
      yield* fileWatch.unwatch(stalled)
    }),
  )
})

describe("FileWatch dead watches", () => {
  const counts = { subscribes: 0 }
  // A native watch that cannot start, like one on a directory that no longer exists.
  const failing = testEffect(
    FileWatch.layer().pipe(
      Layer.provide(
        Watcher.layer().pipe(
          Layer.provide(
            Layer.succeed(
              Watcher.Native,
              Watcher.Native.of({ subscribe: () => Effect.sync(() => void counts.subscribes++) }),
            ),
          ),
        ),
      ),
      Layer.provideMerge(services),
    ),
  )
  failing.effect("starts a new watch when the previous one ended", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      yield* fileWatch.watch(file("a.ts"))
      yield* Effect.repeat(Effect.yieldNow, { times: 10 })
      yield* fileWatch.watch(file("a.ts"))
      expect(counts.subscribes).toBe(2)
    }),
  )

  // The timer is all that is left on a share that can't be watched for changes.
  failing.effect("still notices edits, also after the file is watched again", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      const bus = yield* Bus.Service
      const tmp = yield* tmpdirScoped()
      const target = path.join(tmp.path, "a.ts")
      const input = { location: { directory: AbsolutePath.make(tmp.path) }, file: target }
      const events: string[] = []
      yield* Effect.promise(() => fs.writeFile(target, "a"))
      yield* bus.subscribe(FileSystem.Event.Changed).pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(event.data.event))),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* fileWatch.watch(input)
      yield* Effect.promise(() => fs.writeFile(target, "edited by a colleague"))
      // An edit made between two checks is not lost when the file is watched again.
      yield* fileWatch.watch(input)
      yield* TestClock.adjust(FileWatch.POLL_INTERVAL)
      yield* advance(() => events.length > 0)
      yield* TestClock.adjust(FileWatch.POLL_INTERVAL)
      yield* drain
      expect(events).toEqual(["change"])
    }),
  )

  const failures = { subscribes: 0 }
  const broken = testEffect(
    FileWatch.layer().pipe(
      Layer.provide(
        Layer.succeed(
          Watcher.Service,
          Watcher.Service.of({
            subscribe: () => Effect.sync(() => (failures.subscribes++, Stream.die(new Error("watch failed")))),
          }),
        ),
      ),
      Layer.provide(services),
    ),
  )
  broken.effect("starts a new watch when the previous one failed", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      yield* fileWatch.watch(file("a.ts"))
      yield* Effect.repeat(Effect.yieldNow, { times: 10 })
      yield* fileWatch.watch(file("a.ts"))
      expect(failures.subscribes).toBe(2)
    }),
  )
})

describe("FileWatch disabled", () => {
  const disabled = testEffect(
    FileWatch.layer({ enabled: false }).pipe(Layer.provide(Watcher.testLayer), Layer.provide(services)),
  )
  disabled.effect("fails watch requests", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      const error = yield* fileWatch.watch(file("a.ts")).pipe(Effect.flip)
      expect(error).toBeInstanceOf(FileWatch.DisabledError)
    }),
  )
})

describeNative("FileWatch native", () => {
  native.live("reports in-place edits and atomic temp + rename saves", () =>
    Effect.gen(function* () {
      const fileWatch = yield* FileWatch.Service
      const bus = yield* Bus.Service
      const tmp = yield* tmpdirScoped()
      const target = path.join(tmp.path, "a.ts")
      yield* Effect.promise(() => fs.writeFile(target, "start"))
      yield* fileWatch.watch({ location: { directory: AbsolutePath.make(tmp.path) }, file: target })

      const changed = (write: () => Promise<void>) =>
        Effect.gen(function* () {
          const seen = yield* Deferred.make<void>()
          const listener = yield* bus.subscribe(FileSystem.Event.Changed).pipe(
            Stream.filter((event) => event.data.file === target && event.data.event === "change"),
            Stream.runForEach(() => Deferred.succeed(seen, undefined)),
            Effect.forkScoped({ startImmediately: true }),
          )
          // Native watches arm asynchronously, so repeat the write until one is seen.
          const writes = yield* Effect.promise(write).pipe(
            Effect.repeat(Schedule.spaced("20 millis")),
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Deferred.await(seen).pipe(
            Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(new Error("no change event")) }),
            Effect.ensuring(Fiber.interrupt(writes)),
            Effect.ensuring(Fiber.interrupt(listener)),
          )
        })

      yield* changed(() => fs.writeFile(target, `inplace-${Math.random()}`))
      yield* changed(async () => {
        const temp = path.join(tmp.path, `.a.ts.${Math.random().toString(36).slice(2)}.tmp`)
        await fs.writeFile(temp, `atomic-${Math.random()}`)
        await fs.rename(temp, target)
      })
    }),
  )
})
