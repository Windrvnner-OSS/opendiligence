import path from "node:path"
import fs from "node:fs/promises"
import { $ } from "bun"
import { test } from "bun:test"
import { AppProcess } from "@opencode/util/process"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import { tmpdir } from "./fixture/tmpdir"

const until = Date.now() + Number(process.env.PROBE_MS ?? 20000)
test("git", async () => {
  let count = 0
  let stuck = 0
  const times: number[] = []
  const watched = async (name: string, run: Promise<unknown>) => {
    const began = performance.now()
    const dog = setTimeout(() => {
      stuck++
      console.error(`GITPROBE STUCK ${name} after 5s, run ${count}`)
      if (process.platform !== "win32" || stuck > 5) return
      const list = Bun.spawnSync([
        "powershell",
        "-NoProfile",
        "-Command",
        `Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${process.pid} -or $_.Name -match 'git' } | ForEach-Object { $p = $_; $t = (Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue).Threads | ForEach-Object { '' + $_.ThreadState + ':' + $_.WaitReason }; 'GITPROBE PROC ' + $p.ProcessId + ' parent ' + $p.ParentProcessId + ' ' + $p.CreationDate.ToString('HH:mm:ss.fff') + ' cpu ' + ($p.KernelModeTime + $p.UserModeTime) / 1e7 + ' [' + ($t -join ',') + '] ' + $p.CommandLine }; 'GITPROBE NOW ' + (Get-Date).ToString('HH:mm:ss.fff')`,
      ])
      console.error(list.stdout.toString())
    }, 5000)
    await run
    clearTimeout(dog)
    const took = performance.now() - began
    times.push(took)
    if (took > 5000) console.error(`GITPROBE FINISHED ${name} after ${Math.round(took)}ms`)
    count++
  }
  const lane = Effect.gen(function* () {
    const processes = yield* AppProcess.Service
    while (Date.now() < until) {
      yield* Effect.acquireUseRelease(
        Effect.promise(() => tmpdir("probe-git-")),
        (tmp) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "hello.txt"), "hello\n"))
            const context = yield* Effect.context<never>()
            const git = (...args: string[]) =>
              Effect.promise(() =>
                watched(
                  "app " + args[0],
                  Effect.runPromiseWith(context)(
                    processes.run(
                      ChildProcess.make("git", args, { cwd: tmp.path, extendEnv: true, stdin: "ignore" }),
                    ),
                  ),
                ),
              )
            yield* git("init")
            yield* Effect.promise(() => watched("shell", $`git -C ${tmp.path} rev-parse --is-inside-work-tree`.quiet()))
            yield* Effect.all([git("rev-parse", "HEAD"), git("status", "--porcelain=v1", "-z"), git("remote")], {
              concurrency: 3,
            })
            yield* git("diff", "--no-index", "--", "/dev/null", "hello.txt")
          }),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      )
    }
  })
  await Effect.runPromise(
    Effect.all([lane, lane], { concurrency: 2, discard: true }).pipe(
      Effect.provide(LayerNode.compile(AppProcess.node)),
      Effect.scoped,
    ),
  )
  times.sort((a, b) => a - b)
  console.error(
    `GITPROBE runs ${count} stuck ${stuck} median ${Math.round(times[times.length >> 1])} p99 ${Math.round(times[Math.floor(times.length * 0.99)])} max ${Math.round(times.at(-1)!)}`,
  )
}, 900_000)
