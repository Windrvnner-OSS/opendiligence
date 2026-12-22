import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Hash } from "@opencode/util/hash"
import { tmpdir } from "../fixture/tmpdir"

// Applies a batch to a workbook that is JSON, in place of the installed component that edits real XLSX files.
const engine = (bun: string) => `#!${bun}
const input = Buffer.from(await Bun.stdin.arrayBuffer())
const end = input.indexOf(10)
const batch = JSON.parse(input.subarray(0, end).toString())
const sheets = JSON.parse(input.subarray(end + 1).toString())
for (const change of batch?.changes ?? [])
  sheets.find((sheet) => sheet.name === batch.sheet).cells[change.cell] = change.value
process.stdout.write(JSON.stringify(sheets))
`

// Windows runs only a real executable as the workbook component, not a script.
test.skipIf(process.platform === "win32")("saves through the real tool on a slow share", () => save())

// The installed component is beside the Office engine.
const office = process.env.OPENDILIGENCE_OFFICE_ENGINE
test.skipIf(process.platform === "win32" || !office)("saves a log with formulas through the real tool", async () =>
  save(await fs.readFile(path.join(path.dirname(office!), "opencode-workbook"))),
)

async function save(installed?: Buffer) {
  await using dir = await tmpdir()
  const bun = path.join(dir.path, "bun")
  const helper = installed ?? engine(bun)
  const component = path.join(
    dir.path,
    "engines",
    "office",
    process.platform === "darwin" ? "OpenCode Office Engine.app/Contents/MacOS" : "OpenCode Office Engine",
    "opencode-workbook",
  )
  const installation = path.join(dir.path, "installation.json")
  await fs.mkdir(path.dirname(component), { recursive: true })
  await Promise.all([
    // Core looks for the component beside the running executable.
    fs.copyFile(process.execPath, bun, fs.constants.COPYFILE_FICLONE),
    fs.writeFile(component, helper, { mode: 0o755 }),
    fs.writeFile(
      installation,
      JSON.stringify({
        id: crypto.randomUUID(),
        state: "locked",
        connection: {
          providerID: "openai",
          method: "key",
          baseURL: "https://api.openai.com/v1",
          credentialID: "crd_qa_save",
          identity: "synthetic-workbook-test",
        },
      }),
    ),
  ])
  const child = Bun.spawn(
    [
      bun,
      "test",
      "--define",
      "OPENDILIGENCE_BACKEND:true",
      "--define",
      `OPENDILIGENCE_WORKBOOK_SHA256:${JSON.stringify(Hash.sha256(helper))}`,
      "--preload",
      "./test/diligence/preload.ts",
      "--timeout",
      "25000",
      ...(installed ? ["-t", "formula"] : []),
      "./test/diligence/qa-save-sidecar.ts",
    ],
    {
      cwd: path.join(import.meta.dir, "../.."),
      env: {
        ...process.env,
        OPENCODE_FLAGS: "workbook_editing",
        OPENDILIGENCE_INSTALLATION: installation,
        FORMULAS: installed && "1",
      },
      stderr: "pipe",
    },
  )
  const output = await new Response(child.stderr).text()
  expect(await child.exited, output).toBe(0)
}
