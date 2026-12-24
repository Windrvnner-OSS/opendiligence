// What Windows lets us rename while something holds a folder.
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
const attempt = (a: string, b: string) => { try { fs.renameSync(a, b); fs.renameSync(b, a); return "ok" } catch (e: any) { return e.code } }
const rg = Bun.which("rg")!
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function scenario(name: string, hold: (root: string) => any) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sem-"))
  const root = path.join(base, "Deals")
  fs.mkdirSync(path.join(root, "VDR", "Legal"), { recursive: true })
  fs.writeFileSync(path.join(root, "VDR", "a.txt"), "x")
  const release = await hold(root)
  await wait(300)
  console.log("SEM", name, "| deal:", attempt(root, root + "-1"), "| parent of deal:", attempt(base, base + "-1"), "| subfolder VDR:", attempt(path.join(root, "VDR"), path.join(root, "VDR2")))
  await release?.(); await wait(200)
  console.log("SEM", name, "after release | deal:", attempt(root, root + "-1"))
}
const child = (cwd: string) => { const p = Bun.spawn([rg, "x", "-"], { cwd, stdin: "pipe", stdout: "ignore" }); return async () => { p.kill(); await p.exited } }
await scenario("nothing", () => {})
await scenario("watch deal", (r) => { const w = fs.watch(r, () => {}); return () => w.close() })
await scenario("watch deal recursive", (r) => { const w = fs.watch(r, { recursive: true }, () => {}); return () => w.close() })
await scenario("watch selected folder recursive", (r) => { const w = fs.watch(path.join(r, "VDR"), { recursive: true }, () => {}); return () => w.close() })
await scenario("process working in deal", (r) => child(r))
await scenario("process working in subfolder", (r) => child(path.join(r, "VDR")))
await scenario("file open", (r) => { const f = fs.openSync(path.join(r, "VDR", "a.txt"), "r"); return () => fs.closeSync(f) })
// How long one rg listing holds a folder, by size, with cwd in it or elsewhere.
for (const count of [500, 5000]) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sem-")), root = path.join(base, "Deals")
  for (let d = 0; d < count / 25; d++) { fs.mkdirSync(path.join(root, "VDR", "d" + d), { recursive: true }); for (let f = 0; f < 25; f++) fs.writeFileSync(path.join(root, "VDR", "d" + d, f + ".pdf"), "x") }
  for (const where of ["inside", "outside"]) {
    const result: Record<string, number> = {}, times: number[] = []
    for (let i = 0; i < 20; i++) {
      const at = performance.now()
      const p = Bun.spawn([rg, "--files", "--", where === "inside" ? "VDR" : path.join(root, "VDR")], { cwd: where === "inside" ? root : base + "/..", stdout: "ignore" })
      let done = false; void p.exited.then(() => (done = true))
      while (!done) { const r = attempt(root, root + "-1"); result[r] = (result[r] ?? 0) + 1; await wait(0) }
      times.push(performance.now() - at)
    }
    console.log("SEM rg", count, "files, cwd", where, JSON.stringify(result), "ms", Math.round(times.reduce((a, b) => a + b) / times.length))
  }
}
