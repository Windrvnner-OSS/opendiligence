// The native package has one entry, distinct from the upstream OpenCode CLI.
// Do not import the application graph before verifying the installation.
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { cp, realpath, utimes } from "node:fs/promises"
import { homedir, hostname } from "node:os"
import path from "node:path"
import { Hash } from "@opencode/util/hash"
import { Flock } from "@opencode/util/flock"
import { Installation, ModelChoices } from "@opencode/server/installation"
import { SystemProxy } from "./system-proxy"
import { OPENCODE_VERSION } from "./version"

declare const OPENDILIGENCE_BACKEND: boolean
declare const OPENDILIGENCE_OFFICE_SHA256: string
declare const OPENDILIGENCE_CALC_SHA256: string
declare const OPENDILIGENCE_WORKBOOK_SHA256: string
const officePin = typeof OPENDILIGENCE_OFFICE_SHA256 === "string" ? OPENDILIGENCE_OFFICE_SHA256 : ""

const root = path.join(realpathSync(homedir()), ".opendiligence")
const file = path.join(root, "installation.json")
const key = { service: "app.opendiligence.desktop", name: "installation" }
// The desktop tells a missing or inaccessible credential apart from damaged installation data by
// this exit status (packages/desktop/apps/desktop/src/workspace/servers/sidecar/cli.rs).
const CREDENTIAL_STORE_EXIT = 3
class CredentialStoreError extends Error {}
const secret = <T>(operation: Promise<T>) =>
  operation.catch((cause: unknown) => {
    throw new CredentialStoreError("Credential store unavailable", { cause })
  })
const store = {
  async read() {
    const value = await secret(Bun.secrets.get(key))
    if (value === null) {
      // An existing marker requires its OS receipt, even if the store returns no error.
      if (existsSync(file)) throw new CredentialStoreError("Installation receipt unavailable")
      return
    }
    if (!value.startsWith(root + "\n")) throw new Error(Installation.restore)
    return value.slice(root.length + 1)
  },
  async save(digest: string) {
    await secret(Bun.secrets.set({ ...key, value: root + "\n" + digest }))
    if ((await this.read()) !== digest) throw new Error(Installation.restore)
  },
}

export function configureEnvironment(env: NodeJS.ProcessEnv, profile: string) {
  // The desktop starts the service with a fixed list of settings (shell_env.rs), so none come from the shell. Derive
  // every OpenCode storage root from the verified profile.
  // A Mac app opened from the Dock doesn't get the folders Homebrew installs to, where the Azure CLI is.
  if (process.platform === "darwin")
    env.PATH = [env.PATH, "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean).join(":")
  Object.assign(env, {
    XDG_DATA_HOME: path.join(profile, "data"),
    XDG_CACHE_HOME: path.join(profile, "cache"),
    XDG_STATE_HOME: profile,
    XDG_CONFIG_HOME: path.join(profile, "config"),
    OPENCODE_CLIENT: "desktop",
    OPENCODE_FLAGS: "network_drives",
  })
}

// One service at a time may use a profile. One that crashed, or that the Windows installer ended, leaves its lock behind,
// and Flock takes that for a running owner for another minute. The desktop gives up on the first refusal, so date the lock
// of an owner that is gone back: Flock then replaces it at once. New services do this in turn, so that none dates back the
// lock another has just taken over.
export function lockProfile(profile: string) {
  return Flock.withLock(
    "backend-start",
    async () => {
      const lock = path.join(profile, Hash.fast("backend") + ".lock")
      const owner = await Bun.file(path.join(lock, "meta.json"))
        .json()
        .catch(() => undefined)
      if (owner?.hostname === hostname() && Number.isInteger(owner.pid) && gone(owner.pid))
        await utimes(path.join(lock, "heartbeat"), 0, 0).catch(() => undefined)
      return Flock.acquire("backend", { dir: profile, timeoutMs: 1000 })
    },
    { dir: profile, staleMs: 3000, timeoutMs: 5000 },
  )
}

// Windows reuses process IDs, so one in use may not be the owner's. Then the lock runs out as before.
function gone(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (cause) {
    return cause instanceof Error && "code" in cause && cause.code === "ESRCH"
  }
}

// Packaged beside the service. A development build has none.
export async function officeEngine(executable: string) {
  const file = path.join(
    path.dirname(await realpath(executable)),
    "engines",
    "office",
    process.platform === "darwin" ? "OpenCode Office Engine.app/Contents/MacOS" : "OpenCode Office Engine",
    process.platform === "win32" ? "opencode-office-engine.exe" : "opencode-office-engine",
  )
  if (await Bun.file(file).exists()) return file
}

/** Copies the user's own instructions and skills to a new installation, and returns what stays behind. */
export async function carryOver(from: string, to: string) {
  const own = path.join("config", "opencode")
  const left: string[] = []
  for (const name of ["AGENTS.md", "skill", "skills"]) {
    if (!existsSync(path.join(from, own, name))) continue
    // The new installation is already in place, so a failed copy is reported and doesn't undo it.
    await cp(path.join(from, own, name), path.join(to, own, name), { recursive: true, verbatimSymlinks: true }).catch(
      () => left.push(`${name} (copying it failed)`),
    )
  }
  // Settings can hold keys, so they are never copied. Models chosen in the app belong to the old connection.
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const file = Bun.file(path.join(from, own, name))
    if ((await file.exists()) && !ModelChoices.only(await file.text().catch(() => ""))) left.push(name)
  }
  return left
}

