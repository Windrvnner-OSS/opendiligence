// TEMPORARY: Windows CI diagnostics. Never merged.
import { appendFileSync } from "node:fs"
const file = process.env.DIAG_LOG
export const diag = (line: string) => {
  if (file) appendFileSync(file, `${new Date().toISOString()} pid=${process.pid} ${line}\n`)
}
export const snapshot = async (label: string) => {
  if (!file || process.platform !== "win32") return
  const script =
    "$c=(Get-CimInstance Win32_Processor).LoadPercentage; \"load=$c\"; Get-CimInstance Win32_Process | ? { $_.Name -match 'bun|git|pwsh|node|MsMpEng' } | % { '{0} ppid={1} cpu={2}ms rss={3}MB started={4:HH:mm:ss.fff} {5} {6}' -f $_.ProcessId,$_.ParentProcessId,[int](($_.KernelModeTime+$_.UserModeTime)/10000),[int]($_.WorkingSetSize/1MB),$_.CreationDate,$_.Name,(\"$($_.CommandLine)\".Substring(0,[Math]::Min(170,\"$($_.CommandLine)\".Length))) }"
  const child = Bun.spawn(["powershell", "-NoProfile", "-Command", script], { stdout: "pipe", stderr: "pipe" })
  diag(`SNAPSHOT ${label}\n${await new Response(child.stdout).text()}${await new Response(child.stderr).text()}`)
}
