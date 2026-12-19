import assert from "node:assert/strict"
import { mkdir, realpath } from "node:fs/promises"
import path from "node:path"
import { NodeServices } from "@effect/platform-node"
import { Installation } from "@opencode/core/diligence/installation"
import { Hash } from "@opencode/util/hash"
import { Effect } from "effect"
import { HttpServer } from "effect/http"

const home = await realpath(process.cwd())
const root = path.join(home, ".opendiligence")
const id = crypto.randomUUID()
const profile = path.join(root, id)
const room = path.join(home, id)
await mkdir(profile, { recursive: true })
await mkdir(room)
const file = path.join(root, "installation.json")
const text = JSON.stringify({ id, state: "setup" })
await Bun.write(file, text)
let receipt = Hash.sha256(text)
await Installation.protect(file, {
  read: async () => receipt,
  save: async (next) => {
    receipt = next
  },
})
process.chdir(profile)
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
  const watch = new URL("/api/experimental/fs/watch", url)
  watch.searchParams.set("location[directory]", process.cwd())
  const routes = [
    { method: "POST", target: watch, expected: 204 },
    { method: "DELETE", target: watch, expected: 204 },
    { method: "GET", target: new URL("/api/experimental/media/" + "a".repeat(64), url), expected: 404 },
    { method: "POST", target: new URL("/api/experimental/job/ses_1/cancel", url), expected: 204 },
  ]
  const request = (route: (typeof routes)[number], headers: Record<string, string>) =>
    Effect.promise(async () => {
      const response = await fetch(route.target, {
        method: route.method,
        headers: { ...headers, "content-type": "application/json" },
        body: route.target === watch ? JSON.stringify({ path: "note.txt" }) : undefined,
        redirect: "error",
      })
      await response.body?.cancel()
      return response.status
    })
  for (const route of routes) assert.equal(yield* request(route, auth), 403)
  yield* Effect.promise(async () => {
    await Bun.write("note.txt", "test")
    await Installation.lock(Installation.prepare("openai", { type: "key", key: "test" }))
    assert.equal((await Installation.verified())?.state, "locked")
  })
  yield* Effect.promise(async () => {
    const read = async (route: string, directory?: string) => {
      const response = await fetch(new URL(route, url), {
        headers: directory ? { ...auth, "x-opencode-directory": encodeURIComponent(directory) } : auth,
      })
      assert.equal(response.status, 200, route)
      return response.json()
    }
    assert.equal((await read("/api/location")).directory, profile)
    assert.deepEqual(await read("/api/project"), [])
    await read("/api/location", room)
    assert.deepEqual((await read("/api/project")).map((project: { canonical: string }) => project.canonical), [room])
  })
  for (const route of routes) {
    assert.equal(yield* request(route, {}), 401)
    assert.equal(yield* request(route, { ...auth, origin: "https://example.invalid" }), 403)
    assert.equal(yield* request(route, auth), route.expected, route.method + " " + route.target.pathname)
  }
  receipt = Hash.sha256("lost")
  for (const route of routes) assert.equal(yield* request(route, auth), 403)
  assert.equal(yield* status(auth), 403)
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise)
