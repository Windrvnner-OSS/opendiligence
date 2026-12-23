export * as Installation from "./installation.js"

import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { Array, Effect, Option, Schema } from "effect"
import { Credential } from "@opencode/schema/credential"
import { Hash } from "@opencode/util/hash"
import type { Integration } from "@opencode/schema/integration"
import type { ConfigPolicy } from "@opencode/schema/config/policy"
import { Renewal } from "./renewal.js"

// Set once, before importing the service graph. The shared library also runs
// in upstream SDKs and tests. No client, flag or environment selects policy.
declare const OPENDILIGENCE_BACKEND: boolean
export let desktop = typeof OPENDILIGENCE_BACKEND !== "undefined" && OPENDILIGENCE_BACKEND
export const restore = "Restore the original connection in Connect or reinstall OpenDiligence to change it."
export const replaceKey = "Replace the API key in Settings → Providers → Replace API key."

/** This computer's proxy settings stopped a request (packages/cli/src/system-proxy.ts). */
export class ProxyError extends Error {
  constructor(
    message: string,
    readonly code: string,
    cause: Error,
  ) {
    super(message, { cause })
  }
}

/** `message`, unless the computer's proxy is why the provider couldn't be reached. */
export function unreachable(error: unknown, message: string): Error {
  if (error instanceof ProxyError) return error
  return error instanceof Error && error.cause !== undefined ? unreachable(error.cause, message) : new Error(message)
}

export function credentialRecovery(saved: Connection | undefined) {
  return saved?.method === "key" && saved.providerID !== "cohere-north" ? replaceKey : restore
}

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
const providerID = /^[\w-][\w.-]*$/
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
    providerID: Schema.String.check(
      Schema.isPattern(providerID),
      Schema.makeFilter((id) => id !== "cohere-north"),
    ),
    northAccount: Schema.optionalKey(Schema.Never),
    method: Schema.Literals(["key", "oauth"]),
    // Preserve the original login namespace for saved IDs. A replacement changes only
    // the active key pin, never the installation grant or credential row.
    identity: Schema.NonEmptyString,
    keyDigest: Schema.optional(digest),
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

