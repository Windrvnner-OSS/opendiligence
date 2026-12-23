import { afterAll, describe, expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"

async function launchCore(file: string, scenario: string, timeout = 25000) {
  // Both halves of the installed restart scenario add project access to existing chats.
  const installedFlags =
    scenario === "north-sessions" || scenario === "north-restored"
      ? "document_readers,live_access_expansion"
      : undefined
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      "--preload",
      "./test/diligence/preload.ts",
      "--timeout",
      String(timeout),
      "./test/diligence/connection.ts",
      ...(scenario === "setup" ? ["./test/diligence/catalog.ts"] : []),
    ],
    {
      env: {
        ...process.env,
        SCENARIO: scenario,
        OPENCODE_CLIENT: "desktop",
        OPENCODE_FLAGS: installedFlags,
        OPENDILIGENCE_INSTALLATION: file,
        OPENAI_API_KEY: "ambient",
        OPENCODE_DISABLE_FREE_MODELS: "0",
      },
      stderr: "pipe",
    },
  )
  const output = await new Response(child.stderr).text()
  expect(await child.exited, output).toBe(scenario.endsWith("-crash") ? 78 : 0)
}

// Shared by the tests below, which run in this order: each reinstall checks that nothing is left of the profiles before it.
const profiles = await tmpdir()
afterAll(() => profiles[Symbol.asyncDispose]())

// Startup sets the profile before loading Core. Separate processes also exercise real DB recovery.
describe("Rune pins one login across restart and separates reinstalled profiles", () => {
  const file = path.join(profiles.path, "installation.json")
  const install = () => Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))

  test("setup and repair", async () => {
    await install()
    await launchCore(file, "setup")
    await launchCore(file, "repair")
  }, 60000)

  test.each(["free-only", "unknown-price", "off", "opt-in", "go", "go-free-only"])("%s", async (scenario) => {
    await install()
    await launchCore(file, scenario)
  })

  test("north", async () => {
    await install()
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

  test.each(["north-manual", "key-manual"])("%s", async (scenario) => {
    await install()
    await launchCore(file, scenario)
  })

  test("anthropic-manual across restarts", async () => {
    await install()
    await launchCore(file, "anthropic-manual")
    await launchCore(file, "anthropic-restart")
    await launchCore(file, "anthropic-denied")
  }, 90000)

  test.each(["anthropic", "chatgpt", "chatgpt-manual"])("%s", async (scenario) => {
    await install()
    await launchCore(file, scenario)
  })
})

test.each(["deepseek", "custom"])(
  "Connect pins the chosen %s deployment and login",
  async (provider) => {
    await using dir = await tmpdir()
    const file = path.join(dir.path, "installation.json")
    await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
    await launchCore(file, provider, 60000)
    await launchCore(file, provider + "-restart", 60000)
  },
  150000,
)

test("Cohere lists chat models and sends only to the chosen V2 endpoint", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  await launchCore(file, "cohere")
})

test("ZenMux keeps its separate Messages and Chat routes", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  await launchCore(file, "zenmux")
})

test("OpenCode Go sends each model to its own API", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  await launchCore(file, "go-routes")
})

test("Connect keeps Copilot Messages and Responses under the chosen deployment", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  await launchCore(file, "copilot")
})

test("Google sends GenerateContent only for the chosen model and local tools", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  await launchCore(file, "google")
})

test("North renews an expired browser sign-in and resends the message", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, "installation.json")
  await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  await launchCore(file, "north-renewal")
  await launchCore(file, "north-renewal-restart")
}, 60000)

async function northProfile(root: string) {
  const file = path.join(root, "installation.json")
  await Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "setup" }))
  await Bun.write(path.join(root, "Atlas", "a.txt"), "First selection")
  await Bun.write(path.join(root, "Atlas", "b.txt"), "Second selection")
  await Bun.write(path.join(root, "Beacon", "c.txt"), "Third selection")
  return file
}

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
