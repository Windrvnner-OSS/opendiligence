// Runs the scan test's PowerShell script before and after the change on the same input; the output must be identical.
import fs from "node:fs"
import path from "node:path"
const folder = path.resolve("packages/core/test/shell-scan")
const load = async (name: string, text: string) => {
  const copy = path.join(folder, `${name}-copy.ts`)
  fs.writeFileSync(copy, `${text.replace('import { expect, test } from "bun:test"', "const stub: any = () => stub; stub.each = stub.skipIf = stub; const expect = stub, test = stub")}\nexport { fixtures, oracle }\n`)
  return import(copy).finally(() => fs.rmSync(copy))
}
const before = await load("before", fs.readFileSync(".github/probe/old-scan.ts.txt", "utf8"))
const after = await load("after", fs.readFileSync(path.join(folder, "powershell-runtime.test.ts"), "utf8"))
const pwsh = process.env.SHELL_SCAN_PWSH ?? Bun.which("pwsh") ?? "powershell.exe"
const input = JSON.stringify(after.fixtures)
if (JSON.stringify(before.fixtures) !== input) throw new Error("different fixtures")
const outputs: Record<string, string> = {}
for (let i = 0; i < 3; i++)
  for (const [name, oracle] of [["before", before.oracle], ["after", after.oracle]] as const) {
    const begun = performance.now()
    const child = Bun.spawn([pwsh, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", oracle], { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" })
    const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    outputs[name] = out
    console.log(`PHASES ${name} ${(performance.now() - begun).toFixed(0)} ms code=${await child.exited} bytes=${out.length} error=${error.trim().slice(0, 300)}`)
  }
// Hashtable key order is not fixed between processes, so compare the parsed values.
console.log(`PHASES same output: ${Bun.deepEquals(JSON.parse(outputs.before!), JSON.parse(outputs.after!), true)}`)
