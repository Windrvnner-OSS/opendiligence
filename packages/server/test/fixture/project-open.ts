import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Installation } from "@opencode/core/diligence/installation"
import { ReadAhead } from "@opencode/core/diligence/read-ahead"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { Context, Effect, Schedule } from "effect"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { it } from "../../../core/test/lib/effect"
import { ServerFetch } from "../../src/fetch"

const rows = <Row>(name: string, query: string) =>
  Effect.try(() => {
    using db = new Database(path.join(Global.Path.data, `${name}-${Installation.current()!.id}.db`), { readonly: true })
    return db.query<Row, []>(query).all()
  })
const eventually = Effect.fnUntraced(function* (check: Effect.Effect<boolean, unknown>) {
  yield* check.pipe(
    Effect.filterOrFail((done) => done),
    Effect.retry(Schedule.spaced("20 millis")),
    Effect.timeout("10 seconds"),
  )
})
// The selected files are first noted in the background, and only while their folder is there.
const noted = (file: string) =>
  eventually(
    rows("opendiligence", "select value from kv where key like '[\"deal_changes\"%'").pipe(
      Effect.map((found) => JSON.stringify(found).includes(file)),
    ),
  )

const texts = (root: string) =>
  rows<{ file: string }>("opendiligence-text", "select file from document_text").pipe(
    Effect.map((found) => found.filter((row) => row.file.startsWith(root + path.sep)).length),
  )
// Windows refuses to rename a folder while it is being listed. A deal is listed in the background when its selection
// changes, before the text of its documents is saved.
const listed = (root: string) => eventually(texts(root).pipe(Effect.map((count) => count === 1)))
const pdf = path.join(import.meta.dir, "../../../core/test/fixtures/pdf/plain.pdf")

// Runs in a child process, since the desktop installation is bound at startup.
it.live("opening a deal at its new address brings its chat along", () =>
  Effect.gen(function* () {
    const base = (yield* tmpdirScoped()).path
    const [old, next, config] = [path.join(base, "Deals"), path.join(base, "Deals-1"), path.join(base, "config")]
    yield* Effect.promise(() => fs.mkdir(config))
    for (const file of ["VDR/Lease.txt", "VDR/Notice.txt"])
      yield* Effect.promise(() => Bun.write(path.join(old, file), file))
    yield* Effect.promise(() => fs.cp(pdf, path.join(old, "VDR/Terms.pdf")))
    const handler = yield* ServerFetch.make({
      app: { version: "test", channel: "latest" },
      database: { path: "opendiligence.db" },
      config: { directory: config, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const request = (method: string, route: string, body?: object) =>
      Effect.promise(async () => {
        const headers = { "content-type": "application/json" }
        const reply = await handler(
          new Request(`http://opencode.local${route}`, { method, headers, body: body && JSON.stringify(body) }),
        )
        expect(reply.status).toBe(200)
        return reply.json()
      })
    const open = (directory: string) => request("POST", "/api/experimental/project/open", { directory })

    const beforeMissing = yield* request("GET", "/api/project")
    yield* open(path.join(base, "does-not-exist"))
    expect(yield* request("GET", "/api/project")).toEqual(beforeMissing)

    expect(yield* open(old)).toEqual({ directory: old, status: "unchanged", previous: [] })
    const location = `/api/location?${new URLSearchParams({ "location[directory]": old })}`
    const { project } = yield* request("GET", location)
    yield* request("PATCH", `/api/project/${project.id}`, { selection: { folders: ["VDR"], files: [] } })
    const created = yield* request("POST", "/api/session", { location: { directory: old } })
    const chat = `/api/session/${created.data.id}`
    yield* listed(old)
    yield* noted("Notice.txt")
    yield* Effect.promise(() => fs.rename(old, next))
    expect(yield* open(next)).toEqual({
      directory: next,
      status: "moved",
      previous: [{ projectID: project.id, canonical: old }],
    })
    const moved = (yield* request("GET", chat)).data
    expect(moved.location).toEqual({ directory: next })
    expect(moved.time.updated).toBe(created.data.time.updated)
  }).pipe(Effect.scoped),
)

it.live("a deal's saved text goes when the deal moves or is removed", () =>
  Effect.gen(function* () {
    const base = (yield* tmpdirScoped()).path
    const [old, next, config] = [path.join(base, "Deals"), path.join(base, "Deals-1"), path.join(base, "config")]
    yield* Effect.promise(() => fs.mkdir(config))
    yield* Effect.promise(() => fs.cp(pdf, path.join(old, "VDR/Terms.pdf")))
    yield* Effect.promise(() => Bun.write(path.join(old, "VDR/Lease.txt"), "Lease"))
    const { handler, context } = yield* ServerFetch.makeWithContext({
      app: { version: "test", channel: "latest" },
      database: { path: "opendiligence.db" },
      config: { directory: config, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const request = (method: string, route: string, body?: object) =>
      Effect.promise(() =>
        handler(
          new Request(`http://opencode.local${route}`, {
            method,
            headers: { "content-type": "application/json" },
            body: body && JSON.stringify(body),
          }),
        ),
      )
    const project = (directory: string) =>
      request("GET", `/api/location?${new URLSearchParams({ "location[directory]": directory })}`).pipe(
        Effect.flatMap((reply) => Effect.promise(async () => (await reply.json()).project)),
      )
    const before = yield* project(old)
    yield* request("PATCH", `/api/project/${before.id}`, { selection: { folders: ["VDR"], files: [] } })
    yield* listed(old)
    yield* noted("Terms.pdf")
    yield* Effect.promise(() => fs.rename(old, next))
    const opened = yield* request("POST", "/api/experimental/project/open", { directory: next })
    expect(yield* Effect.promise(() => opened.json())).toMatchObject({ directory: next, status: "moved" })
    expect(yield* texts(old)).toBe(0)

    const after = yield* project(next)
    yield* listed(next)
    expect((yield* request("DELETE", `/api/experimental/project/${after.id}/text`)).status).toBe(204)
    expect(yield* texts(next)).toBe(0)
    const blocked = yield* request("POST", `/api/experimental/project/${after.id}/refresh-files`)
    expect(yield* Effect.promise(() => blocked.json())).toEqual({ accepted: false })
    yield* request("POST", "/api/experimental/project/open", { directory: next })
    yield* listed(next)
    const locations = Context.get(context, LocationServiceMap.Service)
    yield* locations.invalidate(Location.Ref.make({ directory: AbsolutePath.make(next) }))
    expect(ReadAhead.snapshots().some((item) => item.projectID === after.id)).toBe(false)
    const refreshed = yield* request("POST", `/api/experimental/project/${after.id}/refresh-files`)
    expect(yield* Effect.promise(() => refreshed.json())).toEqual({ accepted: true })
    yield* eventually(Effect.sync(() => ReadAhead.snapshots().some((item) => item.projectID === after.id && item.phase === "finished")))
  }).pipe(Effect.scoped),
)
