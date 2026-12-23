import assert from "node:assert/strict"
import { mkdir, realpath } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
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
const refused = process.argv[2] === "wrong-receipt"
let receipt = Hash.sha256(refused ? "wrong" : text)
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
  database: { path: path.join(profile, "installed.db") },
  models: { fetch: false },
}
if (refused) {
  const result = await start<never, never>(options).pipe(
    Effect.result,
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.runPromise,
  )
  assert.equal(result._tag, "Failure")
  process.exit()
}
const auth = { authorization: "Basic " + btoa("opencode:test") }
const api =
  (url: URL) =>
  async (route: string, method: string, body?: object, status = 200) => {
    const response = await fetch(new URL("/api/" + route, url), {
      method,
      headers: { ...auth, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    })
    const value = await response.json()
    assert.equal(response.status, status, `${route}: ${JSON.stringify(value)}`)
    return value
  }
const prompt = (name: string) => ({
  text: "Review " + name,
  files: [{ uri: pathToFileURL(path.join(room, name)).href }],
  resume: false,
})
const select = (...files: string[]) => ({ selection: { files, folders: [] } })
const chat = await Effect.gen(function* () {
  const server = yield* start<never, never>(options)
  const url = new URL("/api/info", HttpServer.formatAddress(server.address))
  const status = (headers: Record<string, string>) =>
    Effect.promise(async () => {
      const response = await fetch(url, { headers, redirect: "error" })
      await response.body?.cancel()
      return response.status
    })
  assert.equal(yield* status({}), 401)
  assert.equal(yield* status(auth), 200)
  assert.equal(yield* status({ ...auth, origin: "https://example.invalid" }), 403)
  assert.equal(yield* status({ ...auth, origin: "" }), 403)
  const watch = new URL("/api/experimental/fs/watch", url)
  watch.searchParams.set("location[directory]", process.cwd())
  const routes = [
    { method: "POST", target: watch, expected: 204 },
    { method: "DELETE", target: watch, expected: 204 },
    { method: "DELETE", target: new URL("/api/experimental/project/project_1/text", url), expected: 204 },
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
    assert.equal(Installation.current()?.state, "locked")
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
    // Rune adds a deal folder with this request.
    assert.equal((await api(url)("experimental/project/open", "POST", { directory: room })).directory, room)
    await read("/api/location", room)
    assert.deepEqual(
      (await read("/api/project")).map((project: { canonical: string }) => project.canonical),
      [room],
    )
  })
  for (const route of routes) {
    assert.equal(yield* request(route, {}), 401)
    assert.equal(yield* request(route, { ...auth, origin: "https://example.invalid" }), 403)
    assert.equal(yield* request(route, auth), route.expected, route.method + " " + route.target.pathname)
  }
  const chat = yield* Effect.promise(async () => {
    const send = api(url)
    await Bun.write(path.join(room, "old.txt"), "withdrawn")
    await Bun.write(path.join(room, "keep.txt"), "retained")
    const project = "project/" + (await send("project", "GET"))[0].id
    await send(project, "PATCH", select("old.txt", "keep.txt"))
    const session = "session/" + (await send("session", "POST", { location: { directory: room } })).data.id
    await send(session + "/prompt", "POST", prompt("old.txt"))
    await send(project, "PATCH", select("keep.txt"))
    return { project, session }
  })
  // Losing the credential store later doesn't stop a service that has started.
  const valid = receipt
  receipt = Hash.sha256("lost")
  assert.equal(yield* status(auth), 200)
  receipt = valid
  return chat
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise)

// Reopen the installed service on the same SQLite database, without ever invoking a provider.
await Effect.gen(function* () {
  const server = yield* start(options, { onListen: () => Effect.succeed(Effect.void) })
  const send = api(new URL(HttpServer.formatAddress(server.address)))
  yield* Effect.promise(async () => {
    await send(chat.session + "/prompt", "POST", prompt("old.txt"), 400)
    await send(chat.session + "/prompt", "POST", prompt("keep.txt"))
    await send(chat.project, "PATCH", select("old.txt", "keep.txt"))
    await send(chat.session + "/prompt", "POST", prompt("old.txt"))
    const queue = await send(chat.session + "/inbox", "GET")
    assert.deepEqual(
      queue.data.map((item: { payload: { text: string } }) => item.payload.text),
      ["Review keep.txt", "Review old.txt"],
    )
    assert.deepEqual((await send(chat.session + "/message", "GET")).data, [])
  })
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise)
