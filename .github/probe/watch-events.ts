// What each watcher reports for the same changes, and what a burst does.
import { createRequire } from "node:module"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
const require = createRequire(path.join(process.cwd(), "packages/core/package.json"))
const parcel = require("@parcel/watcher/wrapper.js").createWrapper(require("@parcel/watcher-win32-x64"))
const make = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ev-")))
const run = async (kind: string, dir: string, body: (log: string[]) => Promise<void>) => {
  const log: string[] = []
  let close: () => unknown
  if (kind === "parcel") {
    const sub = await parcel.subscribe(dir, (e: unknown, list: Array<{ type: string; path: string }>) => { if (e) log.push(`error ${e}`); for (const u of list ?? []) log.push(`${u.type} ${path.relative(dir, u.path)}`) }, { backend: "windows" })
    close = () => sub.unsubscribe()
  } else {
    const w = fs.watch(dir, { recursive: true }, (type, file) => void log.push(`${type} ${file === null ? "NULL" : file}`))
    w.on("error", (e) => void log.push(`error ${e}`))
    close = () => w.close()
  }
  await body(log)
  await Bun.sleep(1000)
  await close()
}
for (const kind of ["parcel", "fs"]) {
  const dir = make()
  await run(kind, dir, async (log) => {
    const step = async (name: string, action: () => void) => {
      log.length = 0; action(); await Bun.sleep(400); console.log(`EV ${kind} ${name}: ${JSON.stringify(log)}`)
    }
    await step("create", () => fs.writeFileSync(path.join(dir, "a.txt"), "1"))
    await step("modify", () => fs.writeFileSync(path.join(dir, "a.txt"), "22"))
    await step("mkdir", () => fs.mkdirSync(path.join(dir, "sub")))
    await step("nested create", () => fs.writeFileSync(path.join(dir, "sub", "b.txt"), "1"))
    await step("nested modify", () => fs.writeFileSync(path.join(dir, "sub", "b.txt"), "22"))
    await step("rename", () => fs.renameSync(path.join(dir, "a.txt"), path.join(dir, "c.txt")))
    await step("delete", () => fs.rmSync(path.join(dir, "c.txt")))
    await step("rmdir", () => fs.rmSync(path.join(dir, "sub"), { recursive: true }))
    await step("root removed", () => fs.rmSync(dir, { recursive: true }))
  })
  const burst = make()
  await run(kind, burst, async (log) => {
    // The event loop is blocked for the whole burst, so the system buffer has to hold everything.
    for (let i = 0; i < 5000; i++) fs.writeFileSync(path.join(burst, `burst-file-with-a-long-name-${i}.txt`), "x")
    await Bun.sleep(1500)
    const names = new Set(log.map((line) => line.split(" ").slice(1).join(" ")))
    console.log(`BURST ${kind}: events=${log.length} distinct=${names.size} null=${log.filter((l) => l.endsWith("NULL")).length} errors=${JSON.stringify(log.filter((l) => l.startsWith("error")).slice(0, 2))} last=${names.has("burst-file-with-a-long-name-4999.txt")}`)
    log.length = 0
    fs.writeFileSync(path.join(burst, "after.txt"), "x")
    await Bun.sleep(500)
    console.log(`BURST ${kind} after: ${JSON.stringify(log)}`)
  })
  fs.rmSync(burst, { recursive: true, force: true })
}
