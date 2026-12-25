export * as SavedModels from "./saved-models.js"

import { Hash } from "@opencode/util/hash"
import { Effect, Option, Result, Schema } from "effect"
import type { KV } from "../kv.js"
import { Installation } from "./installation.js"

/**
 * Why the list couldn't be refreshed. After an outage the app asks again sooner than usual. `partial` says that the list
 * is current, but lacks the models the message names.
 */
export type Failure = { readonly message: string; readonly retry: boolean; readonly partial?: boolean }

/** The provider refused the login, so what it listed before may no longer be allowed. */
export const refused = (error: Error) => "status" in error && (error.status === 401 || error.status === 403)

/**
 * The approved login's last good list, so an outage or a start without a network doesn't take its models away. The
 * provider still decides on each request. `keeps` names the failures that keep the list, by default all but a refused
 * login.
 */
export const keep = Effect.fnUntraced(function* <A>(input: {
  readonly kv: KV.Interface
  readonly schema: Schema.Codec<A, Schema.Json>
  readonly listed: Result.Result<A, Error>
  readonly keeps?: (error: Error) => boolean
}) {
  const marker = Installation.current()
  const login = marker?.connection
  if (!marker || !login) return { listed: input.listed, failure: undefined }
  const failure: Failure | undefined = Result.isFailure(input.listed)
    ? { message: input.listed.failure.message, retry: !refused(input.listed.failure) }
    : undefined
  const at = `diligence.${login.northAccount ? "north-models" : "models"}:${marker.id}:${Hash.sha256(
    JSON.stringify([login.baseURL, login.northAccount ?? Installation.pin(login)]),
  )}`
  if (Result.isSuccess(input.listed)) {
    yield* Schema.encodeEffect(input.schema)(input.listed.success).pipe(
      Effect.flatMap((value) => input.kv.set(at, value)),
      Effect.ignore,
    )
    return { listed: input.listed, failure }
  }
  if (!(input.keeps ?? ((error) => !refused(error)))(input.listed.failure)) {
    yield* input.kv.remove(at)
    return { listed: input.listed, failure }
  }
  const saved = Schema.decodeUnknownOption(input.schema)(yield* input.kv.get(at))
  return { listed: Option.isSome(saved) ? Result.succeed(saved.value) : input.listed, failure }
})

let problem: string | undefined

/** Why the installed provider's model list isn't current, for the chat and Settings. */
export const current = () => problem

/** Returns whether the reason changed. */
export function report(failure: Failure | undefined) {
  const next = failure?.partial
    ? failure.message
    : failure &&
      `The current model list couldn't be loaded. ${failure.message}${failure.retry ? " OpenDiligence tries again every minute." : ""}`
  if (next === problem) return false
  problem = next
  return true
}
