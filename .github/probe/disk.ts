// Idle comparison: 2,000 small files, a git repository of them, and removal, on each drive.
import fs from "node:fs/promises"
import path from "node:path"
const roots = { C: "C:\\bench-c", D: "D:\\bench-d" }
for (let round = 0; round < 3; round++)
  for (const [kind, root] of Object.entries(roots)) {
    await fs.mkdir(root, { recursive: true })
    const t0 = performance.now()
    await Promise.all(Array.from({ length: 2000 }, (_, i) => fs.writeFile(path.join(root, `f${i}.txt`), `${i}\n`)))
    const t1 = performance.now()
    for (const args of [["init", "-q"], ["add", "."], ["commit", "-qm", "x"], ["status"]])
      await Bun.spawn(["git", ...args], { cwd: root, stdout: "ignore", stderr: "ignore" }).exited
    const t2 = performance.now()
    await fs.rm(root, { recursive: true, force: true })
    console.log(`DISK ${kind} write=${(t1 - t0).toFixed(0)} git=${(t2 - t1).toFixed(0)} rm=${(performance.now() - t2).toFixed(0)} ms`)
  }
