// Prints what fs.watch reports on Windows for a burst that outgrows its buffer and ends with a removed folder.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, watch, writeFileSync, existsSync } from "node:fs"
import { readdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
for (const [label, count] of [["burst", 1000], ["burst", 1000], ["small", 3]] as const) {
  const root = mkdtempSync(path.join(os.tmpdir(), "burst-"))
  for (const name of ["node_modules", "skills", "agents"]) mkdirSync(path.join(root, name))
  const before = new Set(await readdir(root))
  const seen: string[] = []
  const begun = performance.now()
  const watcher = watch(root, { recursive: true }, (event, file) => {
    const at = (performance.now() - begun).toFixed(0)
    if (file && file.includes("node_modules")) { if (seen.at(-1)?.startsWith("noise")) return; seen.push(`noise@${at}`); return }
    seen.push(`${event}:${file}@${at} exists=${existsSync(path.join(root, "agents"))}`)
    if (!file) void readdir(root).then((names) => seen.push(`list@${(performance.now() - begun).toFixed(0)}=${names.join(",")} removed=${[...before.difference(new Set(names))]}`))
  })
  await Bun.sleep(200)
  for (let index = 0; index < count; index++) writeFileSync(path.join(root, "node_modules", `${index}`.padStart(150, "0")), "")
  writeFileSync(path.join(root, "skills", "a.md"), "")
  rmSync(path.join(root, "agents"), { recursive: true })
  seen.push(`done@${(performance.now() - begun).toFixed(0)} sync=${readdirSync(root).join(",")}`)
  await Bun.sleep(1500)
  watcher.close()
  console.log(`BURST ${label}\n  ${seen.slice(0, 40).join("\n  ")}`)
}
