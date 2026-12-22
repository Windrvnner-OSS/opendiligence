// Runs as a Windows system service task, outside the session of the job, so it still reports after that session is ended.
// It asks Windows to record which process ends any process that was there from the start, and reports that at once.
import fs from "node:fs"
import os from "node:os"
const input = JSON.parse(fs.readFileSync(process.argv[2]!, "utf8")) as { name: string; done: string; log: string; token: string; repo: string; sha: string; every: number; stall: number }
const api = `https://api.github.com/repos/${input.repo}/check-runs`
let left = "?"
const send = (method: string, url: string, body: unknown) =>
  fetch(url, { method, headers: { authorization: `Bearer ${input.token}`, accept: "application/vnd.github+json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
    .then(async (response) => ((left = response.headers.get("x-ratelimit-remaining") ?? "?"), response.ok ? response.json() : undefined))
    .catch(() => undefined)
const run = async (...command: string[]) => (await Bun.spawn(command, { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true }).stdout.text()).replace(/\r/g, "")
const shell = (script: string) => run("powershell", "-NoProfile", "-NonInteractive", "-Command", script)
const lines: string[] = []
const found: string[] = []
const begun = Date.now()
const read = () => (fs.existsSync(input.log) ? fs.readFileSync(input.log, "utf8").replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((row) => row.trim()).filter(Boolean) : [])
let before: { idle: number; all: number } | undefined
const note = () => {
  const cpu = os.cpus().reduce((sum, item) => ({ idle: sum.idle + item.times.idle, all: sum.all + Object.values(item.times).reduce((a, b) => a + b, 0) }), { idle: 0, all: 0 })
  const busy = before ? Math.round(100 * (1 - (cpu.idle - before.idle) / Math.max(1, cpu.all - before.all))) : 0
  before = cpu
  const rows = read()
  lines.push(`${((Date.now() - begun) / 1000).toFixed(0)}s ${new Date().toISOString().slice(11, 19)} api=${left} free=${(os.freemem() / 2 ** 30).toFixed(1)}G cpu=${busy}%\n    ${[...rows.filter((row) => row.includes("HARDWARE")), ...rows.filter((row) => !row.includes("HARDWARE")).slice(-3)].map((row) => row.slice(0, 160)).join("\n    ") || "no output yet"}`)
}
const hide = (text: string) => text.replaceAll(input.token, "***").replace(/gh[a-z]_[A-Za-z0-9_]+/g, "***").replace(/(basic|bearer|token)[ =:]+[A-Za-z0-9+/=_.-]{16,}/gi, "$1 ***")
const output = () => ({ title: lines.at(-1)!.split("\n")[0]!, summary: hide(`${found.map((row) => `FOUND ${row}`).join("\n")}\n${lines.slice(-5).join("\n")}`).slice(0, 60_000) })

// Record who ends these programs (Windows' silent process exit monitor), and every new process with its command line.
const programs = (await shell("Get-Process | Where-Object { $_.Name -notmatch '^(bash|sh|bun|node|git|sleep|taskhostw|conhost|powershell|pwsh|cmd|env|tail|tee|grep|WmiPrvSE|svchost)$' } | ForEach-Object { $_.Name + '.exe' } | Sort-Object -Unique")).split("\n").filter(Boolean)
const root = "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"
for (const program of programs) {
  await run("reg", "add", `${root}\\Image File Execution Options\\${program}`, "/v", "GlobalFlag", "/t", "REG_DWORD", "/d", "512", "/f")
  await run("reg", "add", `${root}\\SilentProcessExit\\${program}`, "/v", "ReportingMode", "/t", "REG_DWORD", "/d", "4", "/f")
}
await run("reg", "add", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\\Audit", "/v", "ProcessCreationIncludeCmdLine_Enabled", "/t", "REG_DWORD", "/d", "1", "/f")
await run("auditpol", "/set", "/subcategory:{0CCE922B-69AE-11D9-BED3-505054503030}", "/success:enable")
await run("wevtutil", "sl", "Security", "/ms:209715200")
const sessions = async () => (await shell("Get-Process winlogon, explorer, Runner.Worker, Runner.Listener -ErrorAction SilentlyContinue | ForEach-Object { $_.Name + ':' + $_.Id + ':s' + $_.SessionId }")).split("\n").filter(Boolean).join(" ")
found.push(`at start: ${await sessions()} | watching ${programs.length} programs | ${(await run("auditpol", "/get", "/subcategory:{0CCE922B-69AE-11D9-BED3-505054503030}")).split("\n").at(-2)?.trim() ?? "no audit"}`)
note()
let last = Date.now()
let beat = await send("POST", api, { name: `beat ${input.name}`, head_sha: input.sha, status: "in_progress", output: output() })
const post = async (more: object = {}) => {
  note()
  if (!beat) beat = await send("POST", api, { name: `beat ${input.name}`, head_sha: input.sha, status: "in_progress", output: output() })
  const sent = beat && (await send("PATCH", `${api}/${beat.id}`, { output: output(), ...more }))
  if (!sent) last = 0
}
fs.writeFileSync(input.done + ".ready", "")
const seen = new Set<string>()
let size = -1, moved = Date.now(), stalled = false
while (!fs.existsSync(input.done)) {
  await Bun.sleep(last === 0 ? 120_000 : 5000)
  const events = await run("wevtutil", "qe", "Application", "/q:*[System[Provider[@Name='Microsoft-Windows-ProcessExitMonitor']]]", "/f:xml", "/c:20", "/rd:true")
  const fresh = [...events.matchAll(/<Event .*?<\/Event>/gs)].map((match) => match[0]).filter((event) => {
    const id = event.match(/<EventRecordID>(\d+)/)?.[1] ?? event
    return seen.has(id) ? false : (seen.add(id), true)
  })
  const told = fresh.map((event) => ({ at: event.match(/SystemTime='([^']+)'/)?.[1]?.slice(11, 23), data: [...event.matchAll(/<Data[^>]*>([^<]*)<\/Data>/g)].map((match) => match[1]!) }))
    .filter((event) => event.data.length > 4 || /winlogon|dwm|Runner|explorer|csrss/i.test(event.data[0] ?? ""))
  for (const event of told) found.push(`${event.at} ${event.data.join(" | ")}`)
  if (told.length) {
    await post()
    const recent = (await shell("Get-WinEvent -FilterHashtable @{LogName='Security';Id=4688} -MaxEvents 500 2>&1 | ForEach-Object { if ($_.Properties) { $_.TimeCreated.ToUniversalTime().ToString('HH:mm:ss.fff') + ' ' + $_.Properties[4].Value + ' <- ' + $_.Properties[7].Value + ' ' + $_.Properties[5].Value + ' :: ' + $_.Properties[8].Value } else { [string]$_ } }"))
    const ends = told.flatMap((event) => event.data.slice(-2))
    const rows = recent.split("\n").filter(Boolean)
    found.push(`the processes named above:\n${rows.filter((row) => ends.some((pid) => row.includes(` ${pid} <- `))).map((row) => row.slice(0, 600)).join("\n")}`)
    found.push(`now: ${await sessions()}`, `new processes, latest first:\n${rows.slice(0, 120).map((row) => row.slice(0, 230)).join("\n")}`)
    last = Date.now(); await post()
  }
  const now = fs.existsSync(input.log) ? fs.statSync(input.log).size : 0
  if (now !== size) { size = now; moved = Date.now() }
  if (!stalled && Date.now() - moved > input.stall * 1000) {
    stalled = true
    const busy = await shell("$a = @{}; Get-Process | ForEach-Object { $a[$_.Id] = $_.CPU }; Start-Sleep 5; $b = Get-Process; Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'turbo|bun|bash|node|cmd|git' } | ForEach-Object { $p = $_; $c = ($b | Where-Object Id -eq $p.ProcessId).CPU - $a[[int]$p.ProcessId]; '{0:n1}s of 5 | {1} {2} <- {3} | {4} | {5}' -f $c, $p.Name, $p.ProcessId, $p.ParentProcessId, $p.CreationDate.ToUniversalTime().ToString('HH:mm:ss'), $p.CommandLine }")
    found.push(`no progress for ${input.stall} s:\n${busy.split("\n").map((row) => row.slice(0, 260)).join("\n")}`)
    last = Date.now(); await post()
  }
  if (Date.now() - last > input.every * 1000) { last = Date.now(); await post() }
}
await post({ status: "completed", conclusion: "neutral" })
