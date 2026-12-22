// Is there a moment, once per machine, when script checks, file writes or process starts stall? And who causes it?
import { dlopen, ptr } from "bun:ffi"
import fs from "node:fs"
import path from "node:path"
const seconds = Number(process.argv[2])
const begun = performance.now()
const now = () => (performance.now() - begun) / 1000
const over = () => now() > seconds
const say = (text: string) => console.log(`DEF ${now().toFixed(0)}s ${text}`)
const all: Record<string, number[]> = {}
const loop = async (name: string, pause: number, slow: number, run: () => Promise<unknown>) => {
  const list = (all[name] = [] as number[])
  while (!over()) {
    const from = performance.now()
    await run()
    const took = performance.now() - from
    list.push(took)
    if (took > slow) say(`SLOW ${name} took ${(took / 1000).toFixed(1)}s, began at ${((from - begun) / 1000).toFixed(0)}s`)
    await Bun.sleep(pause)
  }
}
const quiet = { stdout: "ignore", stderr: "ignore", stdin: "ignore" } as const
const lines = async (command: string[], each: (line: string) => void) => {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "inherit", stdin: "ignore" })
  let rest = ""
  for await (const chunk of child.stdout) {
    const parts = (rest + new TextDecoder().decode(chunk)).split(/\r?\n/)
    rest = parts.pop()!
    parts.filter(Boolean).forEach(each)
  }
}
const script = (code: string) => ["pwsh", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", code]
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
  const rows = new Map<number, { name: string; cpu: number }>()
  entry.writeUInt32LE(568, 0)
  for (let ok = k.Process32FirstW(handle, ptr(entry)); ok; ok = k.Process32NextW(handle, ptr(entry))) {
    const pid = entry.readUInt32LE(8)
    const open = k.OpenProcess(0x1000, 0, pid)
    const got = open ? k.GetProcessTimes(open, ...(times.map((item) => ptr(item)) as [any, any, any, any])) : 0
    if (open) k.CloseHandle(open)
    rows.set(pid, { name: entry.toString("utf16le", 44, 564).split("\0")[0]!, cpu: got ? Number(times[2]!.readBigUInt64LE() + times[3]!.readBigUInt64LE()) / 1e4 : 0 })
  }
  k.CloseHandle(handle)
  return rows
}
const interesting = /^(MsMpEng|MpSigStub|UpdatePlatform|TiWorker|TrustedInstaller|wuauclt|MoUsoCoreWorker|usoclient|MpCmdRun|AM_|mpam|NisSrv)/i
const watch = async () => {
  let before = snapshot()
  const services = new Map<number, string>()
  while (!over()) {
    await Bun.sleep(5000)
    const rows = snapshot()
    for (const [pid, row] of rows) if (interesting.test(row.name) && !before.has(pid)) say(`NEW process ${row.name}(${pid})`)
    for (const [pid, row] of before) if (interesting.test(row.name) && !rows.has(pid)) say(`ENDED process ${row.name}(${pid})`)
    const busy = [...rows].map(([pid, row]) => ({ pid, name: row.name, ms: row.cpu - (before.get(pid)?.cpu ?? 0) })).filter((row) => row.ms > 1500 && !/^bun|^pwsh/.test(row.name))
    before = rows
    for (const row of busy.filter((row) => /^svchost/i.test(row.name) && !services.has(row.pid))) {
      const text = await new Response(Bun.spawn(["tasklist", "/svc", "/fo", "csv", "/nh", "/fi", `PID eq ${row.pid}`], { stdout: "pipe" }).stdout).text()
      services.set(row.pid, text.trim().split('","').at(-1)!.replaceAll('"', ""))
    }
    if (busy.length) say(`BUSY ${busy.map((row) => `${row.name}(${row.pid})${services.has(row.pid) ? `[${services.get(row.pid)}]` : ""}:${(row.ms / 1000).toFixed(1)}`).join(" ")}`)
  }
}
const file = (name: string, dir: string) => {
  fs.mkdirSync(dir, { recursive: true })
  const bytes = Buffer.alloc(20_000, "opendiligence ")
  let i = 0
  return loop(name, 100, 500, async () => {
    const to = path.join(dir, `f${i++}.xlsx`)
    await fs.promises.writeFile(to + ".tmp", bytes)
    await fs.promises.rename(to + ".tmp", to)
    await fs.promises.readFile(to)
    await fs.promises.unlink(to)
  })
}
let amsi = 0
await Promise.all([
  watch(),
  file("write C", path.join(process.env.LOCALAPPDATA!, "Temp", "def")),
  file("write D", path.join(process.env.RUNNER_TEMP!, "def")),
  loop("start", 1000, 1500, () => Bun.spawn(["cmd", "/d", "/c", "exit"], quiet).exited),
  loop("start pwsh", 2000, 4000, () => Bun.spawn(script("exit"), quiet).exited),
  loop("scan test", 500, 8000, () => Bun.spawn([process.execPath, "test", "--timeout=300000", "test/shell-scan/powershell-runtime.test.ts"], { ...quiet, cwd: "packages/core" }).exited),
  lines(
    script(`$end=(Get-Date).AddSeconds(${seconds}); $w=[Diagnostics.Stopwatch]::new(); $n=0; while((Get-Date) -lt $end){ $n++; $w.Restart(); $null=[scriptblock]::Create("1+$n").Invoke(); if($w.ElapsedMilliseconds -gt 300){ "one script took $($w.ElapsedMilliseconds) ms" }; if($n % 200 -eq 0){ Start-Sleep -Milliseconds 100 } }; "scripts run: $n"`),
    (line) => (amsi++ < 60 || line.startsWith("scripts") ? say(`AMSI ${line}`) : undefined),
  ),
  lines(
    script(`$end=(Get-Date).AddSeconds(${seconds - 5}); $old=''; while((Get-Date) -lt $end){ try { $s=Get-MpComputerStatus -ErrorAction Stop; $t="platform=$($s.AMProductVersion) engine=$($s.AMEngineVersion) mode=$($s.AMRunningMode) realtime=$($s.RealTimeProtectionEnabled)" } catch { $t="no answer: $($_.Exception.Message)" }; $t+=" wuauserv=$((Get-Service wuauserv).Status)"; if($t -ne $old){ $t; $old=$t }; Start-Sleep 5 }`),
    (line) => say(`STATUS ${line}`),
  ),
])
for (const [name, list] of Object.entries(all)) {
  const sorted = list.toSorted((a, b) => a - b)
  say(`SUM ${name}: ${list.length} times, median ${sorted[Math.floor(list.length / 2)]!.toFixed(0)} ms, worst ${(sorted.at(-1)! / 1000).toFixed(1)} s`)
}
process.exit(0)
