import assert from "node:assert/strict"
import path from "node:path"
import { NodeServices } from "@effect/platform-node"
import { Installation } from "@opencode/core/diligence/installation"
import { Hash } from "@opencode/util/hash"
import { Effect } from "effect"
import { HttpServer } from "effect/http"

const file = path.resolve("installation.json")
const text = JSON.stringify({ id: crypto.randomUUID(), state: "setup" })
await Bun.write(file, text)
let receipt = Hash.sha256(text)
await Installation.protect(file, {
  read: async () => receipt,
  save: async (next) => {
    receipt = next
  },
})
const { start } = await import("../../src/process")
const options = {
  hostname: "127.0.0.1",
  port: 0,
  password: "test",
  database: { path: ":memory:" },
  models: { fetch: false },
}
await Effect.gen(function* () {
  receipt = Hash.sha256("wrong")
  const refused = yield* start<never, never>(options).pipe(Effect.result)
  assert.equal(refused._tag, "Failure")
  receipt = Hash.sha256(text)
  const server = yield* start<never, never>(options)
  const url = new URL("/api/info", HttpServer.formatAddress(server.address))
  const status = (headers: Record<string, string>) =>
    Effect.promise(async () => {
      const response = await fetch(url, { headers, redirect: "error" })
      await response.body?.cancel()
      return response.status
    })
  const auth = { authorization: "Basic " + btoa("opencode:test") }
  assert.equal(yield* status({}), 401)
  assert.equal(yield* status(auth), 200)
  assert.equal(yield* status({ ...auth, origin: "https://example.invalid" }), 403)
  assert.equal(yield* status({ ...auth, origin: "" }), 403)
  receipt = Hash.sha256("lost")
  assert.equal(yield* status(auth), 403)
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise)
