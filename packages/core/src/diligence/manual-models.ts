export * as ManualModels from "./manual-models.js"

import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect, Option, Result, Schema } from "effect"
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

/**
 * Confirms a login and an entered ID from its model list: a complete list must name the ID and a
 * refusal stands. Only while the list is out does `test` decide. Without an ID, a login that kept
 * IDs may sign in during an outage; otherwise the failure offers a tested entry.
 */
export const confirm = Effect.fnUntraced(function* <A, R>(
  name: string,
  listed: Effect.Effect<A, Error, R>,
  has: (list: A, id: string) => boolean,
  model: string | undefined,
  kept: boolean,
  test: (id: string) => Effect.Effect<void, Error, R> = () => Effect.void,
) {
  const result = yield* Effect.result(listed)
  if (Result.isSuccess(result)) {
    if (model === undefined || has(result.success, model)) return result.success
    return yield* Effect.fail(new Error(`${name} does not list ${model} for this login.`))
  }
  if (refused(result.failure)) return yield* Effect.fail(result.failure)
  if (model === undefined && !kept) return yield* Effect.fail(offer(result.failure, "test"))
  if (model !== undefined) yield* test(model)
})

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

/**
 * Keeps the entered IDs the provider's latest answer allows: a complete list keeps those it names
 * and a denial keeps none. Both stay settled through a later outage, which keeps them all.
 */
export const settle = Effect.fnUntraced(function* (kv: KV.Interface, answer: ((id: string) => boolean) | Error) {
  const saved = yield* list(kv)
  const kept =
    typeof answer === "function" ? saved.filter(answer) : refused(answer) && answer.status === 403 ? [] : saved
  if (kept.length !== saved.length) yield* save(kv, kept)
  return kept
})

/** A catalog model the user entered by ID. Clients offer it only on an explicit pick. */
export const mark = (model: Model.Info): Model.Info => ({
  ...model,
  experimental: { ...model.experimental, manual: true },
})

/**
 * A record for an entered ID the provider confirmed but the catalog lacks. It takes the provider's
 * own route. Only the provider can establish its limits, price and tools: keep it to plain text.
 */
export function record(providerID: string, id: string): Model.Info {
  return mark({
    ...Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id)),
    capabilities: { tools: false, input: ["text"], output: ["text"] },
  })
}
