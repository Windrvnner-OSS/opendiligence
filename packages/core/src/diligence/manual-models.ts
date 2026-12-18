export * as ManualModels from "./manual-models.js"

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
