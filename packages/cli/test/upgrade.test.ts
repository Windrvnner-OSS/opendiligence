import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { Console, Effect, Exit } from "effect"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"
import { renderHelp } from "./fixture/help"
import { tmpdir } from "./fixture/tmpdir"
import { runUpgrade, type UpgradeOptions } from "./fixture/upgrade"

afterEach(() => {
  mock.restore()
  process.exitCode = 0
})

describe("upgrade command", () => {
  test("is registered in root help and documents its options", async () => {
    const root = await renderHelp(["--help"])
    const help = await renderHelp(["upgrade", "--help"])
    expect(root.exitCode).toBe(0)
    expect(root.stdout).toContain("upgrade")
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain("[<target>]")
    expect(help.stdout).toContain("--method")
    expect(help.stdout).toContain("-m")
  })

  test("detects the installation method and resolves the latest version", async () => {
    const result = await cli([])
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual(["method", { latest: "npm" }, { method: "npm", version: "0.0.0-beta-new" }])
    expect(result.stdout).toContain("Upgrade complete")
  })

  test("resolves the latest version for an explicit method without detection", async () => {
    const result = await cli(["--method", "pnpm"], { method: "brew" })
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual([{ latest: "pnpm" }, { method: "pnpm", version: "0.0.0-beta-new" }])
  })

  test("accepts an explicit version and method without detection or a version lookup", async () => {
    const result = await cli(["v0.0.0-beta-target", "--method", "pnpm"])
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual([{ method: "pnpm", version: "v0.0.0-beta-target" }])
    expect(result.stdout).toContain(`${OPENCODE_VERSION} → 0.0.0-beta-target`)
  })

  test("accepts the short method flag and an explicit major upgrade", async () => {
    const result = await cli(["2.0.0", "-m", "bun"])
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual([{ method: "bun", version: "2.0.0" }])
  })

  test("accepts vp as an explicit installation method", async () => {
    const result = await cli(["2.0.0", "--method", "vp"])
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual([{ method: "vp", version: "2.0.0" }])
  })

  test("skips the already installed version", async () => {
    const result = await cli([`v${OPENCODE_VERSION}`])
    expect(result.exitCode).toBe(0)
    expect(result.events).toEqual(["method"])
    expect(result.stdout).toContain("already installed")
  })

  test("requires an explicit method when detection fails", async () => {
    const result = await cli([], { method: "unknown" })
    expect(result.exitCode).toBe(1)
    expect(result.events).toEqual(["method"])
    expect(result.stdout).toContain("Pass --method")
  })

  test("rejects unsupported methods before attempting an upgrade", async () => {
    const result = await cli(["--method", "apt"])
    expect(result.exitCode).not.toBe(0)
    expect(result.events).toEqual([])
  })

  test("reports version lookup failures without installing", async () => {
    const result = await cli([], { latestError: true })
    expect(result.exitCode).toBe(1)
    expect(result.events).toEqual(["method", { latest: "npm" }])
    expect(result.stdout).toContain("Update check failed")
  })

  // The only case in a real process, for its exit code. Each one loads the whole CLI, which takes seconds on Windows.
  test("reports installation failures with a nonzero exit code", async () => {
    await using root = await tmpdir()
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/upgrade.ts")], {
      cwd: path.join(import.meta.dir, ".."),
      env: isolatedEnv(root.path, { OPENCODE_DISABLE_AUTOUPDATE: "1" }),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, , exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(exitCode).toBe(1)
    expect(stdout).toContain('EVENT {"method":"npm","version":"0.0.0-beta-new"}')
    expect(stdout).toContain("Upgrade failed")
    expect(stdout).toContain("Permission denied")
    expect(stdout).not.toContain("Upgrade complete")
    expect(await Bun.file(path.join(root.path, "state", "opencode", "service-local.json")).exists()).toBe(false)
  })
})

async function cli(args: string[], options: UpgradeOptions = {}) {
  const events: unknown[] = []
  const stdout: string[] = []
  process.exitCode = 0
  spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk))
    return true
  })
  const exit = await Effect.runPromiseExit(
    runUpgrade(args, options, (event) => events.push(event)).pipe(
      // A usage error prints the command's help.
      Effect.provideService(
        Console.Console,
        Object.assign(Object.create(console), { log: () => undefined, error: () => undefined }),
      ),
    ),
  )
  return { stdout: stdout.join(""), exitCode: Exit.isFailure(exit) ? 1 : process.exitCode, events }
}
