// Shows whether Turbo ends processes that are not its own. It starts harmless processes whose parent has already exited,
// runs one tiny suite through Turbo over and over, and reports which of the harmless processes were ended.
import { dlopen } from "bun:ffi"
import fs from "node:fs"
const log = process.argv[2]!
const say = (line: string) => fs.appendFileSync(log, `${new Date().toISOString().slice(11, 19)} ${line}\n`)
const kernel = dlopen("kernel32.dll", { OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" }, CloseHandle: { args: ["u64"], returns: "i32" } }).symbols
const may = (pid: number) => {
  const handle = kernel.OpenProcess(1, 0, pid)
  if (BigInt(handle) === 0n) return false
  kernel.CloseHandle(handle)
  return true
}
const table = async () => {
  const text = await Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $(if ($_.CreationDate) { $_.CreationDate.Ticks } else { 0 }) }"], { stdout: "pipe" }).stdout.text()
  return text.split("\n").map((row) => row.trim().split("|")).filter((row) => row.length === 4).map((row) => ({ pid: Number(row[0]), parent: Number(row[1]), name: row[2]!, born: Number(row[3]) }))
}
const start = await table()
const byPid = new Map(start.map((row) => [row.pid, row]))
const stale = start.filter((row) => row.parent > 4 && !(byPid.get(row.parent) && byPid.get(row.parent)!.born <= row.born))
say(`HARDWARE stale parents, may be ended: ${stale.filter((row) => may(row.pid)).map((row) => `${row.name}(${row.pid}<${row.parent})`).join(" ")}`)
say(`HARDWARE stale parents, protected: ${stale.filter((row) => !may(row.pid)).map((row) => `${row.name}(${row.pid}<${row.parent})`).join(" ")}`)
const own = Array.from({ length: 300 }, () => Bun.spawn(["cmd", "/d", "/c", "start /b ping -n 3000 127.0.0.1 > nul"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }))
await Promise.all(own.map((child) => child.exited))
const parents = new Set(own.map((child) => child.pid))
const bait = (await table()).filter((row) => row.name.toLowerCase() === "ping.exe" && parents.has(row.parent))
say(`HARDWARE bait ${bait.length} turbo ${(await Bun.spawn(["bun", "turbo", "--version"], { stdout: "pipe" }).stdout.text()).trim()}`)
const env = { ...process.env, GITHUB_ACTIONS: "false", AGENT: "0", BEAT_TOKEN: undefined }
const gone = new Set<number>()
const end = Date.now() + 12 * 60_000
for (let n = 1; Date.now() < end; n++) {
  await Bun.spawn(["bun", "turbo", "test", "--force", "--filter=@opencode/legacy"], { env, stdout: "ignore", stderr: "ignore" }).exited
  if (n % 25) continue
  const alive = new Set((await table()).filter((row) => row.name.toLowerCase() === "ping.exe").map((row) => row.pid))
  bait.filter((row) => !alive.has(row.pid)).forEach((row) => gone.add(row.pid))
  say(`RUN ${n} bait ended: ${gone.size} of ${bait.length}`)
}
bait.filter((row) => !gone.has(row.pid)).forEach((row) => { try { process.kill(row.pid) } catch {} })
say("done")
