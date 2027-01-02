import { test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Hash } from "@opencode/util/hash"
import { installation, runInstalled } from "../fixture/installed"

// Applies a batch to a workbook that is JSON, in place of the installed component that edits real XLSX files.
const engine = (bun: string) => `#!${bun}
const input = Buffer.from(await Bun.stdin.arrayBuffer())
const end = input.indexOf(10)
const batch = JSON.parse(input.subarray(0, end).toString())
const sheets = JSON.parse(input.subarray(end + 1).toString())
if (batch?.changes.some(change => change.value === "Crash the workbook helper")) process.kill(process.pid, "SIGKILL")
for (const change of batch?.changes ?? [])
  sheets.find((sheet) => sheet.name === batch.sheet).cells[change.cell] = change.value
process.stdout.write(JSON.stringify(sheets))
`

// Reads those workbooks as text, in place of the Office engine.
const reader = (bun: string) => `#!${bun}
const rows = (await Bun.stdin.json()).flatMap((sheet) =>
  Object.entries(sheet.cells).map(([cell, value]) => [sheet.name + "!" + cell, String(value)]),
)
for (const [label, value] of rows) process.stdout.write(JSON.stringify(["row", label, value]) + "\\n")
process.stdout.write(JSON.stringify(["end", [], false]) + "\\n")
`

// Windows runs only a real executable as the workbook component, not a script.
// One process runs 16 tests, each on a full Core. That is 9 to 11 s of CPU time, and past 30 s on a slow CI runner. A
// test that hangs still fails after the process's own 25 s.
test.skipIf(process.platform === "win32")(
  "saves through the real tool on a slow share",
  () => run("qa-save-sidecar.ts"),
  60_000,
)

// Each test runs a scripted lead and its reviewers on a full Core.
test.skipIf(process.platform === "win32")(
  "a reviewer's report keeps the banker's request open, and nothing else does",
  () => run("qa-subagent-sidecar.ts"),
  60_000,
)

// The installed component is beside the Office engine.
const office = process.env.OPENDILIGENCE_OFFICE_ENGINE
test.skipIf(process.platform === "win32" || !office)("saves real logs through the real tool", async () =>
  run("qa-save-sidecar.ts", await fs.readFile(path.join(path.dirname(office!), "opencode-workbook"))),
)

async function run(file: string, installed?: Buffer) {
  await using dir = await installation({ credentialID: "crd_qa_save" })
  const bun = path.join(dir.path, "bun")
  const helper = installed ?? engine(bun)
  const component = path.join(
    dir.path,
    "engines",
    "office",
    process.platform === "darwin" ? "OpenCode Office Engine.app/Contents/MacOS" : "OpenCode Office Engine",
    "opencode-workbook",
  )
  await fs.mkdir(path.dirname(component), { recursive: true })
  await Promise.all([
    // Core looks for the component beside the running executable.
    fs.copyFile(process.execPath, bun, fs.constants.COPYFILE_FICLONE),
    fs.writeFile(component, helper, { mode: 0o755 }),
    fs.writeFile(path.join(dir.path, "reader"), reader(bun), { mode: 0o755 }),
  ])
  await runInstalled(
    dir.file,
    [
      "--define",
      `OPENDILIGENCE_WORKBOOK_SHA256:${JSON.stringify(Hash.sha256(helper))}`,
      ...(installed ? ["-t", "real log"] : []),
      `./test/diligence/${file}`,
    ],
    {
      bun,
      env: {
        ...process.env,
        INSTALLED: installed && "1",
        OPENDILIGENCE_OFFICE_ENGINE: installed ? office : path.join(dir.path, "reader"),
      },
    },
  )
}
