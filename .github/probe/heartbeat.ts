// Sends signs of life off the machine through a check run, so that a runner that dies without a log leaves a trace.
import fs from "node:fs"
import os from "node:os"
const [name, done] = process.argv.slice(2)
const api = `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/check-runs`
const send = (method: string, url: string, body: unknown) =>
  fetch(url, { method, headers: { authorization: `Bearer ${process.env.BEAT_TOKEN}`, accept: "application/vnd.github+json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
    .then(async (response) => (response.ok ? response.json() : console.log(`BEAT ${response.status} ${await response.text()}`)))
    .catch((error) => console.log(`BEAT ${error}`))
const gib = (bytes: number) => (bytes / 2 ** 30).toFixed(1)
const lines: string[] = []
const begun = Date.now()
const beat = async () => {
  const t = performance.now()
  const list = await new Response(Bun.spawn(["tasklist", "/fo", "csv", "/nh"], { stdout: "pipe", stderr: "ignore" }).stdout).text()
  const rows = list.trim().split("\n").map((line) => line.split('","').map((cell) => cell.replaceAll('"', "").trim()))
  const counts = Object.entries(Object.groupBy(rows, (row) => row[0]!)).map(([key, value]) => [key, value!.length] as const).toSorted((a, b) => b[1] - a[1])
  const big = rows.map((row) => [row[0], Number((row[4] ?? "").replace(/\D/g, ""))] as const).toSorted((a, b) => b[1] - a[1]).slice(0, 3)
  const disk = ["C:\\", "D:\\"].map((drive) => { const s = fs.statfsSync(drive); return `${drive[0]}=${gib(s.bavail * s.bsize)}` })
  const system = ["Runner.Listener.exe", "Runner.Worker.exe", "hosted-compute-agent"].filter((item) => !rows.some((row) => row[0]!.startsWith(item)))
  lines.push(`${((Date.now() - begun) / 1000).toFixed(0)}s mem=${gib(os.freemem())} ${disk.join(" ")} procs=${rows.length} (${counts.slice(0, 4).map((item) => item.join(":")).join(" ")}) big=${big.map((item) => `${item[0]}:${(item[1] / 2 ** 20).toFixed(1)}G`).join(" ")} took=${(performance.now() - t).toFixed(0)}ms${system.length ? ` MISSING ${system}` : ""}`)
}
const output = () => ({ title: lines.at(-1)!.slice(0, 200), summary: lines.join("\n") })
await beat()
const run = await send("POST", api, { name: `beat ${name}`, head_sha: process.env.GITHUB_SHA, status: "in_progress", output: output() })
while (!fs.existsSync(done!)) {
  for (let i = 0; i < 45 && !fs.existsSync(done!); i++) await Bun.sleep(1000)
  await beat()
  if (run) await send("PATCH", `${api}/${run.id}`, { output: output() })
}
if (run) await send("PATCH", `${api}/${run.id}`, { status: "completed", conclusion: "neutral", output: output() })
console.log(lines.map((line) => `BEAT ${line}`).join("\n"))
