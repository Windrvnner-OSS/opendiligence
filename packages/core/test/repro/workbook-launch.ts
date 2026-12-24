import { test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Hash } from "@opencode/util/hash"
import { installation, runInstalled } from "../fixture/installed"

const office = process.env.OPENDILIGENCE_OFFICE_ENGINE!
const engine = (_: string) => ""
const reader = engine
test(
  "zz",
  async () =>
    run(process.env.ZZ_FILE ?? "workbook.ts", await fs.readFile(path.join(path.dirname(office), "opencode-workbook"))),
  300_000,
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
      "-t",
      "zz",
      `./test/repro/${file}`,
    ],
    {
      bun,
      timeout: 200_000,
      env: {
        ...process.env,
        INSTALLED: installed && "1",
        OPENDILIGENCE_OFFICE_ENGINE: installed ? office : path.join(dir.path, "reader"),
      },
    },
  )
}
