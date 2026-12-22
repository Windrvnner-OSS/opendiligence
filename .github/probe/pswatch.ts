// Dumps the stacks of PowerShell processes that live unusually long, to see what they wait for.
import { dlopen, ptr } from "bun:ffi"
import fs from "node:fs"
const done = process.argv[2]!
const k = dlopen("kernel32.dll", {
  CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "ptr" },
  Process32FirstW: { args: ["ptr", "ptr"], returns: "i32" },
  Process32NextW: { args: ["ptr", "ptr"], returns: "i32" },
  OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
  GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  CloseHandle: { args: ["ptr"], returns: "i32" },
}).symbols
const entry = Buffer.alloc(568)
const times = [0, 1, 2, 3].map(() => Buffer.alloc(8))
const snapshot = () => {
  const handle = k.CreateToolhelp32Snapshot(2, 0)
  const rows = new Map<number, { name: string; cpu: number; parent: number }>()
  entry.writeUInt32LE(568, 0)
  for (let ok = k.Process32FirstW(handle, ptr(entry)); ok; ok = k.Process32NextW(handle, ptr(entry))) {
    const pid = entry.readUInt32LE(8)
    const open = k.OpenProcess(0x1000, 0, pid)
    const got = open ? k.GetProcessTimes(open, ...(times.map((item) => ptr(item)) as [any, any, any, any])) : 0
    if (open) k.CloseHandle(open)
    rows.set(pid, { name: entry.toString("utf16le", 44, 564).split("\0")[0]!, parent: entry.readUInt32LE(32), cpu: got ? Number(times[2]!.readBigUInt64LE() + times[3]!.readBigUInt64LE()) / 1e7 : 0 })
  }
  k.CloseHandle(handle)
  return rows
}
const cdb = ["C:/Program Files (x86)/Windows Kits/10/Debuggers/x64/cdb.exe", "C:/Program Files/Windows Kits/10/Debuggers/x64/cdb.exe"].find((file) => fs.existsSync(file))
const begun = performance.now()
const now = () => (performance.now() - begun) / 1000
console.log(`PSW cdb=${cdb ?? "none"} dotnet-stack=${Bun.which("dotnet-stack") ?? "none"}`)
const born = new Map<number, number>()
const shots = new Map<number, number>()
let total = 0
let started = 0
const dumps = process.argv[3]!
fs.mkdirSync(dumps, { recursive: true })
const shoot = async (pid: number, name: string) => {
  const from = performance.now()
  await Bun.spawn([cdb!, "-pv", "-p", String(pid), "-c", `.dump /mt ${dumps}\\${name}.dmp; qd`], { stdout: "ignore", stderr: "ignore", stdin: "ignore", timeout: 40_000 }).exited
  console.log(`PSW dump ${name} took ${((performance.now() - from) / 1000).toFixed(1)}s, ${fs.existsSync(`${dumps}/${name}.dmp`) ? "written" : "MISSING"}`)
}
const interesting = /^(MsMpEng|MpSigStub|UpdatePlatform|TiWorker|MpCmdRun)/i
let earlier = snapshot()
let checked = 0
let downUntil = -1
let volley = 0
let lastVolley = -10
const lifetimes: number[] = []
let last = new Set<number>()
while (!fs.existsSync(done)) {
  const rows = snapshot()
  for (const [pid, row] of rows) if (interesting.test(row.name) && !earlier.has(pid)) console.log(`PSW ${now().toFixed(0)}s + ${row.name}(${pid})`)
  for (const [pid, row] of earlier) if (interesting.test(row.name) && !rows.has(pid)) console.log(`PSW ${now().toFixed(0)}s - ${row.name}(${pid})`)
  const span = now() - checked
  const hot = [...rows].filter(([pid, row]) => /^(svchost|MsMpEng|TiWorker)/i.test(row.name) && row.cpu - (earlier.get(pid)?.cpu ?? row.cpu) > span * 0.6).map(([pid, row]) => `${row.name}(${pid})`)
  if (hot.length && Math.round(now()) % 5 === 0) console.log(`PSW ${now().toFixed(0)}s busy ${hot.join(" ")}`)
  const gone = [...earlier].some(([pid, row]) => /^MsMpEng/i.test(row.name) && !rows.has(pid))
  if (gone) downUntil = now() + 25
  earlier = rows
  checked = now()
  const shells = [...rows].filter(([, row]) => /^(pwsh|powershell)\.exe$/i.test(row.name))
  for (const pid of last) if (!shells.some(([id]) => id === pid)) { lifetimes.push(now() - born.get(pid)!); born.delete(pid); shots.delete(pid) }
  last = new Set(shells.map(([pid]) => pid))
  if (cdb && now() < downUntil && now() - lastVolley > 3 && volley < 8) {
    lastVolley = now()
    volley++
    for (const [pid, row] of shells.slice(0, 5)) {
      console.log(`PSW ${now().toFixed(0)}s Defender down, ${row.name}(${pid}) alive ${(now() - (born.get(pid) ?? now())).toFixed(0)}s cpu ${row.cpu.toFixed(1)}s`)
      void shoot(pid, `down${volley}-${row.name.slice(0, 4)}-${pid}`)
    }
  }
  for (const [pid, row] of shells) {
    if (!born.has(pid)) { born.set(pid, now()); started++ }
    const age = now() - born.get(pid)!
    const taken = shots.get(pid) ?? 0
    if (age < [15, 25, 40][taken]! || taken > 2 || total >= 16) continue
    shots.set(pid, taken + 1)
    total++
    const busy = [...rows].filter(([id]) => id !== pid).map(([, other]) => other.name)
    console.log(`PSW ${now().toFixed(0)}s ${new Date().toISOString().slice(11, 19)} ${row.name}(${pid}) alive ${age.toFixed(0)}s cpu ${row.cpu.toFixed(1)}s parent ${rows.get(row.parent)?.name ?? "gone"} of ${rows.get(rows.get(row.parent)?.parent ?? 0)?.name ?? "?"}; other shells ${busy.filter((name) => /^(pwsh|powershell)/i.test(name)).length}`)
    if (cdb) void shoot(pid, `${row.name.slice(0, 4)}-${pid}-${taken}`)
  }
  await Bun.sleep(500)
}
const sorted = lifetimes.toSorted((a, b) => b - a)
console.log(`PSW started ${started}; longest lives ${sorted.slice(0, 12).map((item) => item.toFixed(0)).join(" ")} s; over 8 s: ${sorted.filter((item) => item > 8).length}`)
process.exit(0)
