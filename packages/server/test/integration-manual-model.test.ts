import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"

// The desktop profile is read when Core loads, so the installed server runs in its own process.
test("the desktop server tests, saves and removes a model ID typed by hand", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  const child = Bun.spawn([process.execPath, "test", "--timeout", "25000", "./test/diligence/manual-model.ts"], {
    env: { ...process.env, OPENCODE_CLIENT: "desktop", OPENDILIGENCE_INSTALLATION: file },
    stderr: "pipe",
  })
  const output = await new Response(child.stderr).text()
  expect(await child.exited, output).toBe(0)
}, 60000)
