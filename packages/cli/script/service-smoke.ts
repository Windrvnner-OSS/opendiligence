#!/usr/bin/env bun

import { NodeFileSystem } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { MCP_CLIENT_PATH } from "@opencode/protocol/groups/mcp"
import { ServerInfo } from "@opencode/protocol/groups/server"
import { Effect, Schema } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const nodeBuild = process.argv.includes("--node")
const target = `cli${nodeBuild ? "-node" : ""}-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`
const directory = path.join(import.meta.dir, "..", "dist", ...(nodeBuild ? ["node"] : []), target, "bin")
const backendFlag = process.argv.indexOf("--backend")
const backend = backendFlag === -1 ? undefined : process.argv[backendFlag + 1]
if (backendFlag !== -1 && (!backend || !path.isAbsolute(backend) || nodeBuild))
  throw new Error("--backend requires an absolute path and cannot be combined with --node")
const binary =
  backend ??
  path.join(directory, `${nodeBuild ? "opencode2-node" : "opencode"}${process.platform === "win32" ? ".exe" : ""}`)
if (!(await Bun.file(binary).exists())) throw new Error(`Missing compiled CLI at ${binary}`)
// The compiled backend writes app.opendiligence.desktop receipts to the OS credential store. On a personal
// computer an interrupted run can leave one behind and block the real installation, so only CI runners and
// stores the caller declares disposable (such as CI's dbus-run-session keyring on Linux) are used.
if (
  !nodeBuild &&
  process.env.CI !== "true" &&
  process.env.CI !== "1" &&
  process.env.OD_DISPOSABLE_CREDENTIAL_STORE !== "1"
)
  throw new Error(
    "Run the backend smoke in CI, or set OD_DISPOSABLE_CREDENTIAL_STORE=1 in a disposable credential store",
  )

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "opencode-service-smoke-")))
// Only the hosted Mac verifier has a disposable native user and a test Keychain.
// Never use the native home as the temporary directory removed in cleanup.
const hostedMac = backend && process.platform === "darwin" && process.env.OD_TEST_RUNNER === "github-hosted"
const home = hostedMac ? await fs.realpath(os.homedir()) : root
const env: Record<string, string | undefined> = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  // The installed service takes its own data folder from the installation.
  ...(!backend && { OPENCODE_DB: path.join(root, "opencode.db"), OPENCODE_TEST_HOME: root }),
  XDG_CACHE_HOME: path.join(root, "cache"),
  XDG_CONFIG_HOME: path.join(root, "config"),
  XDG_DATA_HOME: path.join(root, "data"),
  XDG_STATE_HOME: path.join(root, "state"),
}
// Smoke tests must verify the binary's embedded web archive, never a staged OPENCODE_WEB_DIR on disk.
delete env.OPENCODE_WEB_DIR
const InstallReceipt = Schema.Struct({ id: Schema.String, profile: Schema.String })
const decodeReceipt = Schema.decodeUnknownPromise(InstallReceipt)
const key = { service: "app.opendiligence.desktop", name: "installation" }
let installation: { id: string; profile: string } | undefined
let ownsCredentialStoreEntries = false
const processes: Array<ReturnType<typeof Bun.spawn>> = []
const errors: Array<Promise<string>> = []
// Blanked in the error this prints: every service password, also as sent in a header or a URL.
const hidden = new Set<string>()
let failure: unknown
let stage = "installation-preflight"
try {
  if (nodeBuild) {
    await fs.mkdir(path.join(root, ".opencode", "plugins"), { recursive: true })
  } else {
    if ((await runBackend(["--installation"])).stdout !== "new")
      throw new Error("Backend smoke requires a fresh credential store and home directory")
    await runBackend(["serve", "--service"], 4)
    await runBackend(["run", "smoke"], 1)
    stage = "create-installation"
    ownsCredentialStoreEntries = true
    installation = await decodeReceipt(JSON.parse((await runBackend(["--install"])).stdout))
    if (installation.profile !== path.join(home, ".opendiligence", installation.id))
      throw new Error("Compiled backend created an installation outside the smoke directory")
  }
  stage = "start-service"
  spawnService()
  // The packaged backend holds an exclusive lease for the lifetime of its service.
  // Start its contender once the first process has published the registration.
  if (nodeBuild) spawnService()
  const registration = await waitForRegistration()
  const info = await Schema.decodeUnknownPromise(Service.Info)(await Bun.file(registration).json())
  if (info.id === undefined || info.password === undefined) throw new Error("Registration is missing service identity")
  const credential = btoa(`opencode:${info.password}`)
  const headers = { authorization: "Basic " + credential }
  const token = encodeURIComponent(credential)
  stage = "service-readiness"
  const serverInfo = await waitForReady(info.url, headers)
  if (serverInfo.pid !== info.pid) throw new Error("Server info does not match registration")
  stage = "service-policy"
  await expectStatus(info.url, "/api/info", 401)
  if (installation) {
    await expectStatus(info.url, `/api/info?auth_token=${token}`, 200)
    await expectStatus(info.url, "/api/info", 403, { headers: { ...headers, origin: info.url } })
    await expectStatus(info.url, "/api/session", 403, { headers })
    for (const route of ["/", "/openapi.json", MCP_CLIENT_PATH, "/api/plugin"]) {
      await expectStatus(info.url, route, 403, { headers })
    }
    await expectStatus(info.url, "/api/service/stop", 403, { method: "POST", headers })
    stage = "service-lease"
    const contender = spawnService()
    if (!(await exitsWithin(contender, 10_000)) || contender.exitCode !== 1)
      throw new Error("Compiled backend contender did not exit after losing the service lease")
    await runBackend(["--reinstall", installation.id], 1)
    if ((await decodeReceipt(JSON.parse((await runBackend(["--installation"])).stdout))).id !== installation.id)
      throw new Error("Busy reinstall changed installation identity")
    if ((await waitForReady(info.url, headers)).pid !== info.pid)
      throw new Error("Compiled backend contender replaced the registered service")
  } else {
    await verifyClientMcpSocket(info.url, token)
    const tokenInfo = await fetch(new URL(`/api/info?auth_token=${token}`, info.url), {
      signal: AbortSignal.timeout(5_000),
    })
    if (tokenInfo.status !== 200) throw new Error("Compiled service rejected query authentication")
    const tokenOpenApi = await fetch(new URL(`/openapi.json?auth_token=${token}`, info.url), {
      signal: AbortSignal.timeout(5_000),
    })
    if (tokenOpenApi.status !== 200) throw new Error("Compiled application rejected query authentication")
    await verifyWebUi(info.url)
    if ((await pluginIDs(info.url, headers)).includes("smoke")) throw new Error("Smoke plugin existed before creation")
    const plugin = path.join(root, ".opencode", "plugins", "smoke.ts")
    await fs.writeFile(plugin, pluginSource())
    await waitForPlugin(info.url, headers, plugin)

    const unauthorizedOpenApi = await fetch(new URL("/openapi.json", info.url), {
      signal: AbortSignal.timeout(5_000),
    })
    if (unauthorizedOpenApi.status !== 401)
      throw new Error("Compiled service exposed application routes without authentication")
    const stopRoute = await fetch(new URL("/api/service/stop", info.url), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ instanceID: info.id }),
      signal: AbortSignal.timeout(5_000),
    })
    if (stopRoute.status !== 404) throw new Error("Compiled service exposed the removed HTTP stop route")
  }

  const winner = processes.find((process) => process.pid === info.pid)
  const loser = processes.find((process) => process.pid !== info.pid)
  if (!winner || !loser) throw new Error("Compiled contenders did not elect one registered owner")
  if (!(await exitsWithin(loser, 10_000))) throw new Error("Losing compiled contender did not exit")

  stage = "stop-service"
  await Effect.runPromise(Service.stop({ file: registration }).pipe(Effect.provide(NodeFileSystem.layer)))
  if (!(await exitsWithin(winner, 10_000))) throw new Error("Compiled service did not stop")
  for (let attempt = 0; attempt < 200 && (await Bun.file(registration).exists()); attempt++) await Bun.sleep(25)
  if (await Bun.file(registration).exists()) throw new Error("Compiled service registration was not removed")
  if (installation) {
    // On Windows a service stop terminates the process outright. The caller
    // removes the registration, but the service cannot release its lease.
    if (process.platform === "win32") await waitForLeaseExpiry(installation.profile)
    stage = "crash-service"
    const crashed = spawnService()
    await waitForRegistration(crashed.pid)
    crashed.kill("SIGKILL")
    if (!(await exitsWithin(crashed, 10_000))) throw new Error("Compiled backend did not exit after crash")

    stage = "recover-stale-lease"
    await ageLease(installation.profile)
    const recovered = spawnService()
    await waitForRegistration(recovered.pid)
    stage = "stop-recovered-service"
    await Effect.runPromise(Service.stop({ file: registration }).pipe(Effect.provide(NodeFileSystem.layer)))
    if (!(await exitsWithin(recovered, 10_000))) throw new Error("Recovered backend did not stop")
    if (process.platform === "win32") await waitForLeaseExpiry(installation.profile)

    stage = "replace-installation"
    await runBackend(["--reinstall", installation.id])
    const replacement = await decodeReceipt(JSON.parse((await runBackend(["--installation"])).stdout))
    if (replacement.id === installation.id || replacement.profile !== path.join(home, ".opendiligence", replacement.id))
      throw new Error("Idle reinstall did not create a fresh installation profile")

    if (process.platform === "linux") {
      stage = "other-home"
      const alternate = await fs.mkdtemp(path.join(root, "other-home-"))
      const other = { ...env, HOME: alternate, USERPROFILE: alternate }
      await runBackend(["--installation"], 4, other)
      await runBackend(["--reset"], 4, other)
      if ((await decodeReceipt(JSON.parse((await runBackend(["--installation"])).stdout))).id !== replacement.id)
        throw new Error("Changing homes lost the original installation")
    }

    if (process.platform === "linux") {
      // What a locked store looks like there: it says that nothing is saved.
      stage = "empty-credential-store"
      const entry = { service: "app.opendiligence.desktop", name: "installation" }
      const value = await Bun.secrets.get(entry)
      if (!value) throw new Error("The installation has no entry in the credential store")
      await Bun.secrets.delete(entry)
      await runBackend(["--installation"], 3)
      await runBackend(["serve", "--service"], 3)
      await Bun.secrets.set({ ...entry, value })
      await runBackend(["--installation"])
    }

    stage = "damaged-installation"
    const marker = path.join(home, ".opendiligence", "installation.json")
    await fs.rename(marker, marker + ".saved")
    await runBackend(["--installation"], 4)
    await runBackend(["serve", "--service"], 4)
    // A damaged installation keeps its data directory, so it can never be reset away.
    await runBackend(["--reset"], 4)

    stage = "orphaned-installation"
    const directory = path.join(home, ".opendiligence")
    await fs.rename(directory, path.join(root, "orphaned"))
    if (process.platform === "linux") {
      await fs.symlink(path.join(root, "missing"), directory, "dir")
      await runBackend(["--installation"], 4)
      await runBackend(["--reset"], 4)
      await fs.unlink(directory)
    }
    if ((await runBackend(["--installation"])).stdout !== "orphaned")
      throw new Error("Backend did not report a receipt without its data directory")
    await runBackend(["serve", "--service"], 4)
    if ((await runBackend(["--reset"])).stdout !== "new") throw new Error("Backend did not reset an orphaned receipt")
    if ((await runBackend(["--installation"])).stdout !== "new")
      throw new Error("Reset did not leave a fresh installation state")
    await runBackend(["--reset"], 4)
  }
} catch (cause) {
  failure = cause
} finally {
  processes.forEach((process) => process.kill())
  await Promise.all(processes.map((process) => process.exited))
  // On hosted macOS the verifier deletes the entire disposable Keychain.
  if (ownsCredentialStoreEntries && !hostedMac) {
    await Bun.secrets.delete(key).catch((cause: unknown) => {
      if (failure) return
      stage = "credential-cleanup"
      failure = cause
    })
  }
  if (failure)
    errors.push(
      fs
        .readFile(path.join(installation?.profile ?? root, "data", "opencode", "log", "opencode.log"), "utf8")
        .catch(() => ""),
    )
}

