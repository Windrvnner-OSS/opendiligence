// Sends the last test output off the machine through a check run, so that a runner that dies without a log leaves a trace.
import fs from "node:fs"
import os from "node:os"
const [name, done, log] = process.argv.slice(2)
const api = `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/check-runs`
const send = (method: string, url: string, body: unknown) =>
  fetch(url, { method, headers: { authorization: `Bearer ${process.env.BEAT_TOKEN}`, accept: "application/vnd.github+json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
    .then(async (response) => (response.ok ? response.json() : console.log(`BEAT ${response.status} ${await response.text()}`)))
    .catch((error) => console.log(`BEAT ${error}`))
const lines: string[] = []
const begun = Date.now()
const clean = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "")
// Per suite, the last test file that began and the last line it printed.
const running = async () => {
  if (!fs.existsSync(log!)) return "no output yet"
  const file = Bun.file(log!)
  const rows = clean(await file.slice(Math.max(0, file.size - 400_000)).text()).split("\n")
  const last = new Map<string, { file: string; line: string }>()
  for (const row of rows) {
    const match = /^(\S+):test: (.*?)\r?$/.exec(row)
    if (!match || !match[2]!.trim()) continue
    const entry = last.get(match[1]!) ?? { file: "", line: "" }
    if (/^\S+\.test\.tsx?:$/.test(match[2]!)) entry.file = match[2]!.slice(0, -1)
    entry.line = match[2]!.slice(0, 110)
    last.set(match[1]!, entry)
  }
  return [...last].map(([suite, entry]) => `${suite} [${entry.file}] ${entry.line}`).join("\n    ")
}
const beat = async () => {
  const cpu = os.cpus().reduce((sum, item) => ({ idle: sum.idle + item.times.idle, all: sum.all + Object.values(item.times).reduce((a, b) => a + b, 0) }), { idle: 0, all: 0 })
  const busy = previous ? Math.round(100 * (1 - (cpu.idle - previous.idle) / Math.max(1, cpu.all - previous.all))) : 0
  previous = cpu
  lines.push(`${((Date.now() - begun) / 1000).toFixed(0)}s ${new Date().toISOString().slice(11, 19)} free=${(os.freemem() / 2 ** 30).toFixed(1)}G cpu=${busy}%\n    ${await running()}`)
}
let previous: { idle: number; all: number } | undefined
const output = () => ({ title: lines.at(-1)!.split("\n")[0]!, summary: lines.slice(-12).join("\n") })
await beat()
const run = await send("POST", api, { name: `beat ${name}`, head_sha: process.env.GITHUB_SHA, status: "in_progress", output: output() })
while (!fs.existsSync(done!)) {
  for (let i = 0; i < 25 && !fs.existsSync(done!); i++) await Bun.sleep(1000)
  await beat()
  if (run) await send("PATCH", `${api}/${run.id}`, { output: output() })
}
if (run) await send("PATCH", `${api}/${run.id}`, { status: "completed", conclusion: "neutral", output: output() })
console.log(lines.map((line) => `BEAT ${line}`).join("\n"))
