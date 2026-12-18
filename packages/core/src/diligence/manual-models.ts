export * as ManualModels from "./manual-models.js"

import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Hash } from "@opencode/util/hash"
import type { ProviderEditor } from "@opencode/plugin/effect/provider"
import { Effect, Option, Schema } from "effect"
import type { KV } from "../kv.js"
import { Installation } from "./installation.js"

const decode = Schema.decodeUnknownOption(Schema.Array(Schema.String))

// Kept in preferences apart from the credential, scoped to the installation and its approved
// login, so restart and sign-out keep the IDs and the same login sees them again.
function key() {
  const marker = Installation.current()
  const saved = marker?.connection
  if (!marker || !saved) return
  const login = saved.providerID === "cohere-north" ? saved.northAccount : saved.identity
  return `diligence.manual-models:${marker.id}:${login}`
}

/** Trims outer whitespace and keeps case and punctuation, or returns nothing for an unusable ID. */
export function normalize(input: string) {
  const id = input.trim()
  if (id && id.length <= 256 && !/\p{Cc}/u.test(id)) return id
}

/** How an entered model ID can recover a failed sign-in: added as the list names it, or after a test. */
export type Entry = "connect" | "test"

/** Marks a sign-in failure an entered model ID can recover. */
export const offer = (error: Error, entry: Entry) => Object.assign(error, { entry })

/** The recovery a sign-in failure offers, if any. */
export function entry(cause: unknown): Entry | undefined {
  if (!(cause instanceof Error) || !("entry" in cause)) return
  if (cause.entry === "connect" || cause.entry === "test") return cause.entry
}

/** The provider answered that this login may not make the request: a denial, not an outage. */
export const refused = (error: Error): error is Error & { status: 401 | 403 } =>
  "status" in error && (error.status === 401 || error.status === 403)

export const list = Effect.fnUntraced(function* (kv: KV.Interface) {
  const at = key()
  if (!at) return []
  return Option.getOrElse(decode(yield* kv.get(at)), (): readonly string[] => [])
})

export const save = Effect.fnUntraced(function* (kv: KV.Interface, ids: readonly string[]) {
  const at = key()
  if (!at) return
  if (ids.length) return yield* kv.set(at, [...ids])
  yield* kv.remove(at)
})

export const add = Effect.fnUntraced(function* (kv: KV.Interface, id: string) {
  const ids = yield* list(kv)
  if (!ids.includes(id)) yield* save(kv, [...ids, id])
})

const access = Schema.decodeUnknownOption(
  Schema.Array(Schema.Union([Schema.String, Schema.Tuple([Schema.String, Schema.String])])),
)

// The last authoritative answer also binds a later attempt during an outage, even before lock.
// Keep it separate from preferences: an empty list denies everything and cannot enable a model.
export const settle = Effect.fnUntraced(function* (
  kv: KV.Interface,
  answer: Set<string> | Model.Info[] | Error,
  login = Installation.current()?.connection,
) {
  const marker = Installation.current()
  if (!marker || !login) return { saved: [] as string[], allowed: undefined }
  const account = login.providerID === "cohere-north" ? login.northAccount : login.identity
  const at = `diligence.model-access:${marker.id}:${Hash.sha256(JSON.stringify([login.providerID, login.baseURL, account]))}`
  const saved = yield* list(kv)
  const previous = Option.getOrUndefined(access(yield* kv.get(at)))
  const prior = previous && new Map(previous.map((row) => (typeof row === "string" ? [row, row] : row)))
  if (answer instanceof Error && !refused(answer)) return { saved, allowed: prior }
  // North names a model differently on Chat and in its catalog. Keep an existing picker key
  // across discovery changes so a selection or visibility toggle continues to identify the same model.
  const allowed = new Map<string, string>()
  if (Array.isArray(answer)) {
    const keys = new Set<string>(answer.map((m) => m.id))
    for (const m of answer) {
      const id = m.modelID ?? m.id
      const key = prior?.get(id) ?? (saved.includes(id) ? id : m.id)
      allowed.set(id, keys.has(key) ? m.id : key)
    }
  } else if (answer instanceof Set) {
    for (const id of answer) allowed.set(id, id)
  }
  yield* kv.set(
    at,
    Array.from(allowed, ([id, key]) => (id === key ? id : [id, key])),
  )
  const kept = saved.filter((id) => allowed.has(id))
  if (kept.length !== saved.length) yield* save(kv, kept)
  return { saved: kept, allowed }
})

// Keep the provider's entry (including its routing and capabilities) when discovery recovers.
// A missing entry gets OpenCode's normal defaults, restricted to text.
export function include(
  editor: ProviderEditor,
  providerID: Provider.ID,
  ids: readonly string[],
  listed?: ReadonlySet<string>,
  keys?: ReadonlyMap<string, string>,
) {
  if (!ids.length) return
  const models = Array.from(editor.get(providerID)?.models.values() ?? [])
  for (const id of ids) {
    const key = keys?.get(id) ?? id
    const known = models.find((m) => (m.modelID ?? m.id) === id && !m.experimental?.speed?.base)
    if (!known && (providerID === "opencode" || models.some((m) => m.id === key))) continue
    editor.models.update(providerID, known?.id ?? Model.ID.make(key), (model) => {
      if (!known) {
        model.modelID = Model.ID.make(id)
        model.name = id
        model.capabilities = { tools: false, input: ["text"], output: ["text"] }
      }
      model.experimental = { ...model.experimental, manual: !known || (listed !== undefined && !listed.has(id)) }
    })
  }
}
