// Does `taskkill /T` end a process whose parent has exited, when another process now has that parent's ID?
import { spawn } from "node:child_process"
const ps = async (script: string) => {
  const child = Bun.spawn(["pwsh", "-NoLogo", "-NoProfile", "-Command", script], { stdout: "pipe", stderr: "pipe" })
  return (await new Response(child.stdout).text()).trim()
}
type Row = { id: number; parent: number; name: string; born: number }
const table = async (): Promise<Row[]> =>
  JSON.parse(await ps("Get-CimInstance Win32_Process | ForEach-Object { @{ id = $_.ProcessId; parent = $_.ParentProcessId; name = $_.Name; born = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 } } } | ConvertTo-Json -Compress"))
const rows = await table()
const byID = new Map(rows.map((row) => [row.id, row]))
console.log(`PROC ${rows.length} processes; this one's ancestors:`)
for (let row = byID.get(process.pid), n = 0; row && n < 15; n++) {
  const parent = byID.get(row.parent)
  const lost = !parent || parent.born > row.born
  console.log(`PROC   ${row.name} pid=${row.id} parent=${row.parent} ${lost ? "PARENT GONE" : ""}`)
  if (lost) break
  row = parent
}
const orphans = rows.filter((row) => row.parent !== 0 && !(byID.get(row.parent) && byID.get(row.parent)!.born <= row.born))
console.log(`PROC orphans: ${orphans.map((row) => `${row.name}(${row.id}<-${row.parent})`).join(" ")}`)

// Victims: long-lived processes whose parent (a cmd) has exited. A helper starts them and exits too, because Windows
// does not free a process ID while anyone still holds a handle to that process.
const helper = Bun.spawn([process.execPath, import.meta.dirname + "/orphans.ts"], { stdout: "pipe", stderr: "inherit" })
const marks = new Set<number>(JSON.parse(await new Response(helper.stdout).text()))
await helper.exited
const victims = (await table()).filter((row) => marks.has(row.parent) && row.name.toLowerCase().startsWith("ping"))
console.log(`PROC victims=${victims.length}`)
const wanted = new Map(victims.map((row) => [row.parent, row]))
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const end = Date.now() + 240_000
let spawned = 0
let hits = 0
const ids = new Set<number>()
const system = new Set<number>()
const worker = async () => {
  while (Date.now() < end && hits < 5) {
    // Waits on its open stdin, so it stays alive until it is killed.
    const child = spawn("cmd.exe", ["/d", "/c", "set /p x="], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true })
    spawned++
    const exited = new Promise((resolve) => child.once("exit", resolve))
    ids.add(child.pid!)
    const heirs = orphans.filter((row) => row.parent === child.pid)
    if (heirs.length && !system.has(child.pid!)) {
      system.add(child.pid!)
      // Without /F nothing is forced: console and system processes have no window to close, so taskkill only names them.
      const safe = heirs.every((row) => ["wininit.exe", "csrss.exe"].includes(row.name))
      console.log(`PROC start ${spawned}: a plain cmd got pid ${child.pid}, the old parent of ${heirs.map((row) => `${row.name}(${row.id})`).join(" ")}`)
      if (safe) {
        const kill = Bun.spawn(["taskkill", "/pid", String(child.pid), "/T"], { stdout: "pipe", stderr: "pipe" })
        const out = (await new Response(kill.stdout).text()) + (await new Response(kill.stderr).text())
        console.log(out.trim().split("\n").map((line) => "PROC   taskkill /T without /F: " + line.trim()).join("\n"))
      }
    }
    const victim = wanted.get(child.pid!)
    if (victim && alive(victim.id)) {
      wanted.delete(child.pid!)
      hits++
      const kill = Bun.spawn(["taskkill", "/pid", String(child.pid), "/T", "/F"], { stdout: "pipe", stderr: "pipe" })
      const out = (await new Response(kill.stdout).text()) + (await new Response(kill.stderr).text())
      await Bun.sleep(300)
      console.log(`PROC HIT after ${spawned} starts: pid ${child.pid} reused; unrelated ${victim.name} ${victim.id} alive after taskkill /T: ${alive(victim.id)}\n${out.trim().split("\n").map((line) => "PROC   " + line.trim()).join("\n")}`)
    }
    child.kill()
    await exited
  }
}
await Promise.all(Array.from({ length: 12 }, worker))
console.log(`PROC starts=${spawned} different ids=${ids.size} hits=${hits}; also got the old parent ID of: ${orphans.filter((row) => system.has(row.parent)).map((row) => `${row.name}<-${row.parent}`).join(" ") || "none"}`)
for (const victim of victims) if (alive(victim.id)) try { process.kill(victim.id) } catch {}
process.exit(0)
