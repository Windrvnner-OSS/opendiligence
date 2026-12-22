// Next to the full suite: how long tasklist, taskkill and a plain process start take, and who uses the CPU.
import { dlopen, ptr } from "bun:ffi"
import fs from "node:fs"
const [done, names] = process.argv.slice(2)
const k = dlopen("kernel32.dll", {
  CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "ptr" },
  Process32FirstW: { args: ["ptr", "ptr"], returns: "i32" },
  Process32NextW: { args: ["ptr", "ptr"], returns: "i32" },
  OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
  GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  GetSystemTimes: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
  CloseHandle: { args: ["ptr"], returns: "i32" },
}).symbols
const entry = Buffer.alloc(568)
const times = [0, 1, 2, 3].map(() => Buffer.alloc(8))
const snapshot = () => {
  const handle = k.CreateToolhelp32Snapshot(2, 0)
  const rows: { pid: number; parent: number; name: string; cpu: number }[] = []
  entry.writeUInt32LE(568, 0)
  for (let ok = k.Process32FirstW(handle, ptr(entry)); ok; ok = k.Process32NextW(handle, ptr(entry))) {
    const pid = entry.readUInt32LE(8)
    const open = k.OpenProcess(0x1000, 0, pid)
    const got = open ? k.GetProcessTimes(open, ...(times.map((item) => ptr(item)) as [any, any, any, any])) : 0
    if (open) k.CloseHandle(open)
    const name = entry.toString("utf16le", 44, 564).split("\0")[0]!
    rows.push({ pid, parent: entry.readUInt32LE(32), name, cpu: got ? Number(times[2]!.readBigUInt64LE() + times[3]!.readBigUInt64LE()) / 1e4 : 0 })
  }
  k.CloseHandle(handle)
  return rows
}
const system = () => {
  k.GetSystemTimes(ptr(times[0]!), ptr(times[1]!), ptr(times[2]!))
  const [idle, kernel, user] = times.map((item) => Number(item.readBigUInt64LE()) / 1e4)
  return { idle: idle!, total: kernel! + user! }
}
const begun = performance.now()
const now = () => (performance.now() - begun) / 1000
const over = () => fs.existsSync(done!)
const state: Record<string, { from: number; last: string; worst: number }> = {}
const loop = async (name: string, run: () => Promise<unknown>) => {
  const item = (state[name] = { from: 0, last: "-", worst: 0 })
  while (!over()) {
    item.from = performance.now()
    await run()
    const took = performance.now() - item.from
    item.last = `${(took / 1000).toFixed(1)}`
    item.worst = Math.max(item.worst, took)
    item.from = 0
    await Bun.sleep(2000)
  }
}
const quiet = { stdout: "ignore", stderr: "ignore", stdin: "ignore" } as const
const seen = new Map<number, string>()
let before = new Map<number, number>()
let clock = system()
const watch = async () => {
  while (!over()) {
    const t = performance.now()
    const rows = snapshot()
    const took = performance.now() - t
    const byID = new Map(rows.map((row) => [row.pid, row]))
    rows.forEach((row) => seen.set(row.pid, `${row.name}<-${byID.get(row.parent)?.name ?? "?"}`))
    const next = system()
    const busy = 100 * (1 - (next.idle - clock.idle) / (next.total - clock.total))
    clock = next
    const top = rows.map((row) => [`${row.name}(${row.pid})`, row.cpu - (before.get(row.pid) ?? 0)] as const).toSorted((a, b) => b[1] - a[1]).slice(0, 5)
    before = new Map(rows.map((row) => [row.pid, row.cpu]))
    const count = (name: string) => rows.filter((row) => row.name.toLowerCase() === name).length
    const kills = rows.filter((row) => row.name.toLowerCase() === "taskkill.exe").map((row) => byID.get(row.parent)?.name ?? "?")
    console.log(
      `STALL ${now().toFixed(0)}s cpu=${busy.toFixed(0)}% snap=${took.toFixed(0)}ms ${Object.entries(state).map(([name, item]) => `${name}=${item.last}${item.from && performance.now() - item.from > 3000 ? `(now ${((performance.now() - item.from) / 1000).toFixed(0)})` : ""}`).join(" ")} n=${rows.length} bun=${count("bun.exe")} node=${count("node.exe")} pwsh=${count("pwsh.exe") + count("powershell.exe")} wmi=${count("wmiprvse.exe")} taskkill=${kills.length} top=${top.map(([name, ms]) => `${name}:${(ms / 1000).toFixed(1)}`).join(" ")}`,
    )
    await Bun.sleep(5000)
  }
}
await Promise.all([
  watch(),
  loop("tasklist", () => Bun.spawn(["tasklist", "/fo", "csv", "/nh"], quiet).exited),
  loop("start", () => Bun.spawn(["cmd", "/d", "/c", "exit"], quiet).exited),
  loop("taskkill", async () => {
    const child = Bun.spawn(["ping", "-n", "300", "127.0.0.1"], quiet)
    await Bun.spawn(["taskkill", "/pid", String(child.pid), "/T", "/F"], quiet).exited
    await child.exited
  }),
])
console.log(`STALL worst: ${Object.entries(state).map(([name, item]) => `${name}=${(item.worst / 1000).toFixed(1)}s`).join(" ")}`)
await Bun.write(names!, JSON.stringify(Object.fromEntries(seen)))
