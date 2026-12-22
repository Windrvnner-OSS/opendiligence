// Deleting a folder right after killing the process that worked in it: which errors come back, and for how long.
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
const until = performance.now() + Number(process.argv[2]) * 1000
const codes = new Map<string, number>()
let runs = 0
let slowest = 0
let failed = 0
const one = async () => {
  while (performance.now() < until) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rmrace-"))
    const out = await fs.open(path.join(dir, "out.txt"), "w")
    const child = Bun.spawn(["pwsh", "-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 60"], { cwd: dir, stdout: out.fd, stderr: out.fd, stdin: "ignore" })
    await Bun.sleep(50 + Math.random() * 600)
    if (runs % 2) child.kill()
    else await Bun.spawn(["taskkill", "/pid", String(child.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" }).exited
    await child.exited
    await out.close()
    const from = performance.now()
    for (;;) {
      const code = await fs.rm(dir, { recursive: true, force: true }).then(() => "", (error) => String(error.code))
      if (!code) break
      const early = performance.now() - from < 5 ? `first ${code}` : code
      codes.set(early, (codes.get(early) ?? 0) + 1)
      if (performance.now() - from > 20_000) { failed++; break }
      await Bun.sleep(20)
    }
    slowest = Math.max(slowest, performance.now() - from)
    runs++
  }
}
await Promise.all(Array.from({ length: 6 }, one))
console.log(`RACE ${runs} folders, never deleted ${failed}, slowest ${slowest.toFixed(0)} ms, errors ${JSON.stringify(Object.fromEntries(codes))}`)
