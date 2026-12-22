// TEMPORARY: Windows CI diagnostics. Never merged. Opens and closes Parcel directory watches while files change.
const { createWrapper } = require("@parcel/watcher/wrapper.js")
const fs = require("fs"), os = require("os"), path = require("path")
const suffix = process.platform === "linux" ? "-glibc" : ""
const watcher = createWrapper(require(`@parcel/watcher-${process.platform}-${process.arch}${suffix}`))
const backend = { win32: "windows", linux: "inotify", darwin: "fs-events" }[process.platform]
const seconds = Number(process.argv[2] || 20)
const runtime = process.versions.bun ? "bun " + process.versions.bun : "node " + process.versions.node
;(async () => {
  const end = Date.now() + seconds * 1000
  let rounds = 0
  process.on("exit", (code) => console.log(`${runtime}: ${rounds} rounds, exit ${code}`))
  while (Date.now() < end) {
    const dirs = Array.from({ length: 4 }, () => fs.mkdtempSync(path.join(os.tmpdir(), "watch-")))
    const subs = await Promise.all(dirs.map((d) => watcher.subscribe(d, () => {}, { backend })))
    dirs.forEach((d) => { for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(d, "f" + i), "x") })
    await Promise.all(subs.map((s) => s.unsubscribe()))
    dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }))
    if (++rounds % 50 === 0) console.log(`${runtime}: round ${rounds}`)
  }
})()