export function base(provider: string, input?: unknown) {
  if (input === undefined && Object.hasOwn(keyBases, provider)) return keyBases[provider as keyof typeof keyBases]
  if (typeof input !== "string") return
  const value = input.trim()
  if (!/^https?:\/\/[^/@]+(?:\/|$)/i.test(value) || /[\\?#\s{}\p{Cc}]/u.test(value)) return
  if (/\/(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c|%(?![a-f\d]{2})/i.test(value)) return
  const url = URL.parse(value)
  if (!url || (url.protocol === "http:" && !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) return
  const path = url.pathname.replace(/\/+$/, "")
  if (provider !== "cohere-north") return url.origin + path
  return url.protocol === "https:" ? northAPI(url, path) : undefined
}

/** North takes the instance or its API base. Keep deployment prefixes and reject pasted operations. */
function northAPI(url: URL, prefix: string) {
  if (/^api\.cohere\.(ai|com)\.*$/i.test(url.hostname)) return
  const path = prefix.replace(/%([a-f\d]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
  if (/\/(?:v[12]|developer|api\/+api)(?:\/|$)/i.test(path)) return
  if (/\/(?:chat|models|responses|chat\/completions)(?:\/+api)?$/i.test(path)) return
  if (/\/api$/i.test(path) && !prefix.endsWith("/api")) return
  return url.origin + (prefix.endsWith("/api") ? prefix : prefix + "/api")
}

/** The API root Connect offers for a provider, given the catalog's address for it. */
export const defaultBase = (provider: string, endpoint?: unknown) =>
  base(provider, provider === "opencode" ? undefined : endpoint)

// Start with the catalog's own API root. A user may supply an override only before the receipt is issued.
export function keyMethod(provider: string, endpoint?: unknown): Integration.KeyMethod {
  const defaultURL = defaultBase(provider, endpoint)
  return {
    type: "key",
    form: [
      {
        type: "string",
        key: "baseURL",
        title: "API base URL",
        description: "Use HTTPS or a local loopback address. This endpoint is fixed after you connect.",
        format: "uri",
        required: !defaultURL,
        ...(defaultURL && { default: defaultURL }),
      },
    ],
  }
}

export function defaultEndpoint(method: Integration.KeyMethod) {
  const field = method.form?.find((item) => item.key === "baseURL")
  return field?.type === "string" ? field.default : undefined
}

// Only the installer can issue a fresh setup UUID. Repair and restart retain the consumed marker.
function read(path = file, expected = receipt) {
  if (!path || !isAbsolute(path) || !expected) return
  try {
    if (!lstatSync(path).isFile() || realpathSync(path) !== path) return
    const text = readFileSync(path, "utf8")
    if (Hash.sha256(text) !== expected) return
    const marker = Option.getOrUndefined(decode(text))
    const saved = marker?.connection
    if (saved && base(saved.providerID, saved.baseURL) !== saved.baseURL) return
    return marker
  } catch {
    return
  }
}

// The OS receipt selects one staged marker. Validate its contents and path
// before publication, then validate the installed marker even if another
// process won the rename.
function publish(path: string, expected: string) {
  const staged = path + "." + expected
  if (!/^[0-9a-f]{64}$/.test(expected)) return
  try {
    if (lstatSync(path).isFile() && realpathSync(path) === path && read(staged, expected)) renameSync(staged, path)
  } catch {
    // The committed stage remains retryable if publication failed.
  }
  return read(path, expected)
}

// workerd imports Core before a request exists and forbids constructing controllers there.
let login: AbortController | undefined
export const loginSignal = () => (login ??= new AbortController()).signal
export function resetLogin(reason = new Error(restore)) {
  // Keep pending requests from the previous login cancelled even after restoration.
  login?.abort(reason)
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
  if (!marker && file && receipt) marker = publish(file, receipt)
  return marker
}

// Check both copies at execution time. Rolling back a setup file, clearing
// preferences or losing access to the OS credential store cannot reopen Connect.
export async function verified() {
  if (!authority || !receipt || (await authority.read().catch(() => undefined)) !== receipt) return
  return active()
}

function pin(saved: Connection) {
  return "keyDigest" in saved ? (saved.keyDigest ?? saved.identity) : saved.identity
}

function renewed(saved: Connection, identity: string): Connection {
  if (saved.method !== "key") throw new Error(restore)
  if (saved.northAccount !== undefined) return { ...saved, identity }
  return { ...saved, keyDigest: identity === saved.identity ? undefined : identity }
}

// Authentication and model discovery do not pass through the inference
// transport. Re-check each exchange (including each paginated GET).
export const authorize = (
  provider: string,
  method: Connection["method"],
  baseURL: string,
  key?: string,
  candidate?: Connection,
) =>
  Effect.gen(function* () {
    if (!desktop) return
    const installation = yield* Effect.promise(verified)
    const saved = installation?.connection
    if (
      !installation ||
      !permits("integration.connect", provider) ||
      base(provider, baseURL) !== baseURL ||
      (method === "oauth" && (provider !== "openai" || baseURL !== keyBases.openai)) ||
      (saved && (saved.method !== method || saved.baseURL !== baseURL))
    )
      return yield* Effect.fail(new Error(restore))
    if (saved && method === "key" && key && provider !== "cohere-north") {
      const digest = Hash.sha256(key)
      // Only Connect may verify a prepared replacement. Background discovery stays
      // pinned to the active key, including after the replacement completes.
      if (pin(saved) !== digest && JSON.stringify(candidate) !== JSON.stringify(renewed(saved, digest)))
        return yield* Effect.fail(new Error(restore))
    }
  })

export const current = () => marker
export const profile = () => (file && marker ? join(dirname(file), marker.id) : undefined)
export const active = () => {
  const disk = read()
  return disk && JSON.stringify(disk) === JSON.stringify(marker) ? disk : undefined
}
export const free = () => marker?.connection?.providerID === "opencode" && marker.connection.allowFreeModels === true

export function permits(action: ConfigPolicy.Action, resource: string) {
  if (!desktop) return true
  if (!marker) return false
  const saved = marker?.connection
  if (action === "integration.connect") return saved ? saved.providerID === resource : providerID.test(resource)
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
    pin(saved) === identity(value) &&
    ((value.metadata?.baseURL === undefined && provider !== "cohere-north") ||
      value.metadata?.baseURL === saved.baseURL)
  )
}

/** A North token from the desktop's browser sign-in. The desktop can sign in again and replace it on its own. */
export const renewable = (value: Credential.Value | undefined) =>
  desktop &&
  marker?.connection?.providerID === "cohere-north" &&
  value?.type === "key" &&
  value.metadata?.authentication === "browser"

// Validate deployment authorization before sending *either* sign-in secret.
export function northBase(input: unknown) {
  const installation = active()
  const saved = installation?.connection
  const url = base("cohere-north", input ?? saved?.baseURL)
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
    (value.type === "oauth" && (provider !== "openai" || baseURL !== keyBases.openai))
  )
    throw new Error(restore)
  if (!baseURL)
    throw new Error(
      "Enter an HTTPS API base URL or a local loopback address without credentials, a query or a fragment.",
    )
  // North returns an opaque token. Bind the account returned by /users/me, and pin
  // the actual token separately so a stale or replaced store entry still fails.
  const northAccount = northUserID && Hash.sha256(northUserID)
  if (saved) {
    if (saved.method !== value.type || saved.baseURL !== baseURL) throw new Error(restore)
    if (saved.providerID === "cohere-north" && saved.northAccount !== northAccount) throw new Error(restore)
    if (saved.method === "key") return renewed(saved, identityKey)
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
    if (JSON.stringify(renewed(saved, pin(connection))) !== JSON.stringify(connection)) throw new Error(restore)
  }
  await commit({ id: prior.id, state: "locked", connection })
}

export async function reinstall(id: string) {
  if ((await verified())?.id !== id) throw new Error(restore)
  await commit({ id: randomUUID(), state: "setup" })
}

async function commit(next: NonNullable<ReturnType<typeof read>>) {
  if (!file || !authority) throw new Error(restore)
  const text = JSON.stringify(next)
  const expected = Hash.sha256(text)
  const staged = file + "." + expected
  const temp = staged + "." + randomUUID()
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" })
    renameSync(temp, staged)
  } finally {
    rmSync(temp, { force: true })
  }
  if (!(await verified())) throw new Error(restore)
  // Keep the stage on error; the OS store may have committed before throwing.
  await authority.save(expected)
  const installed = publish(file, expected)
  if (!installed) throw new Error(restore)
  receipt = expected
  marker = installed
}

export function project(info: Integration.Info, manualModels = false): Integration.Info {
  if (!desktop) return info
  const saved = marker?.connection
  const state = !saved ? "setup" : info.connections.length ? "locked" : "unavailable"
  const renewal = Renewal.current()
  const key = info.methods.find((method) => method.type === "key")
  const installation = {
    id: marker?.id,
    ...(manualModels && { manualModels }),
    state,
    baseURL: saved?.baseURL ?? (key && defaultEndpoint(key)) ?? base(info.id),
    ...(saved?.providerID === "opencode" ? { allowFreeModels: free() } : {}),
    ...(renewal && { renewal }),
    ...(state === "unavailable"
      ? {
          message:
            saved?.method === "key" && saved.providerID !== "cohere-north"
              ? "Sign in with a valid API key for this endpoint to reopen your projects and chats."
              : "Sign in again with the original login. Your provider and endpoint stay locked.",
        }
      : {}),
  }
  return { ...info, metadata: { installation }, methods: methods(info.id, info.methods) }
}

export function methods(id: string, available: Integration.Info["methods"]): Integration.Info["methods"] {
  if (!desktop) return available
  const saved = marker?.connection
  const methods = available.filter(
    (method) => (method.type === "key" || method.type === "oauth") && (!saved || method.type === saved.method),
  )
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
    if (saved) return { type: "key", label: "API key" }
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
        ...(method.form ?? []),
      ],
    }
  })
}
