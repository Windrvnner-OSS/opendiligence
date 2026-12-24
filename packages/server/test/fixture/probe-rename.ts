import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Installation } from "@opencode/core/diligence/installation"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { it } from "../../../core/test/lib/effect"
import { ServerFetch } from "../../src/fetch"

const noted = () => {
  try {
    using db = new Database(path.join(Global.Path.data, `opendiligence-${Installation.current()!.id}.db`), { readonly: true })
    return JSON.stringify(db.query("select value from kv where key like '[\"deal_changes\"%'").all()).includes("Notice")
  } catch { return false }
}
for (const [filewatcher, files] of [[true, 2], [true, 1000]] as const)
  it.live(`probe watcher=${filewatcher} files=${files}`, () =>
    Effect.gen(function* () {
      const base = (yield* tmpdirScoped()).path
      const old = path.join(base, "Deals"), next = path.join(base, "Deals-1"), config = path.join(base, "config")
      yield* Effect.promise(async () => {
        await fs.mkdir(config)
        await Bun.write(path.join(old, "VDR/Notice.txt"), "x")
        for (let i = 0; i < files; i++) await Bun.write(path.join(old, `VDR/d${i % 40}/${i}.txt`), "some text " + i)
      })
      const handler = yield* ServerFetch.make({
        app: { version: "test", channel: "latest" }, database: { path: "opendiligence.db" },
        config: { directory: config, claude: false }, fs: { filewatcher, fff: false }, models: { fetch: false },
      })
      const request = (method: string, route: string, body?: object) =>
        Effect.promise(async () => {
          const reply = await handler(new Request(`http://opencode.local${route}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) }))
          expect(reply.status).toBe(200)
          return reply.json()
        })
      yield* request("POST", "/api/experimental/project/open", { directory: old })
      const { project } = yield* request("GET", `/api/location?${new URLSearchParams({ "location[directory]": old })}`)
      yield* request("PATCH", `/api/project/${project.id}`, { selection: { folders: ["VDR"], files: [] } })
      yield* Effect.promise(async () => {
        await Bun.sleep(3000)
        const once = async (when: string) => {
          const result = await fs.rename(old, next).then(() => fs.rename(next, old)).then(() => "ok", (e) => e.code as string)
          await Bun.write(process.env.PROBE_OUT! + `/once-${files}-${Date.now()}.txt`, `PROBE settled 3s, files=${files}, ${when}: ${result}\n`)
        }
        await once("deal open")
        const watched = await handler(new Request(`http://opencode.local/api/experimental/fs/watch?${new URLSearchParams({ "location[directory]": old })}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "VDR/Notice.txt" }) }))
        await once("file open in viewer, watch status " + watched.status)
        if (files) return
        const start = performance.now(), log: string[] = []
        let last = "", tries = 0
        while (performance.now() - start < 8000) {
          const result = await fs.rename(old, next).then(() => fs.rename(next, old)).then(() => "ok", (e) => e.code as string)
          tries++
          const now = result + (noted() ? "/noted" : "")
          if (now !== last) log.push(`${Math.round(performance.now() - start)}ms:${now}`)
          last = now
          await Bun.sleep(2)
        }
        await Bun.write(process.env.PROBE_OUT! + `/${filewatcher}-${files}-${Date.now()}.txt`, `PROBE watcher=${filewatcher} files=${files} tries=${tries} ${log.join(" ")}\n`)
        const tool = process.env.PROBE_HANDLE
        if (tool && filewatcher && files === 2) {
          const out = await Bun.$`${tool} -accepteula -nobanner Deals`.nothrow().text()
          await Bun.write(process.env.PROBE_OUT! + `/handles-${Date.now()}.txt`, out)
        }
      })
    }).pipe(Effect.scoped), 60_000)
