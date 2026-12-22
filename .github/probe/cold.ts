// Next to the full suite: how slow C: is, what the storage service reads, and how long a cold PowerShell start takes.
import { dlopen, ptr, toArrayBuffer } from "bun:ffi"
import fs from "node:fs"
const done = process.argv[2]!
const k = dlopen("kernel32.dll", {
  OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
  GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  GetProcessIoCounters: { args: ["ptr", "ptr"], returns: "i32" },
  GetSystemTimes: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
  CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "ptr" },
  SetFilePointerEx: { args: ["ptr", "i64", "ptr", "u32"], returns: "i32" },
  ReadFile: { args: ["ptr", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
  VirtualAlloc: { args: ["ptr", "u64", "u32", "u32"], returns: "ptr" },
}).symbols
const nt = dlopen("ntdll.dll", {
  RtlAdjustPrivilege: { args: ["u32", "u8", "u8", "ptr"], returns: "u32" },
  NtSetSystemInformation: { args: ["u32", "ptr", "u32"], returns: "u32" },
}).symbols
const begun = performance.now()
const now = () => (performance.now() - begun) / 1000
const clock = () => new Date().toISOString().slice(11, 19)
const old = Buffer.alloc(8)
console.log(`COLD privilege ${nt.RtlAdjustPrivilege(13, 1, 0, ptr(old)).toString(16)}`)
const purge = () => { const order = Buffer.alloc(4); order.writeUInt32LE(4); return nt.NtSetSystemInformation(80, ptr(order), 4) }
const file = "C:\\Windows\\System32\\ntoskrnl.exe"
const size = fs.statSync(file).size
const handle = k.CreateFileW(ptr(Buffer.from(file + "\0", "utf16le")), 0x80000000, 7, null, 3, 0x20000000, null)
const page = k.VirtualAlloc(null, 4096, 0x3000, 4)
const count = Buffer.alloc(8)
const read = () => {
  const from = performance.now()
  k.SetFilePointerEx(handle, BigInt(Math.floor((Math.random() * (size - 8192)) / 4096) * 4096), null, 0)
  k.ReadFile(handle, page, 4096, ptr(count), null)
  return performance.now() - from
}
const line = Bun.spawnSync(["sc", "queryex", "StorSvc"]).stdout.toString()
const pid = Number(/PID\s*:\s*(\d+)/.exec(line)?.[1] ?? 0)
console.log(`COLD StorSvc ${/STATE\s*:\s*\d+\s+(\w+)/.exec(line)?.[1]} pid ${pid}`)
const service = () => {
  const id = Number(/PID\s*:\s*(\d+)/.exec(Bun.spawnSync(["sc", "queryex", "StorSvc"]).stdout.toString())?.[1] ?? 0)
  if (!id) return { cpu: 0, ops: 0, bytes: 0, other: 0 }
  const open = k.OpenProcess(0x1000, 0, id)
  if (!open) return { cpu: 0, ops: 0, bytes: 0, other: 0 }
  const times = [0, 1, 2, 3].map(() => Buffer.alloc(8))
  k.GetProcessTimes(open, ...(times.map((item) => ptr(item)) as [any, any, any, any]))
  const io = Buffer.alloc(48)
  k.GetProcessIoCounters(open, ptr(io))
  const n = (at: number) => Number(io.readBigUInt64LE(at))
  return { cpu: Number(times[2]!.readBigUInt64LE() + times[3]!.readBigUInt64LE()) / 1e7, ops: n(0), bytes: n(24), other: n(16) }
}
const system = () => { const t = [0, 1, 2].map(() => Buffer.alloc(8)); k.GetSystemTimes(ptr(t[0]!), ptr(t[1]!), ptr(t[2]!)); const [i, a, b] = t.map((item) => Number(item.readBigUInt64LE())); return { idle: i!, total: a! + b! } }
let before = service()
let cpu = system()
while (!fs.existsSync(done)) {
  const samples: number[] = []
  for (let i = 0; i < 8; i++) { for (let j = 0; j < 5; j++) samples.push(read()); await Bun.sleep(1000) }
  const purged = purge()
  const from = performance.now()
  await Bun.spawn(["C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "exit 0"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).exited
  const cold = (performance.now() - from) / 1000
  const again = performance.now()
  await Bun.spawn(["C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "exit 0"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" }).exited
  const warm = (performance.now() - again) / 1000
  const next = service()
  const c = system()
  samples.sort((a, b) => a - b)
  console.log(`COLD ${now().toFixed(0)}s ${clock()} cpu ${(100 * (1 - (c.idle - cpu.idle) / (c.total - cpu.total))).toFixed(0)}% start cold ${cold.toFixed(1)} warm ${warm.toFixed(1)} | C: read ms median ${samples[20]!.toFixed(1)} worst ${samples.at(-1)!.toFixed(0)} | StorSvc cpu ${(next.cpu - before.cpu).toFixed(1)}s reads ${next.ops - before.ops} other ${next.other - before.other} MB ${((next.bytes - before.bytes) / 2 ** 20).toFixed(0)}${purged ? ` purge ${purged.toString(16)}` : ""}`)
  before = next
  cpu = c
}
process.exit(0)
