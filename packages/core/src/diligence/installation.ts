export * as Installation from "./installation.js"

import { randomUUID } from "node:crypto"
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { Array, Effect, Option, Schema } from "effect"
import { Credential } from "@opencode/schema/credential"
import { Hash } from "@opencode/util/hash"
import type { Integration } from "@opencode/schema/integration"
import type { ConfigPolicy } from "@opencode/schema/config/policy"
import { normalizeNorthURL } from "../plugin/provider/cohere-north-url.js"

// Set once, before importing the service graph. The shared library also runs
// in upstream SDKs and tests. No client, flag or environment selects policy.
declare const OPENDILIGENCE_BACKEND: boolean
export let desktop = typeof OPENDILIGENCE_BACKEND !== "undefined" && OPENDILIGENCE_BACKEND
export const restore = "Restore the original connection in Connect or reinstall OpenDiligence to change it."
interface Authority {
  read(): Promise<string | undefined>
  save(receipt: string): Promise<void>
}
let authority: Authority | undefined
let file: string | undefined
let receipt: string | undefined

const fields = {
  baseURL: Schema.String,
  credentialID: Credential.ID,
  allowFreeModels: Schema.optional(Schema.Boolean),
}
const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
const Connection = Schema.Union([
  Schema.Struct({
    ...fields,
    providerID: Schema.Literal("cohere-north"),
    method: Schema.Literal("key"),
    identity: digest,
    northAccount: digest,
  }),
  Schema.Struct({
    ...fields,
    providerID: Schema.Literals(["openai", "anthropic", "opencode"]),
    method: Schema.Literals(["key", "oauth"]),
    identity: Schema.NonEmptyString,
  }),
])
export type Connection = typeof Connection.Type
const id = Schema.String.check(Schema.isUUID())
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ id, state: Schema.Literal("setup"), connection: Schema.optionalKey(Schema.Never) }),
      Schema.Struct({ id, state: Schema.Literal("locked"), connection: Connection }),
    ]),
  ),
)

export const keyBases = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  opencode: "https://opencode.ai/inference",
}

function base(provider: string, input?: unknown) {
  if (provider === "cohere-north") return normalizeNorthURL(input)
  if (provider === "openai" || provider === "anthropic" || provider === "opencode") return keyBases[provider]
}

// Only the installer can issue a fresh setup UUID. Repair and restart retain the consumed marker.
function read() {
  if (!file || !isAbsolute(file)) return
  try {
    const text = readFileSync(file, "utf8")
    if (Hash.sha256(text) !== receipt) return
    const marker = Option.getOrUndefined(decode(text))
    const saved = marker?.connection
    if (saved && base(saved.providerID, saved.baseURL) !== saved.baseURL) return
    return marker
  } catch {
    return
  }
}

// workerd imports Core before a request exists and forbids constructing controllers there.
let login: AbortController | undefined
export const loginSignal = () => (login ??= new AbortController()).signal
export function resetLogin() {
  // Keep pending requests from the previous login cancelled even after restoration.
  login?.abort()
  login = undefined
}

let marker: ReturnType<typeof read>
export async function protect(path: string | undefined, store: Authority) {
  if (authority) throw new Error(restore)
  desktop = true
  authority = store
  file = path
  receipt = await store.read()
  marker = read()
  return marker
}

// Check both copies at execution time. Rolling back a setup file, clearing
// preferences or losing access to the OS credential store cannot reopen Connect.
export async function verified() {
  if (!authority || !receipt || (await authority.read().catch(() => undefined)) !== receipt) return
  return active()
}
// Authentication and model discovery do not pass through the inference
// transport. Re-check each exchange (including each paginated GET).
export const authorize = (provider: string, method: Connection["method"], baseURL: string, key?: string) =>
  Effect.gen(function* () {
    if (!desktop) return
    const installation = yield* Effect.promise(verified)
    const saved = installation?.connection
    if (
      !installation ||
      !permits("integration.connect", provider) ||
      base(provider, baseURL) !== baseURL ||
      (saved &&
        (saved.method !== method ||
          saved.baseURL !== baseURL ||
          (key && provider !== "cohere-north" && saved.identity !== Hash.sha256(key))))
    )
      return yield* Effect.fail(new Error(restore))
  })

export const current = () => marker
export const active = () => {
  const disk = read()
  return disk && JSON.stringify(disk) === JSON.stringify(marker) ? disk : undefined
}
export const free = () => marker?.connection?.providerID === "opencode" && marker.connection.allowFreeModels === true

export function permits(action: ConfigPolicy.Action, resource: string) {
  if (!desktop) return true
  if (!marker) return false
  const saved = marker?.connection
  if (action === "integration.connect")
    return saved ? saved.providerID === resource : !!marker && (resource === "cohere-north" || !!base(resource))
  if (action === "provider.use") return saved?.providerID === resource
  if (action === "integration.use") return !!saved && resource.split("#")[0] === saved.providerID
  return true
}

