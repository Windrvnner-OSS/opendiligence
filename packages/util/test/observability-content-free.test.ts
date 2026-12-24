import { expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Cause, Effect, Layer, Logger } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileLogger } from "../src/observability/logging.js"

async function logged(effect: Effect.Effect<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-content-free-"))
  await using _ = {
    async [Symbol.asyncDispose]() {
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
  const file = path.join(dir, "opencode.log")
  await effect.pipe(
    Effect.provide(Logger.layer([fileLogger(file, "run-a", true)]).pipe(Layer.provide(NodeFileSystem.layer), Layer.orDie)),
    Effect.scoped,
    Effect.runPromise,
  )
  return await Bun.file(file).text()
}

test("keeps what a provider repeats out of the log, and says what kind of error it was", async () => {
  const provider = Object.assign(new Error("Bad request near: SECRET prompt\n    at SECRET (line.ts:1:1)"), {
    _tag: "InvalidRequest",
    body: "SECRET body",
    code: "SECRET code of several words",
    http: { status: 422 },
    cause: Object.assign(new Error("SECRET cause"), { code: "ECONNRESET", errno: -104 }),
  })
  const log = await logged(
    Effect.gen(function* () {
      yield* Effect.logError("Failed to drain Session", Cause.fail(provider)).pipe(
        Effect.annotateLogs({ sessionID: "ses_1", reason: "SECRET reason" }),
      )
      yield* Effect.logWarning("failed to capture snapshot", { cause: Cause.die(provider), error: "SECRET error" })
      yield* Effect.logWarning(provider)
      yield* Effect.logWarning("Mux link reader failed", provider, "SECRET second message")
    }),
  )
  expect(log).not.toContain("SECRET")
  const lines = log.trim().split("\n")
  expect(lines).toHaveLength(4)
  expect(lines.every((line) => line.includes("InvalidRequest status=422 < Error code=ECONNRESET errno=-104"))).toBe(true)
  expect(lines[0]).toContain('level=ERROR run=run-a message="Failed to drain Session"')
  expect(lines[0]).toContain("sessionID=ses_1 reason=[omitted]")
  expect(lines[0]).toContain("observability-content-free.test.ts")
})

test("keeps identifiers, places and numbers, and drops what a user typed", async () => {
  const log = await logged(
    Effect.logInfo("creating session", { id: "pty_1", args: ["SECRET"], cmd: "SECRET", cwd: "/deals/a", ok: true }).pipe(
      Effect.annotateLogs({ "http.url": "/api/fs/find?query=SECRET", "http.status": 200 }),
    ),
  )
  expect(log).not.toContain("SECRET")
  expect(log).toContain("id=pty_1 args=[omitted] cmd=[omitted] cwd=/deals/a ok=true")
  expect(log).toContain("http.url=/api/fs/find http.status=200")
})
