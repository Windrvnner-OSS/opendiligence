import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"

// Startup sets the profile before loading Core. Separate processes also exercise real DB recovery.
test("Rune pins one login across restart and separates reinstalled profiles", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  const install = () => Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  async function launch(scenario: string) {
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--timeout",
        "25000",
        "./test/diligence/connection.ts",
        ...(scenario === "setup" ? ["./test/diligence/catalog.ts"] : []),
      ],
      {
        env: {
          ...process.env,
          SCENARIO: scenario,
          OPENCODE_CLIENT: "desktop",
          OPENDILIGENCE_INSTALLATION: file,
          OPENAI_API_KEY: "ambient",
          OPENCODE_DISABLE_FREE_MODELS: "0",
        },
        stderr: "pipe",
      },
    )
    const output = await new Response(child.stderr).text()
    expect(await child.exited, output).toBe(0)
  }
  await install()
  await launch("setup")
  await launch("repair")
  await install()
  await launch("free-only")
  await install()
  await launch("off")
  await install()
  await launch("opt-in")
  await install()
  await launch("north")
  const north = await Bun.file(file).json()
  delete north.connection.northAccount
  await Bun.write(file, JSON.stringify(north))
  await launch("incomplete-north")
  await install()
  await launch("anthropic")
  await install()
  await launch("chatgpt")
  // Nine cold starts with a migrated SQLite file each, also on Windows CI.
}, 90000)
