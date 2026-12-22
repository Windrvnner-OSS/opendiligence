// Opens and closes four directory watches while files change, until the time is up or the process crashes.
import { createRequire } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
const kind = process.argv[2]
const seconds = Number(process.argv[3])
const require = createRequire(path.join(process.cwd(), "packages/core/package.json"))
const parcel = kind === "parcel" ? require("@parcel/watcher/wrapper.js").createWrapper(require("@parcel/watcher-win32-x64")) : undefined
let events = 0
const open = async (dir: string): Promise<() => unknown> => {
  if (parcel) {
    const sub = await parcel.subscribe(dir, (_: unknown, list: unknown[]) => void (events += list.length), { backend: "windows" })
    return () => sub.unsubscribe()
  }
  const watcher = fs.watch(dir, { recursive: true }, () => void events++)
  watcher.on("error", () => {})
  return () => watcher.close()
}
const end = Date.now() + seconds * 1000
let n = 0
while (Date.now() < end) {
  const dirs = Array.from({ length: 4 }, () => fs.mkdtempSync(path.join(os.tmpdir(), "watch-")))
  const close = await Promise.all(dirs.map(open))
  dirs.forEach((dir) => { for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, `f${i}`), "x") })
  if (n % 2) await Bun.sleep(1)
  await Promise.all(close.map((item) => item()))
  dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
  n++
}
console.log(`LOOP ${kind} survived ${seconds}s: ${n} rounds, ${n * 4} watches, ${events} events`)
