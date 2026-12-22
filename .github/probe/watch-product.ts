// Opens and closes the product's own directory watches while files change, letting events arrive on most rounds.
import { Effect, Fiber, Layer, Stream } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Watcher } from "@opencode/core/filesystem/watcher"
const seconds = Number(process.argv[2])
const layer = Watcher.layer().pipe(Layer.provide(Watcher.nativeLayer))
let rounds = 0
let events = 0
const round = Effect.gen(function* () {
  const watcher = yield* Watcher.Service
  const dirs = Array.from({ length: 4 }, () => fs.mkdtempSync(path.join(os.tmpdir(), "watch-")))
  const fibers = yield* Effect.forEach(dirs, (dir) =>
    watcher.subscribe({ path: dir, type: "directory", ignore: ["node_modules"] }).pipe(
      Effect.flatMap(Stream.runForEach(() => Effect.sync(() => void events++))),
      Effect.forkChild({ startImmediately: true }),
    ),
  )
  yield* Effect.sleep("1 millis")
  dirs.forEach((dir) => { for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, `f${i}`), "x") })
  yield* Effect.sleep(`${rounds % 4 * 5} millis`)
  dirs.forEach((dir) => fs.writeFileSync(path.join(dir, "last"), "x"))
  if (rounds % 5 === 0) dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
  yield* Effect.forEach(fibers, Fiber.interrupt, { concurrency: "unbounded" })
  dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
  rounds++
})
const end = Date.now() + seconds * 1000
await Effect.runPromise(round.pipe(Effect.repeat({ while: () => Date.now() < end }), Effect.provide(layer)))
console.log(`LOOP product survived ${seconds}s: ${rounds} rounds, ${rounds * 4} watches, ${events} events`)
process.exit(0)
