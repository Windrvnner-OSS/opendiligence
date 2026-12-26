import { expect } from "bun:test"
import { Session } from "@opencode/schema/session"
import { Effect, Schema } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("sheet discovery reports the workbook component is unavailable in a regular server install", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const path = "/api/experimental/project/example/workbook/sheets"
    const reply = yield* Effect.promise(() => handler(new Request(`http://opencode.local${path}?file=Requests.xlsx`)))
    expect(reply.status).toBe(503)
    expect(yield* Effect.promise(() => reply.json())).toMatchObject({
      _tag: "ServiceUnavailableError",
      service: "workbook",
    })
    const missing = yield* Effect.promise(() => handler(new Request(`http://opencode.local${path}`)))
    expect(missing.status).toBe(400)
  }).pipe(Effect.scoped),
)

it.live("project routes expose the selected Q&A log under experimental settings", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const request = (path: string, method: string, payload?: object) =>
      Effect.promise(() =>
        handler(
          new Request(`http://opencode.local${path}`, {
            method,
            headers: { "content-type": "application/json" },
            body: payload && JSON.stringify(payload),
          }),
        ),
      )
    const created = yield* request("/api/session", "POST", { location: { directory } })
    expect(created.status).toBe(200)
    const { data } = Schema.decodeUnknownSync(Schema.Struct({ data: Schema.toEncoded(Session.Info) }))(
      yield* Effect.promise(() => created.json()),
    )
    const path = `/api/project/${data.projectID}`
    const selection = { files: ["Requests.xlsx"], folders: [] }
    const qa = { file: "Requests.xlsx", sheet: "Q&A", create: false }
    const patched = yield* request(path, "PATCH", { selection: { ...selection, experimental: { qa: [qa] } } })
    expect(patched.status).toBe(200)
    const project = yield* Effect.promise(() => patched.json())
    expect(project.selection).toEqual({
      ...selection,
      revision: expect.any(String),
      experimental: { qa: [{ ...qa, revision: expect.any(String) }] },
    })
    const listed = yield* request("/api/project", "GET")
    expect(listed.status).toBe(200)
    expect(yield* Effect.promise(() => listed.json())).toContainEqual(project)

    const renamed = yield* request(path, "PATCH", { name: "Renamed" })
    expect(renamed.status).toBe(200)
    expect(yield* Effect.promise(() => renamed.json())).toMatchObject({ name: "Renamed", selection: project.selection })
    const expandedAccess = { ...selection, folders: ["VDR"] }
    const expanded = yield* request(path, "PATCH", { selection: expandedAccess })
    expect(expanded.status).toBe(200)
    const expandedSelection = { ...project.selection, folders: ["VDR"] }
    expect((yield* Effect.promise(() => expanded.json())).selection).toEqual(expandedSelection)
    const legacy = yield* request(path, "PATCH", { selection: { ...expandedAccess, qa: null } })
    expect(legacy.status).toBe(200)
    expect((yield* Effect.promise(() => legacy.json())).selection).toEqual(expandedSelection)
    const cleared = yield* request(path, "PATCH", { selection: { ...expandedAccess, experimental: { qa: [] } } })
    expect(cleared.status).toBe(200)
    expect((yield* Effect.promise(() => cleared.json())).selection).toEqual({
      ...expandedAccess,
      revision: project.selection.revision,
    })
  }).pipe(Effect.scoped),
)
