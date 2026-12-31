import { afterAll, describe, expect, test } from "bun:test"
import { Hash } from "@opencode/util/hash"
import path from "node:path"
import { install, installation, runInstalled } from "../fixture/installed"
import { tmpdir } from "../fixture/tmpdir"

const launchCore = (file: string, scenario: string, timeout?: number) =>
  runInstalled(
    file,
    [
      // Include the installed workbook tools in North's request. This scenario never opens the workbook.
      ...(["north-sessions", "north-restored"].includes(scenario)
        ? ["--define", 'OPENDILIGENCE_WORKBOOK_SHA256:"fixture"']
        : []),
      "./test/diligence/connection.ts",
      ...(scenario === "setup" ? ["./test/diligence/catalog.ts"] : []),
    ],
    {
      timeout,
      exit: scenario.endsWith("-crash") ? 78 : 0,
      env: {
        ...process.env,
        SCENARIO: scenario,
        OPENCODE_CLIENT: "desktop",
        OPENAI_API_KEY: "ambient",
        OPENCODE_DISABLE_FREE_MODELS: "0",
      },
    },
  )

// Shared by the tests below, which run in this order: each reinstall checks that nothing is left of the profiles before it.
const profiles = await tmpdir()
afterAll(() => profiles[Symbol.asyncDispose]())

// Startup sets the profile before loading Core. Separate processes also exercise real DB recovery.
describe("Rune pins one login across restart and separates reinstalled profiles", () => {
  const file = path.join(profiles.path, "installation.json")

  test("setup and repair", async () => {
    await install(file)
    await launchCore(file, "setup")
    await launchCore(file, "repair")
  }, 60000)

  test.each(["free-only", "unknown-price", "mixed-routes", "off", "opt-in", "go", "go-free-only"])(
    "%s",
    async (scenario) => {
      await install(file)
      await launchCore(file, scenario)
    },
  )

  test("north", async () => {
    await install(file)
    await launchCore(file, "north")
    const north = await Bun.file(file).json()
    // A legacy deployment lock must never silently move credentials to a new API base.
    await Bun.write(
      file,
      JSON.stringify({
        ...north,
        connection: { ...north.connection, baseURL: "https://north.example/deployment" },
      }),
    )
    await launchCore(file, "incomplete-north")
    delete north.connection.northAccount
    await Bun.write(file, JSON.stringify(north))
    await launchCore(file, "incomplete-north")
  }, 90000)

  test.each(["north-manual", "north-split", "key-manual"])("%s", async (scenario) => {
    await install(file)
    await launchCore(file, scenario)
  })

  test("anthropic-manual across restarts", async () => {
    await install(file)
    await launchCore(file, "anthropic-manual")
    await launchCore(file, "anthropic-restart")
    await launchCore(file, "anthropic-denied")
  }, 90000)

  test.each(["anthropic", "chatgpt", "chatgpt-manual"])("%s", async (scenario) => {
    await install(file)
    await launchCore(file, scenario)
  })
})

test.each(["deepseek", "custom"])(
  "Connect pins the chosen %s deployment and login",
  async (provider) => {
    await using app = await installation()
    await launchCore(app.file, provider, 60000)
    await launchCore(app.file, provider + "-restart", 60000)
  },
  150000,
)

test("Cohere lists chat models and sends only to the chosen V2 endpoint", async () => {
  await using app = await installation()
  await launchCore(app.file, "cohere")
})

test("ZenMux keeps its separate Messages and Chat routes", async () => {
  await using app = await installation()
  await launchCore(app.file, "zenmux")
})

test("OpenCode Go sends each model to its own API", async () => {
  await using app = await installation()
  await launchCore(app.file, "go-routes")
})

test("Connect keeps Copilot Messages and Responses under the chosen deployment", async () => {
  await using app = await installation()
  await launchCore(app.file, "copilot")
})

test("Google sends GenerateContent only for the chosen model and local tools", async () => {
  await using app = await installation()
  await launchCore(app.file, "google")
})

test.each(["north-renewal", "north-renewal-split"])(
  "North renews an expired browser sign-in and resends the message (%s)",
  async (scenario) => {
    await using app = await installation()
    await launchCore(app.file, scenario)
    // Prior releases stored the last token's fingerprint in the installation record.
    const marker = await Bun.file(app.file).json()
    marker.connection.identity = Hash.sha256("last")
    const legacy = JSON.stringify(marker)
    await Bun.write(app.file, legacy)
    await launchCore(app.file, scenario + "-restart")
    expect(await Bun.file(app.file).text()).toBe(legacy)
  },
  60000,
)

async function northProfile(root: string) {
  const file = path.join(root, "installation.json")
  await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  await Bun.write(path.join(root, "Atlas", "a.txt"), "First selection")
  await Bun.write(path.join(root, "Atlas", "b.txt"), "Second selection")
  await Bun.write(path.join(root, "Beacon", "c.txt"), "Third selection")
  return file
}

test("North Settings can inspect and narrow the actual Chat tools, even after an error", async () => {
  await using dir = await tmpdir()
  await launchCore(await northProfile(dir.path), "north-tools")
})

test("North continues a chat from OpenCode history across Core process restarts", async () => {
  await using dir = await tmpdir()
  const file = await northProfile(dir.path)
  await launchCore(file, "north-sessions")
  await launchCore(file, "north-restored")
  // Two sequential cold Core starts, each running a real session coordinator against the same SQLite file.
}, 60000)

test("North automatically recovers a crashed chat and keeps a stopped chat parked", async () => {
  await using dir = await tmpdir()
  const file = await northProfile(dir.path)
  await launchCore(file, "north-crash")
  await launchCore(file, "north-recovered")
  // As above, allow for two cold Core starts with the same SQLite file.
}, 60000)

test("Replacing a key discards the held reply and completes in the same chat", async () => {
  await using dir = await tmpdir()
  const file = await northProfile(dir.path)
  await launchCore(file, "anthropic-rotation")
}, 30000)

test("North keeps both stopped reviews parked when Core exits during delivery", async () => {
  await using dir = await tmpdir()
  const file = await northProfile(dir.path)
  await launchCore(file, "north-pause-crash", 60000)
  await launchCore(file, "north-parked", 60000)
}, 150000)
