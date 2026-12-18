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

// An invalid credential must be renewed. A 403 on the list says nothing about the chat route.
export const unauthenticated = (error: Error) => "status" in error && error.status === 401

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

// North identifies a picker row by its catalog ID but Chat takes its name. Reuse the
// existing per-login mapping for stable selections only. It never controls authorization.
const pickerKeys = Schema.decodeUnknownOption(
  Schema.Array(Schema.Union([Schema.String, Schema.Tuple([Schema.String, Schema.String])])),
)

export const northKeys = Effect.fnUntraced(function* (
  kv: KV.Interface,
  answer: Model.Info[] | Error,
  saved: readonly string[],
) {
  const marker = Installation.current()
  const login = marker?.connection
  if (!marker || login?.providerID !== "cohere-north") return
  const at = `diligence.model-access:${marker.id}:${Hash.sha256(JSON.stringify([login.providerID, login.baseURL, login.northAccount]))}`
  const prior = Option.getOrElse(pickerKeys(yield* kv.get(at)), () => [])
  const keys = new Map(prior.map((row) => (typeof row === "string" ? [row, row] : row)))
  // Keep a name's original key even while the provider omits it. A different name
  // must never take over a remembered selection, including one saved during an outage.
  const used = new Set(keys.values())
  const assign = (id: string, preferred: string) => {
    if (keys.has(id)) return
    let key = preferred
    for (let n = 2; used.has(key); n++) key = `${id}~${n}`
    keys.set(id, key)
    used.add(key)
  }
  if (Array.isArray(answer)) for (const m of answer) assign(m.modelID ?? m.id, m.id)
  for (const id of saved) assign(id, id)
  if (keys.size !== prior.length) yield* kv.set(at, [...keys])
  return keys
})

// Prefer provider metadata, leaving OpenCode's defaults intact for an unlisted ID.
export function include(
  editor: ProviderEditor,
  providerID: Provider.ID,
  ids: readonly string[],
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
      }
      model.experimental = { ...model.experimental, manual: true }
    })
  }
}
