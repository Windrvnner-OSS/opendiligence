// Repeats the real work of four tests next to the full suite and reports how long each takes.
import path from "node:path"
import fs from "node:fs"
import os from "node:os"
const done = process.argv[2]!
const root = process.cwd()
const pwsh = Bun.which("pwsh") ?? (process.platform === "win32" ? "powershell.exe" : "true")
const pack = fs.mkdtempSync(path.join(os.tmpdir(), "pack-"))
fs.mkdirSync(path.join(pack, "src")); fs.writeFileSync(path.join(pack, "src/a.ts"), "export const a = 1\n")
fs.writeFileSync(path.join(pack, "package.json"), JSON.stringify({ name: "@x/pack", version: "0.0.0", files: ["src"], scripts: { build: "true" } }))
const run = (cmd: string[], cwd: string) => Bun.spawn(cmd, { cwd, stdout: "ignore", stderr: "ignore", stdin: "ignore" }).exited
const jobs: Record<string, () => Promise<unknown>> = {
  "node docs examples": () => run(["node", "-e", 'import("./src/docs/lib/ai-examples.ts").then(m => m.loadExamples()).then(e => console.log(e.ts.size, e.rust.size))'], path.join(root, "services/site")),
  "bun pm pack": () => run([process.execPath, "pm", "pack"], pack),
  "pwsh start": () => run([pwsh, "-NoLogo", "-NoProfile", "-Command", "exit 0"], root),
  "bun mcp fixture": async () => {
    const child = Bun.spawn([process.execPath, "-e", 'await import("./test/mcp/fixture/server.ts"); process.exit(0)'], { cwd: path.join(root, "packages/core"), stdout: "ignore", stderr: "ignore", stdin: "ignore" })
    await child.exited
  },
}
const times: Record<string, number[]> = Object.fromEntries(Object.keys(jobs).map((name) => [name, []]))
let minimum = Infinity
const report = (phase: string) => {
  for (const [name, list] of Object.entries(times)) {
    list.sort((a, b) => a - b)
    const q = (p: number) => (list[Math.min(list.length - 1, Math.floor(list.length * p))] ?? 0).toFixed(0)
    console.log(`LATENCY ${phase} ${name}: n=${list.length} p50=${q(0.5)} p90=${q(0.9)} p99=${q(0.99)} max=${q(1)} ms`)
    list.length = 0
  }
}
const once = async () => { for (const [name, job] of Object.entries(jobs)) { const t = performance.now(); await job(); times[name]!.push(performance.now() - t); minimum = Math.min(minimum, os.freemem()) } }
for (let i = 0; i < 5; i++) await once()
report("idle")
fs.writeFileSync(`${done}.go`, "")
while (!fs.existsSync(done)) await once()
report("busy")
console.log(`MEMORY least free ${(minimum / 2 ** 30).toFixed(1)} of ${(os.totalmem() / 2 ** 30).toFixed(1)} GiB`)
