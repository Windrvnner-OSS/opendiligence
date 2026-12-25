// Temporary measurement. Once a second: starting a process, and writing, reading and deleting a file.
import { rm } from "node:fs/promises"
const file = `${process.env.TEMP ?? "/tmp"}/pulse.txt`
const end = Date.now() + Number(process.argv[2] ?? 1500) * 1000
const spawns: number[] = []
let last = performance.now()
while (Date.now() < end) {
  const start = performance.now()
  await Bun.write(file, "x".repeat(4096))
  await Bun.file(file).text()
  await rm(file)
  const disk = performance.now() - start
  await Bun.spawn(["git", "--version"], { stdout: "ignore", stderr: "ignore" }).exited
  const spawn = performance.now() - start - disk
  spawns.push(spawn)
  const time = new Date().toISOString().slice(11, 23)
  if (disk > 500 || spawn > 1000 || start - last > 3000)
    console.log(
      `${time} PULSE disk=${Math.round(disk)} spawn=${Math.round(spawn)} since-last=${Math.round(start - last)}`,
    )
  if (spawns.length % 30 === 0) {
    const sorted = spawns.splice(0).toSorted((a, b) => a - b)
    console.log(`${time} PULSE spawn median=${Math.round(sorted[15]!)} max=${Math.round(sorted[29]!)}`)
  }
  last = start
  await Bun.sleep(1000)
}