const output = await Promise.all(errors)
// Windows can retain directory handles briefly after the service processes exit.
await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch((cause: unknown) => {
  if (process.platform !== "win32") console.error("Failed to remove service smoke-test directory", cause)
  if (!failure) {
    stage = "profile-cleanup"
    failure = cause
  }
})
if (failure) {
  const text = [...output, `Service smoke failed at ${stage}: ${Bun.inspect(failure)}`].filter(Boolean).join("\n")
  console.error([...hidden].reduce((text, value) => text.replaceAll(value, "***"), text))
  process.exitCode = 1
}

async function waitForLeaseExpiry(profile: string) {
  const leases = (await fs.readdir(profile)).filter((name) => name.endsWith(".lock"))
  if (leases.length === 0) return
  if (leases.length !== 1) throw new Error("Stopped backend left multiple leases")
  const heartbeat = await fs.stat(path.join(profile, leases[0], "heartbeat"))
  // The backend's Flock considers a heartbeat stale after 60 seconds.
  // Bound the wait separately so unexpected timestamps remain a failure.
  const wait = Math.max(0, heartbeat.mtimeMs + 60_100 - Date.now())
  if (wait > 65_000) throw new Error("Stopped backend lease heartbeat is in the future")
  await Bun.sleep(wait)
}