async function main(args: string[]) {
  const command = args.join(" ")
  const reinstall = args.length === 2 && args[0] === "--reinstall"
  if (args.length === 1 && command === "--calc-sha256")
    return console.log(typeof OPENDILIGENCE_CALC_SHA256 === "string" ? OPENDILIGENCE_CALC_SHA256 : "")
  if (args.length === 1 && command === "--workbook-sha256")
    return console.log(typeof OPENDILIGENCE_WORKBOOK_SHA256 === "string" ? OPENDILIGENCE_WORKBOOK_SHA256 : "")
  if (args.length === 1 && command === "--office-sha256") return console.log(officePin)
  if (args.length === 1 && command === "--version")
    return console.log(`OpenDiligence ${OPENCODE_VERSION} ${process.platform}-${process.arch}`)
  if (
    !reinstall &&
    !(args.length === 2 && args[0] === "serve" && args[1] === "--service") &&
    !(args.length === 1 && ["--installation", "--install", "--reset"].includes(command))
  ) {
    process.exitCode = 1
    return console.error("Only the OpenDiligence local service is available.")
  }

  // A different home, an unreadable directory or a dangling link is never
  // evidence of lost data. The receipt must name this exact installation root.
  if (command === "--installation" || command === "--reset") {
    if (!lstatSync(root, { throwIfNoEntry: false })) {
      const receipt = await store.read()
      if (command === "--installation" && receipt === undefined) return console.log("new")
      if (!receipt || !/^[0-9a-f]{64}$/.test(receipt)) throw new Error(Installation.restore)
      if (command === "--installation") return console.log("orphaned")
      if (lstatSync(root, { throwIfNoEntry: false })) throw new Error(Installation.restore)
      await secret(Bun.secrets.delete(key))
      return console.log("new")
    }
    if (command === "--reset") throw new Error(Installation.restore)
  }

  // Only an explicit first install can create a marker. A lost receipt or
  // directory alone is damage, never evidence of a fresh installation.
  if (command === "--install") {
    if ((await store.read()) !== undefined) throw new Error(Installation.restore)
    // The exclusive directory is the setup lock: desktop setup runs before its single-instance
    // check, and a concurrent installer must fail here before it can replace the receipt.
    mkdirSync(root, { mode: 0o700 })
    const text = JSON.stringify({ id: randomUUID(), state: "setup" })
    writeFileSync(file, text, { mode: 0o600, flag: "wx" })
    // A refused credential prompt must not leave a directory without a receipt, which no launch
    // could open or reset. Remove what this installer created so setup can start again.
    await store.save(Hash.sha256(text)).catch((cause: unknown) => {
      rmSync(root, { recursive: true, force: true })
      throw cause
    })
  }
  const marker = await Installation.protect(file, store)
  if (!marker) throw new Error(Installation.restore)
  if (realpathSync(root) !== root || realpathSync(file) !== file) throw new Error(Installation.restore)
  const profile = path.join(root, marker.id)
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  if (realpathSync(profile) !== profile) throw new Error(Installation.restore)
  if (reinstall) {
    // A deliberate reset names the installation it replaces. Never transfer
    // its database, credentials, selections or pending work to the new UUID.
    // Only the user's own instructions and skills move, which hold none of these.
    if (args[1] !== marker.id) throw new Error(Installation.restore)
    const lease = await lockProfile(profile)
    try {
      const next = randomUUID()
      await Installation.reinstall(marker.id, next)
      // The desktop names these to the user.
      return console.log((await carryOver(profile, path.join(root, next))).join("\n"))
    } finally {
      await lease.release()
    }
  }
  if (command === "--installation" || command === "--install")
    return console.log(JSON.stringify({ id: marker.id, profile }))

  process.chdir(profile)
  configureEnvironment(process.env, profile)
  // Every request to a provider goes through this, and none can take its proxy from the environment.
  globalThis.fetch = SystemProxy.wrap(globalThis.fetch, SystemProxy.read)
  const engine = await officeEngine(process.execPath)
  if (engine) process.env.OPENDILIGENCE_OFFICE_ENGINE = engine
  const { start } = await import("@opencode/server/process")
  const { ServiceRegistration } = await import("./services/service-registration")
  const { Effect } = await import("effect")
  const { NodeRuntime, NodeServices } = await import("@effect/platform-node")
  const password = randomBytes(32).toString("base64url")
  const service = Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.tryPromise(() => lockProfile(profile)),
      (lease) => Effect.promise(() => lease.release()),
    )
    const server = yield* start(
      {
        app: { name: "OpenDiligence", version: OPENCODE_VERSION, channel: "latest" },
        hostname: "127.0.0.1",
        port: 0,
        password,
        database: { path: "opendiligence.db" },
        models: { fetch: false },
        fs: { fff: false },
      },
      {
        onListen: (address, shutdown) =>
          ServiceRegistration.register({
            address,
            password,
            id: randomUUID(),
            shutdown,
            file: path.join(profile, "opencode", "service.json"),
          }),
      },
    )
    return yield* server.shutdown
  })
  // How the desktop stops the service on Windows. Without a listener it ends at once, without closing anything.
  process.on("SIGBREAK", () => process.emit("SIGTERM"))
  NodeRuntime.runMain(service.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
}

// The native build has a single backend entry, even when Bun loads it through a split chunk.
if (import.meta.main || (typeof OPENDILIGENCE_BACKEND !== "undefined" && OPENDILIGENCE_BACKEND))
  await main(process.argv.slice(2)).catch((cause: unknown) => {
    if (cause instanceof CredentialStoreError) {
      console.error(
        "OpenDiligence cannot access its installation record in the system credential store. Check access and try again.",
      )
      process.exitCode = CREDENTIAL_STORE_EXIT
      return
    }
    console.error("OpenDiligence cannot open its installation data.")
    process.exitCode = 1
  })
