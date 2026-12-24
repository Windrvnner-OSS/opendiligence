import path from "node:path"
import { $ } from "bun"
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

it.live(
  "initializes Git in a markerless project and refreshes its location",
  () =>
    Effect.gen(function* () {
      const t0 = performance.now()
      let last = t0
      const out: string[] = []
      const mark = (n: string) => {
        const now = performance.now()
        out.push(n + "=" + Math.round(now - last))
        last = now
      }
      const dog = setInterval(() => {
        if (performance.now() - t0 < 5000) return
        clearInterval(dog)
        console.error("PHASE STUCK after " + out.join(" "))
        const list = Bun.spawnSync([
          "powershell",
          "-NoProfile",
          "-Command",
          "Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq " +
            process.pid +
            " -or $_.Name -match 'git|conhost|rg' } | ForEach-Object { 'PHASE PROC ' + $_.ProcessId + ' parent ' + $_.ParentProcessId + ' ' + $_.CreationDate + ' cpu ' + ($_.KernelModeTime + $_.UserModeTime) / 1e7 + ' ' + $_.CommandLine }",
        ])
        console.error(list.stdout.toString())
      }, 500)
      yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(dog)))
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-init-")))
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "hello.txt"), "hello\n"))
      mark("tmp")
      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: path.join(tmp.path, "config") },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      mark("serve")
      yield* server.pluginsLoaded(tmp.path)
      mark("plugins1")
      const url = new URL("/api/vcs/init", "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      const before = yield* Effect.promise(() =>
        server.fetch(new URL(`/api/location${url.search}`, "http://opencode.local")),
      )
      expect(before.status).toBe(200)
      const original = yield* Effect.promise(() => before.json())
      mark("location1")
      const initialized = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      mark("init")
      expect(initialized.status).toBe(204)
      expect(yield* Effect.promise(() => $`git -C ${tmp.path} rev-parse --is-inside-work-tree`.text())).toBe("true\n")
      mark("revparse")
      url.pathname = "/api/location"
      const location = yield* Effect.promise(() => server.fetch(url))
      expect(location.status).toBe(200)
      const refreshed = yield* Effect.promise(() => location.json())
      expect(refreshed).toMatchObject({ project: { directory: tmp.path } })
      expect(refreshed.project.id).toBe(original.project.id)
      expect(refreshed.project.id).not.toBe("global")
      mark("location2")
      const projects = yield* Effect.promise(() => server.fetch(new URL("/api/project", "http://opencode.local")))
      expect(yield* Effect.promise(() => projects.json())).toContainEqual(
        expect.objectContaining({ id: refreshed.project.id, vcs: "git" }),
      )
      mark("projects")
      yield* server.pluginsLoaded(tmp.path)
      mark("plugins2")
      url.pathname = "/api/vcs"
      const vcs = yield* Effect.promise(() => server.fetch(url))
      expect(vcs.status).toBe(200)
      expect(yield* Effect.promise(() => vcs.json())).toMatchObject({ data: { provider: "git" } })
      mark("info")
      url.pathname = "/api/vcs/diff"
      url.searchParams.set("mode", "working")
      const diff = yield* Effect.promise(() => server.fetch(url))
      expect(diff.status).toBe(200)
      expect(yield* Effect.promise(() => diff.json())).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({ file: "hello.txt" })]),
      })
      mark("diff")
      url.searchParams.delete("mode")
      url.pathname = "/api/vcs/init"
      const repeated = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(repeated.status).toBe(409)
      mark("repeat")
      console.error("PHASE total=" + Math.round(performance.now() - t0), out.join(" "))
    }),
  60_000,
)
