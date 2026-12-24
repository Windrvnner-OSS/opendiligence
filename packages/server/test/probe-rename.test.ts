import { test } from "bun:test"
import path from "node:path"
import { installation, runInstalled } from "../../core/test/fixture/installed"
test("probe", async () => {
  await using app = await installation()
  await runInstalled(app.file, ["./test/fixture/probe-rename.ts"], { cwd: path.join(import.meta.dir, ".."), env: { ...process.env, OPENCODE_CLIENT: undefined }, timeout: 60_000 })
}, 200_000)
