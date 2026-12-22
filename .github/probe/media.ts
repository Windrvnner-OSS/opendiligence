// Repeats media-file.test.ts, stopping a property at its first failing case so the case itself is reported.
import fs from "node:fs"
import path from "node:path"
const folder = path.resolve("packages/tui")
const copy = path.join(folder, "test/component/media-file-probe.test.ts")
const text = fs.readFileSync(path.join(folder, "test/component/media-file.test.ts"), "utf8")
const changed = text.replace("{ numRuns: 100 }", "{ numRuns: 100, endOnFailure: true }")
if (changed === text) throw new Error("no numRuns")
fs.writeFileSync(copy, changed)
const until = Date.now() + Number(process.argv[2] ?? 60) * 1000
const times: number[] = []
let failed = 0
const worker = async () => {
  while (Date.now() < until) {
    const begun = performance.now()
    const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", "test/component/media-file-probe.test.ts", "-t", "creating the files prunes"], { cwd: folder, stdout: "pipe", stderr: "pipe", env: { ...process.env, AGENT: "0" } })
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    times.push(performance.now() - begun)
    if (code !== 0 && failed++ < 5) console.log(`MEDIA failure ${(performance.now() - begun).toFixed(0)} ms\n${(out + error).split("\n").slice(0, 70).map((line) => "MEDIA| " + line.slice(0, 260)).join("\n")}`)
  }
}
await Promise.all(Array.from({ length: Number(process.argv[3] ?? 4) }, worker))
fs.rmSync(copy)
times.sort((a, b) => a - b)
console.log(`MEDIA runs=${times.length} failed=${failed} p50=${times[times.length >> 1]?.toFixed(0)} max=${times.at(-1)?.toFixed(0)} ms`)