async function ageLease(profile: string) {
  const leases = (await fs.readdir(profile)).filter((name) => name.endsWith(".lock"))
  if (leases.length !== 1) throw new Error("Stopped backend did not leave exactly one lease")
  const stale = new Date(Date.now() - 120_000)
  await fs.utimes(path.join(profile, leases[0], "heartbeat"), stale, stale)
}

async function runBackend(args: string[], expectedStatus = 0, environment = env) {
  const process = Bun.spawn([binary, ...args], { env: environment, stdout: "pipe", stderr: "pipe", timeout: 15_000 })
  const [stdout, stderr, status] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  if (status !== expectedStatus) throw new Error(`Backend ${args.join(" ")} exited ${status}: ${stderr.trim()}`)
  return { stdout: stdout.trim(), stderr }
}

async function expectStatus(url: string, route: string, status: number, options?: RequestInit) {
  const response = await fetch(new URL(route, url), { ...options, signal: AbortSignal.timeout(5_000) })
  await response.body?.cancel()
  if (response.status !== status)
    throw new Error(`Compiled service returned ${response.status} for ${route.split("?")[0]}, expected ${status}`)
}

function spawnService() {
  const process = Bun.spawn([binary, "serve", "--service"], { env, stdout: "ignore", stderr: "pipe" })
  processes.push(process)
  errors.push(new Response(process.stderr).text())
  return process
}