function identity(value: Credential.Value) {
  if (value.type === "key" && value.key.trim()) return Hash.sha256(value.key)
  if (value.type !== "oauth" || value.methodID !== "chatgpt-token-sharing") return
  if (
    !value.access ||
    !value.refresh ||
    !value.expires ||
    !Array.isArray(value.metadata?.scopes) ||
    !value.metadata.scopes.includes("chatgpt.tokens.use.direct")
  )
    return
  const fields = [value.metadata?.clientID, value.metadata?.subject, value.metadata?.accountID]
  if (fields.every((field) => typeof field === "string" && field)) return JSON.stringify(fields)
}

export function matches(provider: string, credentialID: string, value: Credential.Value) {
  const saved = marker?.connection
  return (
    saved &&
    saved.providerID === provider &&
    saved.credentialID === credentialID &&
    saved.method === value.type &&
    saved.identity === identity(value) &&
    (provider !== "cohere-north" || value.metadata?.baseURL === saved.baseURL)
  )
}

// Validate deployment authorization before sending *either* sign-in secret.
export function northBase(input: unknown) {
  const installation = active()
  const saved = installation?.connection
  const url = normalizeNorthURL(input ?? saved?.baseURL)
  if (!installation || !permits("integration.connect", "cohere-north") || (saved && saved.baseURL !== url))
    throw new Error(restore)
  if (!url)
    throw new Error("Enter the HTTPS deployment URL with at most one final /api. Omit /developer and operation paths.")
  return url
}

export function prepare(provider: string, value: Credential.Value, northUserID?: string): Connection {
  const installation = active()
  const saved = installation?.connection
  const identityKey = identity(value)
  const baseURL = base(provider, value.metadata?.baseURL ?? saved?.baseURL)
  if (
    !installation ||
    !permits("integration.connect", provider) ||
    !identityKey ||
    value.type === "external" ||
    (value.type === "oauth" && provider !== "openai")
  )
    throw new Error(restore)
  if (!baseURL) throw new Error("Enter an HTTPS deployment base without a version, route or query.")
  // North returns an opaque token. Bind the account returned by /users/me, and pin
  // the actual token separately so a stale or replaced store entry still fails.
  const northAccount = northUserID && Hash.sha256(northUserID)
  if (saved) {
    if (saved.method !== value.type || saved.baseURL !== baseURL) throw new Error(restore)
    if (saved.providerID === "cohere-north") {
      if (saved.northAccount !== northAccount) throw new Error(restore)
      return { ...saved, identity: identityKey }
    }
    if (saved.identity !== identityKey) throw new Error(restore)
    return saved
  }
  return Schema.decodeUnknownSync(Connection)({
    providerID: provider,
    credentialID: Credential.ID.create(),
    method: value.type,
    baseURL,
    identity: identityKey,
    allowFreeModels: provider === "opencode" && value.metadata?.allowFreeModels === true,
    ...(northAccount && { northAccount }),
  })
}

// Consume authorization before storing the secret. Interrupted setup can restore only that identity.
export async function lock(connection: Connection) {
  const prior = await verified()
  if (!prior || !file || !authority) throw new Error(restore)
  if (prior.connection) {
    const saved = prior.connection
    if (JSON.stringify(saved) === JSON.stringify(connection)) return
    if (saved.providerID !== "cohere-north") throw new Error(restore)
    const renewed = { ...saved, identity: connection.identity }
    if (JSON.stringify(renewed) !== JSON.stringify(connection)) throw new Error(restore)
  }
  const next = { id: prior.id, state: "locked" as const, connection }
  // A crash can strand the staging file. Never reuse or read one from a previous attempt.
  const temp = file + "." + randomUUID()
  try {
    const text = JSON.stringify(next)
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" })
    if (!(await verified())) throw new Error(restore)
    const digest = Hash.sha256(text)
    await authority.save(digest)
    renameSync(temp, file)
    receipt = digest
  } catch (cause) {
    rmSync(temp, { force: true })
    throw cause
  }
  marker = next
}

export function project(info: Integration.Info): Integration.Info {
  if (!desktop) return info
  const saved = marker?.connection
  const state = !saved ? "setup" : info.connections.length ? "locked" : "unavailable"
  const installation = {
    id: marker?.id,
    state,
    baseURL: saved?.baseURL,
    ...(saved?.providerID === "opencode" ? { allowFreeModels: free() } : {}),
    ...(state === "unavailable" ? { message: restore } : {}),
  }
  return { ...info, metadata: { installation }, methods: methods(info.id, info.methods) }
}

export function methods(id: string, available: Integration.Info["methods"]): Integration.Info["methods"] {
  if (!desktop) return available
  const saved = marker?.connection
  const methods = available.filter((method) => method.type !== "env" && (!saved || method.type === saved.method))
  return methods.map((method) => {
    if (method.type !== "key") return method
    // A North login can be renewed for the same account. The deployment stays pinned.
    if (saved && id === "cohere-north")
      return {
        ...method,
        form:
          method.form &&
          Array.map(method.form, (field) =>
            field.key === "baseURL" && field.type === "string"
              ? { ...field, hidden: true, required: false, default: saved.baseURL }
              : field,
          ),
      }
    if (saved) return { type: "key", label: "Restore original key" }
    if (id !== "opencode") return method
    return {
      ...method,
      form: [
        {
          type: "boolean",
          key: "allowFreeModels",
          title: "Allow OpenCode free models",
          description: "Free models require manual selection. Changing this choice requires a reinstall.",
          default: false,
        },
      ],
    }
  })
}
