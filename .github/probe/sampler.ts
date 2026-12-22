// Times small file work on C: and D:, and starting git, while the tests run.
import fs from "node:fs/promises"
import path from "node:path"
const done = process.argv[2]!
const dirs = { C: "C:\\probe-c", D: "D:\\probe-d" }
for (const dir of Object.values(dirs)) await fs.mkdir(dir, { recursive: true })
const samples: Record<string, number[]> = { C: [], D: [], git: [], loop: [] }
const start = Date.now()
const at = () => `${((Date.now() - start) / 1000).toFixed(0)}s`
const note = (kind: string, ms: number) => {
  samples[kind]!.push(ms)
  if (ms > 1500) console.log(`STALL ${kind} ${ms.toFixed(0)}ms ending at ${at()} ${new Date().toISOString()}`)
}
const files = async (kind: "C" | "D") => {
  while (!(await Bun.file(done).exists())) {
    const t = performance.now()
    for (let i = 0; i < 10; i++) {
      const file = path.join(dirs[kind], `f${i}`)
      await fs.writeFile(file, "x".repeat(4096))
      await fs.rename(file, `${file}.r`)
      await fs.readFile(`${file}.r`)
      await fs.rm(`${file}.r`)
    }
    note(kind, performance.now() - t)
    await Bun.sleep(400)
  }
}
const git = async () => {
  while (!(await Bun.file(done).exists())) {
    const t = performance.now()
    await Bun.spawn(["git", "--version"], { stdout: "ignore", stderr: "ignore" }).exited
    note("git", performance.now() - t)
    await Bun.sleep(400)
  }
}
const loop = async () => {
  while (!(await Bun.file(done).exists())) {
    const t = performance.now()
    await Bun.sleep(100)
    note("loop", performance.now() - t - 100)
  }
}
await Promise.all([files("C"), files("D"), git(), loop()])
for (const [kind, list] of Object.entries(samples)) {
  list.sort((a, b) => a - b)
  const q = (p: number) => list[Math.min(list.length - 1, Math.floor(list.length * p))]?.toFixed(0)
  console.log(`SAMPLE ${kind} n=${list.length} p50=${q(0.5)} p90=${q(0.9)} p99=${q(0.99)} max=${q(1)} ms`)
}
