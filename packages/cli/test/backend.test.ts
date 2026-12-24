import { expect, test } from "bun:test"
import path from "node:path"
import { realpath } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { Hash } from "@opencode/util/hash"
import { configureEnvironment, lockProfile, officeEngine } from "../src/backend"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("backend keeps the OS session and isolates application state from inherited settings", () => {
  const home = path.resolve("fixture")
  const profile = path.join(home, "profile")
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    OPENCODE_CLIENT: "cli",
    OPENCODE_SERVER_URL: "http://127.0.0.1:4096",
    OPENCODE_DB: "foreign",
    OPENCODE_CONFIG_CONTENT: "{}",
    OPENCODE_FLAGS: "all",
    OPENDILIGENCE_OFFICE_ENGINE: "foreign",
    OPENDILIGENCE_OFFICE_SHA256: "foreign",
    OPENDILIGENCE_WORKBOOK_SHA256: "foreign",
    OPENDILIGENCE_INSTALLATION: "foreign",
    OPENAI_API_KEY: "unused",
    OTEL_EXPORTER_OTLP_ENDPOINT: "unused",
    HTTPS_PROXY: "unused",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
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

test("only the matching bundled Office engine is trusted before a preview", async () => {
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
  await Bun.write(engine, "engine")
  expect(await officeEngine(service, "")).toBeUndefined()
  expect(await officeEngine(service, Hash.sha256("engine"))).toBe(await realpath(engine))
  await Bun.write(engine, "other")
  expect(await officeEngine(service, Hash.sha256("engine"))).toBeUndefined()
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
