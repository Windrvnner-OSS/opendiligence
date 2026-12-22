// Times each phase of the PowerShell scan test's script, without changing what it does.
import fs from "node:fs"
import path from "node:path"
const file = path.resolve("packages/core/test/shell-scan/powershell-runtime.test.ts")
const copy = path.resolve("packages/core/test/shell-scan/phases-copy.ts")
const text = fs.readFileSync(file, "utf8").replace('import { expect, test } from "bun:test"', "const stub: any = () => stub; stub.each = stub.skipIf = stub; const expect = stub, test = stub")
fs.writeFileSync(copy, `${text}\nexport { fixtures, oracle }\n`)
const { fixtures, oracle } = await import(copy)
fs.rmSync(copy)
const replace = (source: string, from: string, to: string) => { if (!source.includes(from)) throw new Error(`missing: ${from}`); return source.replace(from, () => to) }
const lap = (name: string) => `; $script:t['${name}'] += $script:w.Elapsed.TotalMilliseconds; $script:w.Restart();`
let timed = `$script:t = @{ start = 0; parse = 0; walk = 0; run = 0; result = 0; json = 0 }; $script:w = [System.Diagnostics.Stopwatch]::StartNew()\n${oracle}`
timed = replace(timed, "  $tokens = $null\n", `  ${lap("result")}\n  $tokens = $null\n`)
timed = replace(timed, "  # One walk of the tree", `  ${lap("parse")}\n  # One walk of the tree`)
timed = replace(timed, "  $script:seen.Clear()\n", `  ${lap("walk")}\n  $script:seen.Clear()\n`)
timed = replace(timed, "  @{\n    source = $source\n", `  ${lap("run")}\n  @{\n    source = $source\n`)
timed = replace(timed, "ConvertTo-Json -InputObject", `${lap("result")}\n$json = ConvertTo-Json -InputObject`)
timed += `\n${lap("json")}\n[Console]::Error.WriteLine((ConvertTo-Json $script:t -Compress)); [Console]::Out.Write($json)\n`
const pwsh = Bun.which("pwsh") ?? "powershell.exe"
console.log(`PHASES fixtures=${fixtures.length}`)
for (let i = 0; i < 3; i++) {
  const begun = performance.now()
  const child = Bun.spawn([pwsh, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", timed], { stdin: new Blob([JSON.stringify(fixtures)]), stdout: "pipe", stderr: "pipe" })
  const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  console.log(`PHASES total=${(performance.now() - begun).toFixed(0)} ms code=${await child.exited} bytes=${out.length} ${error.trim().slice(0, 400)}`)
}