function hide(password: string) {
  const credential = btoa(`opencode:${password}`)
  for (const value of [password, credential, encodeURIComponent(password), encodeURIComponent(credential)])
    hidden.add(value)
}

async function waitForRegistration(pid?: number) {
  const directory = path.join(installation?.profile ?? path.join(root, "state"), "opencode")
  for (let attempt = 0; attempt < 400; attempt++) {
    const files = await fs.readdir(directory).catch(() => [])
    const file = files.find(
      (file) => file === "service.json" || (file.startsWith("service-") && file.endsWith(".json")),
    )
    if (file) {
      const registration = path.join(directory, file)
      const info = await Bun.file(registration)
        .json()
        .catch(() => undefined)
      if (info?.password) hide(info.password)
      if (pid === undefined || info?.pid === pid) return registration
    }
    await Bun.sleep(25)
  }
  throw new Error("Compiled service did not publish registration")
}

// Reads the Rune Web UI from the binary's embedded archive: the HTML shell, entry module script (boot.js),
// wasm-bindgen JS glue (app.js), and Wasm binary (app_bg.wasm), checking ETag revalidation and MIME types.
async function verifyWebUi(url: string) {
  const shell = await fetch(url, { signal: AbortSignal.timeout(5_000) })
  const html = await shell.text()
  if (shell.status !== 200 || !html.includes("<html")) throw new Error("Compiled service did not serve the web UI")
  if (shell.headers.get("cache-control") !== "no-cache" || !shell.headers.get("etag"))
    throw new Error("Compiled web UI shell is missing no-cache/ETag headers")
  const script = html.match(/<script\b[^>]*\bsrc="([^"?#]+\.js(?:\?[^"#]*)?)"/i)?.[1]
  if (!script) throw new Error("Compiled web UI names no entry script")
  const entryUrl = new URL(script, url)
  const entry = await fetch(entryUrl, { signal: AbortSignal.timeout(5_000) })
  const entryEtag = entry.headers.get("etag")
  if (
    entry.status !== 200 ||
    !(entry.headers.get("content-type") ?? "").includes("javascript") ||
    entry.headers.get("cache-control") !== "no-cache" ||
    !entryEtag ||
    (await entry.text()).length === 0
  )
    throw new Error(`Compiled service did not serve ${script}`)
  const revalidated = await fetch(entryUrl, {
    headers: { "if-none-match": entryEtag },
    signal: AbortSignal.timeout(5_000),
  })
  if (revalidated.status !== 304) throw new Error(`Compiled service did not revalidate ${script} with 304`)

  const appJs = await fetch(new URL("app.js", url), { signal: AbortSignal.timeout(5_000) })
  if (
    appJs.status !== 200 ||
    !(appJs.headers.get("content-type") ?? "").includes("javascript") ||
    (await appJs.text()).length === 0
  )
    throw new Error("Compiled service did not serve app.js")

  const wasm = await fetch(new URL("app_bg.wasm", url), { signal: AbortSignal.timeout(5_000) })
  const wasmBytes = new Uint8Array(await wasm.arrayBuffer())
  if (
    wasm.status !== 200 ||
    !(wasm.headers.get("content-type") ?? "").includes("application/wasm") ||
    wasmBytes.length < 4 ||
    wasmBytes[0] !== 0x00 ||
    wasmBytes[1] !== 0x61 ||
    wasmBytes[2] !== 0x73 ||
    wasmBytes[3] !== 0x6d
  )
    throw new Error("Compiled service did not serve a valid app_bg.wasm")
}

// Bun once bundled the WebSocket server away, so every upgrade failed only in the compiled binary.
async function verifyClientMcpSocket(url: string, token: string) {
  const endpoint = new URL(`${MCP_CLIENT_PATH}?name=smoke&auth_token=${token}`, url)
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:"
  const socket = new WebSocket(endpoint)
  const message = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Compiled service sent no client MCP initialize")), 5_000)
    socket.onmessage = (event) => {
      clearTimeout(timeout)
      resolve(String(event.data))
    }
    socket.onerror = () => {
      clearTimeout(timeout)
      reject(new Error("Compiled service rejected the client MCP socket"))
    }
  }).finally(() => socket.close())
  if (!message.includes('"initialize"')) throw new Error("Compiled service did not initialize the client MCP socket")
}

