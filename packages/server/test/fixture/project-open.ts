import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Installation } from "@opencode/core/diligence/installation"
import { Flag } from "@opencode/core/flag"
import { Global } from "@opencode/util/global"
import { Effect, Schedule } from "effect"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { it } from "../../../core/test/lib/effect"
import { ServerFetch } from "../../src/fetch"

// Runs in a child process, since the desktop installation is bound at startup.
it.live("opening a deal at its new address brings its chat along", () =>
  Effect.gen(function* () {
    const base = (yield* tmpdirScoped()).path
    const [old, next, config] = [path.join(base, "Deals"), path.join(base, "Deals-1"), path.join(base, "config")]
    yield* Effect.promise(() => fs.mkdir(config))
    for (const file of ["VDR/Lease.txt", "VDR/Notice.txt"])
      yield* Effect.promise(() => Bun.write(path.join(old, file), file))
    const handler = yield* ServerFetch.make({
      app: { version: "test", channel: "latest" },
      database: { path: "opendiligence.db" },
      config: { directory: config, claude: false },
      fs: { filewatcher: false },
      models: { fetch: false },
    }).pipe(Effect.provideService(Flag.Overrides, process.env.OPENCODE_FLAGS))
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

    expect(yield* open(old)).toEqual({ directory: old, status: "unchanged", previous: [] })
    const location = `/api/location?${new URLSearchParams({ "location[directory]": old })}`
    const { project } = yield* request("GET", location)
    yield* request("PATCH", `/api/project/${project.id}`, { selection: { folders: ["VDR"], files: [] } })
    const created = yield* request("POST", "/api/session", { location: { directory: old } })
    const chat = `/api/session/${created.data.id}`
    // The selected files are first noted in the background, and only while their folder is there.
    const database = path.join(Global.Path.data, `opendiligence-${Installation.current()!.id}.db`)
    yield* Effect.try(() => {
      using db = new Database(database, { readonly: true })
      const noted = db.query("select value from kv where key like '[\"deal_changes\"%'").get()
      if (!noted || !JSON.stringify(noted).includes("Notice.txt")) throw new Error("Not noted yet")
    }).pipe(Effect.retry(Schedule.spaced("20 millis")), Effect.timeout("10 seconds"))
    yield* Effect.promise(() => fs.rename(old, next))
    if (!process.env.OPENCODE_FLAGS?.includes("same_deal")) {
      expect(yield* open(next)).toEqual({ directory: next, status: "unchanged", previous: [] })
      return
    }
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
