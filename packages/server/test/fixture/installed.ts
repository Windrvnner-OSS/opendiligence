import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdir, realpath } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { NodeServices } from "@effect/platform-node"
import { Installation } from "@opencode/core/diligence/installation"
import { ProxyLogin } from "@opencode/core/diligence/proxy-login"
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
  database: { path: path.join(profile, "installed.db") },
  models: { fetch: false },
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
const patch = async (url: URL, body: object) => {
  const response = await fetch(new URL("/api/experimental/config", url), {
    method: "PATCH",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, 204, await response.text())
}
const general = { id: "gpt-5.4", providerID: "openai", variant: "high" }
const title = { id: "gpt-6-luna", providerID: "openai" }
/** Waits until a Location's agents have exactly the models chosen in Settings. */
const chosen = async (url: URL, directory?: string, expected: object = { general, title }) => {
  for (const end = Date.now() + 10_000; ; await Bun.sleep(50)) {
    const response = await fetch(new URL("/api/agent", url), {
      headers: directory ? { ...auth, "x-opencode-directory": encodeURIComponent(directory) } : auth,
    })
    const { data }: { data: { id: string; model?: object }[] } = await response.json()
    const models = Object.fromEntries(data.flatMap((agent) => (agent.model ? [[agent.id, agent.model]] : [])))
    if (isDeepStrictEqual(models, expected)) return
    if (Date.now() > end) assert.deepEqual(models, expected)
  }
}
const select = (...files: string[]) => ({ selection: { files, folders: [] } })
const chat = await Effect.gen(function* () {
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
    { method: "GET", target: new URL("/api/experimental/web/picture?url=https://example.test", url), expected: 204 },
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
    // A proxy can need its sign-in before anything can be connected.
    const saved: string[] = []
    await ProxyLogin.open({ read: async () => undefined, save: async (value) => void saved.push(value) })
    const address = "http://proxy.example.test:3128"
    const answer = async (key: string, input: object) => {
      const target = new URL(`/api/integration/${ProxyLogin.id}/connect/key`, url)
      const headers = { ...auth, "content-type": "application/json" }
      const response = await fetch(target, { method: "POST", headers, body: JSON.stringify({ key, answer: input }) })
      assert.equal(response.status, 204, await response.text())
      return JSON.stringify(await api(url)("integration", "GET"))
    }
    const listed = await answer("s3cret", { action: "save", address, username: "jdoe" })
    assert.ok(listed.includes(JSON.stringify([{ address, username: "jdoe", refused: false }])), listed)
    assert.ok(!listed.includes("s3cret"))
    assert.ok(!(await answer("", { action: "remove", address, username: "" })).includes(address))
    assert.deepEqual(saved, [JSON.stringify({ [address]: { username: "jdoe", password: "s3cret" } }), "{}"])
    assert.equal(await Bun.file(file).text(), text)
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
  yield* Effect.promise(async () => {
    // Settings → Roles saves to the profile, and every open deal uses the choice. A deal folder can't make one.
    await Bun.write(
      path.join(room, "opencode.jsonc"),
      JSON.stringify({ agents: { explore: { model: "openai/deal" } } }),
    )
    await patch(url, { agents: { general: { model: "openai/gpt-5.4#high" }, title: { model: "openai/gpt-6-luna" } } })
    // No other agent's model counts, also when the file names one.
    await patch(url, {
      shell: "/bin/other",
      agents: { build: { model: "openai/other" }, new: { model: "openai/other" } },
    })
    for (const directory of [undefined, room]) await chosen(url, directory)
  })
  const valid = receipt
  receipt = Hash.sha256("lost")
  for (const route of routes) assert.equal(yield* request(route, auth), 403)
  assert.equal(yield* status(auth), 403)
  receipt = valid
  return chat
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise)

// Only a chat creates automations, which needs a model, so write one that came due while the app was closed. Its chat
// is gone, so its run ends with a reason instead of asking a provider.
const db = new Database(
  (await Array.fromAsync(new Bun.Glob(`**/opendiligence-${id}.db`).scan({ cwd: home, dot: true, absolute: true })))[0]!,
)
const now = Date.now()
db.query(
  `INSERT INTO automation (id, project_id, directory, name, trigger, tz, action, status, next_due_at, run_count, failures, time_created, time_updated)
   VALUES ('aut_1', ?, ?, 'Overdue', ?, 'UTC', ?, 'active', ?, 0, 0, ?, ?)`,
).run(
  chat.project.replace("project/", ""),
  room,
  JSON.stringify({ type: "every", every: "1 hour" }),
  JSON.stringify({ type: "prompt", prompt: "Review", to: { session: "ses_gone" } }),
  now - 60_000,
  now,
  now,
)
db.close()

// Reopen the installed service on the same SQLite database, without ever invoking a provider.
await Effect.gen(function* () {
  const server = yield* start(options, { onListen: () => Effect.succeed(Effect.void) })
  const url = new URL(HttpServer.formatAddress(server.address))
  const send = api(url)
  yield* Effect.promise(async () => {
    await send(chat.session + "/prompt", "POST", prompt("old.txt"), 400)
    await send(chat.session + "/prompt", "POST", prompt("keep.txt"))
    await send(chat.project, "PATCH", select("old.txt", "keep.txt"))
    await send(chat.session + "/prompt", "POST", prompt("old.txt"))
    const queue = await send(chat.session + "/inbox", "GET")
    assert.deepEqual(
      queue.data.map((item: { payload: { text: string } }) => item.payload.text),
      ["Review old.txt", "Review keep.txt", "Review old.txt"],
    )
    assert.deepEqual((await send(chat.session + "/message", "GET")).data, [])
    await chosen(url, room)
    await patch(url, { agents: { general: { model: null } } })
    await chosen(url, room, { title })

    const automation = "experimental/automation/aut_1"
    const deadline = Date.now() + 15_000
    while ((await send(automation, "GET")).data.status === "active" && Date.now() < deadline) await Bun.sleep(20)
    const [ran] = (await send("experimental/automation", "GET")).data
    assert.equal(ran.status, "paused")
    assert.equal(ran.lastOutcome, "failed")
    assert.equal(ran.lastOutput, "Target session ses_gone no longer exists")
    assert.equal((await send(automation + "/resume", "POST")).data.status, "active")
    assert.deepEqual(
      (await send("command?location[directory]=" + encodeURIComponent(room), "GET")).data
        .map((command: { name: string }) => command.name)
        .sort(),
      ["automation", "goal"],
    )
  })
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise)