async function waitForReady(url: string, headers: HeadersInit) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const response = await fetch(new URL("/api/info", url), {
      headers,
      signal: AbortSignal.timeout(1_000),
    }).catch(() => undefined)
    if (response?.ok) return Schema.decodeUnknownPromise(ServerInfo)(await response.json())
    await Bun.sleep(25)
  }
  throw new Error("Compiled service did not become ready")
}

function exitsWithin(process: Bun.Subprocess, milliseconds: number) {
  return new Promise<boolean>((resolve) => {
    const timeout = setTimeout(() => resolve(false), milliseconds)
    process.exited.then(() => {
      clearTimeout(timeout)
      resolve(true)
    })
  })
}

function pluginSource() {
  return 'export default { id: "smoke", setup: async () => {} }\n'
}

async function pluginIDs(url: string, headers: HeadersInit) {
  const endpoint = new URL("/api/plugin", url)
  endpoint.searchParams.set("location[directory]", root)
  const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(5_000) })
  const body: unknown = await response.json()
  if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
    throw new Error("Compiled service returned an invalid plugin list")
  }
  return body.data.flatMap((plugin) =>
    typeof plugin === "object" && plugin !== null && "id" in plugin && typeof plugin.id === "string" ? [plugin.id] : [],
  )
}

async function waitForPlugin(url: string, headers: HeadersInit, plugin: string) {
  const deadline = Date.now() + 10_000
  let attempt = 0
  while (Date.now() < deadline) {
    if ((await pluginIDs(url, headers)).includes("smoke")) return
    await Bun.sleep(25)
    // Native watchers may coalesce a single creation edge. Keep changing valid source so
    // the smoke proves that a later native event is delivered.
    if (++attempt % 10 === 0) await fs.writeFile(plugin, `${pluginSource()}// watcher retry ${attempt}\n`)
  }
  throw new Error("Compiled service did not discover the created plugin")
}
