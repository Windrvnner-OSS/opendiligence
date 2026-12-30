import { expect, test } from "bun:test"
import path from "node:path"
import { realpath, symlink } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { Hash } from "@opencode/util/hash"
import { carryOver, configureEnvironment, lockProfile, officeEngine } from "../src/backend"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("backend keeps the OS session and gives the application its own state", () => {
  const home = path.resolve("fixture")
  const profile = path.join(home, "profile")
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_STATE_HOME: home,
  }
  configureEnvironment(env, profile)
  expect(env).toEqual({
    HOME: home,
    ...(process.platform === "darwin" && { PATH: "/opt/homebrew/bin:/usr/local/bin" }),
    OPENCODE_CLIENT: "desktop",
    OPENCODE_FLAGS: "network_drives",
    XDG_CONFIG_HOME: path.join(profile, "config"),
    XDG_DATA_HOME: path.join(profile, "data"),
    XDG_CACHE_HOME: path.join(profile, "cache"),
    XDG_STATE_HOME: profile,
  })
})

test("finds the Office engine packaged beside the service", async () => {
  await using dir = await tmpdir()
  const service = path.join(dir.path, "service")
  const engine = path.join(
    dir.path,
    "engines",
    "office",
    process.platform === "darwin" ? "OpenCode Office Engine.app/Contents/MacOS" : "OpenCode Office Engine",
    process.platform === "win32" ? "opencode-office-engine.exe" : "opencode-office-engine",
  )
  await Bun.write(service, "service")
  expect(await officeEngine(service)).toBeUndefined()
  await Bun.write(engine, "engine")
  expect(await officeEngine(service)).toBe(await realpath(engine))
})

test("a reinstall keeps the user's instructions and skills, and names the settings it leaves behind", async () => {
  await using dir = await tmpdir()
  const from = path.join(dir.path, "old")
  const own = (profile: string, name: string) => Bun.file(path.join(profile, "config", "opencode", name))
  expect(await carryOver(from, path.join(dir.path, "none"))).toEqual([])
  await own(from, "AGENTS.md").write("Answer briefly")
  await own(from, "skills/fees/SKILL.md").write("Check fees")
  // A link between the user's skills leads to the copy, not back to the old installation.
  // Windows needs special rights to make one.
  const linked = process.platform === "win32" ? "fees" : "costs"
  if (linked === "costs") await symlink("fees", path.join(from, "config/opencode/skills/costs"), "dir")
  await own(from, "opencode.json").write('{ "shell": "/bin/zsh" }')
  // Settings → Roles writes this file. The user never made it, so it isn't named.
  await own(from, "opencode.jsonc").write('{ "agents": { "title": { "model": "openai/small" } } }')
  const to = path.join(dir.path, "new")
  expect(await carryOver(from, to)).toEqual(["opencode.json"])
  expect(await own(to, "AGENTS.md").text()).toBe("Answer briefly")
  expect(await own(to, "skills/fees/SKILL.md").text()).toBe("Check fees")
  await own(to, "skills/fees/SKILL.md").write("Check new fees")
  expect(await own(to, `skills/${linked}/SKILL.md`).text()).toBe("Check new fees")
  expect(await own(to, "opencode.json").exists()).toBe(false)
  await own(from, "opencode.jsonc").write('{ "agents": { "title": { "model": "openai/small", "prompt": "Short" } } }')
  expect(await carryOver(from, to)).toEqual(["opencode.json", "opencode.jsonc"])
  await own(from, "opencode.jsonc").delete()
  // A file where the new folder should be makes the copy fail.
  const blocked = path.join(dir.path, "blocked")
  await Bun.write(blocked, "")
  expect(await carryOver(from, blocked)).toEqual([
    "AGENTS.md (copying it failed)",
    "skills (copying it failed)",
    "opencode.json",
  ])
})

test("only one new service takes over at once from one that was killed, and none from one that runs", async () => {
  await using dir = await tmpdir()
  const backend = pathToFileURL(path.join(import.meta.dir, "../src/backend.ts")).href
  await using owner = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { lockProfile } = await import(${JSON.stringify(backend)})
       await lockProfile(${JSON.stringify(dir.path)})
       console.log("locked")
       setInterval(() => {}, 1000)`,
    ],
    { env: isolatedEnv(dir.path), stdout: "pipe" },
  )
  for await (const _ of owner.stdout) break
  await expect(lockProfile(dir.path)).rejects.toThrow("Timed out waiting for lock: backend")
  owner.kill("SIGKILL")
  await owner.exited
  const results = await Promise.allSettled([lockProfile(dir.path), lockProfile(dir.path)])
  const leases = results.filter((result) => result.status === "fulfilled")
  expect(leases).toHaveLength(1)
  await leases[0].value.release()
}, 20_000)

test("the packaged backend reports its pin even when loaded through a bundle entry chunk", async () => {
  await using dir = await tmpdir()
  const pin = Hash.sha256("engine")
  const child = Bun.spawn(
    [
      process.execPath,
      "--define",
      "OPENDILIGENCE_BACKEND:true",
      "--define",
      `OPENDILIGENCE_OFFICE_SHA256:${JSON.stringify(pin)}`,
      "-e",
      'process.argv = [process.execPath, "opencode", "--office-sha256"]; await import("./src/backend.ts")',
    ],
    {
      cwd: path.resolve(import.meta.dir, ".."),
      env: isolatedEnv(dir.path),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  expect(await child.exited).toBe(0)
  expect((await new Response(child.stdout).text()).trim()).toBe(pin)
  expect(await Bun.file(path.join(dir.path, ".opendiligence", "installation.json")).exists()).toBe(false)
})

test.each([
  "",
  "web",
  "run",
  "serve",
  "serve --stdio",
  "serve --service --port 4096",
  "service start",
  "acp",
  "mcp",
  "auth login",
  "pair",
])("backend refuses unsupported entry %j before installation", async (args) => {
  await using dir = await tmpdir()
  const child = Bun.spawn(
    [process.execPath, path.join(import.meta.dir, "../src/backend.ts"), ...args.split(" ").filter(Boolean)],
    {
      cwd: dir.path,
      env: isolatedEnv(dir.path),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  expect(await child.exited).toBe(1)
  expect(await new Response(child.stdout).text()).toBe("")
  expect(await new Response(child.stderr).text()).toContain("Only the OpenDiligence local service is available.")
  expect(await Bun.file(path.join(dir.path, ".opendiligence", "installation.json")).exists()).toBe(false)
})

test("a missing OS receipt keeps the installation closed and reports credential recovery", async () => {
  await using dir = await tmpdir()
  const file = path.join(dir.path, ".opendiligence", "installation.json")
  const marker = JSON.stringify({ id: crypto.randomUUID(), state: "setup" })
  await Bun.write(file, marker)
  const preload = path.join(dir.path, "store.ts")
  await Bun.write(preload, 'Object.defineProperty(Bun, "secrets", { value: { get: async () => null } })')
  const child = Bun.spawn(
    [process.execPath, "--preload", preload, path.join(import.meta.dir, "../src/backend.ts"), "--installation"],
    { env: isolatedEnv(dir.path, { USERPROFILE: dir.path }), stdout: "pipe", stderr: "pipe" },
  )
  const error = await new Response(child.stderr).text()
  expect(await child.exited, error).toBe(3)
  expect(error).toContain("credential store")
  expect(await new Response(child.stdout).text()).toBe("")
  expect(await Bun.file(file).text()).toBe(marker)
})
