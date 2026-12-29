export * as NorthFiles from "./north-files.js"

import { Hash } from "@opencode/util/hash"
import { Context, Effect, Option, Schema } from "effect"
import { HttpClientRequest } from "effect/http"
import { lookup } from "mime-types"
import fs from "node:fs/promises"
import path from "node:path"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import type { KV } from "../kv.js"
import { send } from "../plugin/provider/cohere-north-auth.js"
import type { SessionMessage } from "../session/message.js"
import { Installation } from "./installation.js"
import { Diligence } from "./scope.js"

// My Files formats that OpenDiligence can also read. Images stay on the existing vision path.
export const supports = (file: string) =>
  /\.(pdf|docx|pptx|txt|md|html?|jsonl?|xml|ya?ml|org|rst|eml|svg|csv|tsv|tab|xls|xlsx|xlsm|xltx|xltm)$/i.test(file)

interface Selection {
  kv: KV.Interface
  scope: Effect.Effect<Diligence.Scope>
  account: string
  reads: Map<string, string>
}

export const Current = Context.Reference<Selection | undefined>("@opencode/NorthFiles", {
  defaultValue: () => undefined,
})

// The page reader issues a separate request while the read is still running.
export const ScanAccess = Context.Reference<Effect.Effect<boolean>>("@opencode/NorthFiles/ScanAccess", {
  defaultValue: () => Effect.succeed(true),
})

// Only the primary request following the actual read gets a file. Replaying old history must not upload it again.
export function context(
  parent: Context.Context<never> | undefined,
  kv: KV.Interface,
  scope: Selection["scope"],
  messages: readonly SessionMessage.Info[],
) {
  const account = Installation.current()?.connection?.northAccount
  const last = messages.findLast((message) => message.type === "assistant" || message.type === "user")
  if (!account || last?.type !== "assistant") return parent
  const reads = new Map<string, string>()
  for (const part of last.content) {
    if (part.type !== "tool" || part.name !== "read" || part.executed || part.state.status !== "completed") continue
    const file = part.state.metadata?.northDocument
    if (typeof file === "string") reads.set(part.id, file)
  }
  return reads.size ? Context.add(parent ?? Context.empty(), Current, { kv, scope, account, reads }) : parent
}

const id = Schema.NonEmptyString.check(Schema.isTrimmed())
export const Uploaded = Schema.Struct({
  id,
  status: Schema.String,
  status_details: Schema.optional(Schema.NullOr(Schema.String)),
})
const deleted = Schema.Struct({ id, deleted: Schema.Literal(true) })
const decode = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ id, digest: Schema.String })))
const locks = KeyedMutex.makeUnsafe<string>()
const missing = (error: Error) => "status" in error && error.status === 404
const invalid = "Invalid North file reply. Check My Files."

// The list contains only IDs returned by our own uploads, in access order. Neither project nor token is its owner.
export const prepare = Effect.fn("North.files")(function* (baseURL: string, token: string, selection: Selection) {
  const key = "diligence.north-files:" + Hash.sha256(JSON.stringify([baseURL, selection.account]))
  const read = (file: string) =>
    selection.scope.pipe(
      Effect.flatMap((scope) =>
        Effect.tryPromise({
          try: () => Diligence.resolveRead(scope, file, "file"),
          catch: () => new Error(Diligence.removed),
        }),
      ),
    )
  const url = (id: string) => `${baseURL}/v1/files/${encodeURIComponent(id)}`
  const signed = (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.bearerToken(request, token)
  const check = (id: string) =>
    send(baseURL, signed(HttpClientRequest.get(url(id))), {
      operation: "file check",
      schema: Uploaded,
      invalid,
    }).pipe(
      Effect.filterOrFail(
        (file) => file.id === id,
        () => new Error(invalid),
      ),
    )

  return yield* Effect.gen(function* () {
    const known = Option.getOrUndefined(decode(yield* selection.kv.get(key))) ?? []
    const entries = new Map(known.map((entry) => [entry.digest, entry.id]))
    const save = () =>
      selection.kv.set(
        key,
        Array.from(entries, ([digest, id]) => ({ digest, id })),
      )
    const attached = new Map<string, string>()
    const notes = new Map<string, string>()

    const evict = Effect.fnUntraced(function* () {
      const oldest = entries.entries().next().value
      if (!oldest || [...attached.values()].includes(oldest[1]))
        return yield* Effect.fail(new Error("North My Files is full. Check the account's storage limits."))
      yield* send(baseURL, signed(HttpClientRequest.delete(url(oldest[1]))), {
        operation: "file removal",
        schema: deleted,
        invalid,
      }).pipe(
        Effect.filterOrFail(
          (result) => result.id === oldest[1],
          () => new Error(invalid),
        ),
        Effect.catchIf(missing, () => Effect.void),
      )
      entries.delete(oldest[0])
      yield* save()
    })

    const resolve = Effect.fnUntraced(function* (file: string) {
      const absolute = yield* read(file)
      const bytes = yield* Effect.tryPromise({
        try: async (signal) =>
          (await fs.stat(absolute)).size <= 100_000_000 ? fs.readFile(absolute, { signal }) : undefined,
        catch: () => new Error("File unavailable. Check access."),
      })
      if (!bytes) return yield* Effect.fail(new Error("Exceeds North's 100 MB indexing limit."))
      const ext = path.extname(file).toLowerCase()
      const digest = Hash.sha256(bytes) + ext
      const cached = entries.get(digest)
      const found = cached
        ? yield* read(file).pipe(
            Effect.andThen(check(cached)),
            Effect.catchIf(missing, () => Effect.undefined),
          )
        : undefined
      if (cached) entries.delete(digest)
      const upload = Effect.fnUntraced(function* () {
        yield* read(file)
        const form = new FormData()
        form.append(
          "file",
          new Blob([bytes], { type: lookup(ext) || "application/octet-stream" }),
          `opendiligence-${crypto.randomUUID()}${ext}`,
        )
        return yield* send(
          baseURL,
          signed(HttpClientRequest.bodyFormData(HttpClientRequest.post(baseURL + "/v1/files"), form)),
          {
            operation: "file upload",
            schema: Uploaded,
            invalid,
          },
        )
      })
      const remote =
        found ??
        (yield* upload().pipe(
          Effect.catchIf(
            (error) => entries.size > 0 && "quota" in error && error.quota === true,
            () => evict().pipe(Effect.andThen(upload())),
          ),
        ))
      entries.set(digest, remote.id)
      yield* save()
      // The target is soft. One extra removal lets new uploads catch up after a failed deletion.
      for (let count = 0; count < 2 && entries.size > 100; count++) {
        if (!(yield* Effect.isSuccess(evict()))) break
      }
      // Keep the ID even if indexing takes longer, fails or the check is interrupted.
      const current =
        !found && remote.status === "uploaded" ? yield* read(file).pipe(Effect.andThen(check(remote.id))) : remote
      if (current.status === "error")
        return yield* Effect.fail(
          new Error("North could not index this file. Check My Files and the deployment's file settings."),
        )
      if (current.status !== "processed")
        return yield* Effect.fail(new Error("North is still processing this file. Try reading it again later."))
      return current.id
    })

    for (const file of new Set(selection.reads.values())) {
      const result = yield* resolve(file).pipe(Effect.result)
      if (result._tag === "Success") attached.set(file, result.success)
      else notes.set(file, result.failure.message)
    }
    // Another upload or an indexing check could have outlived any earlier grant.
    for (const file of attached.keys()) {
      if (yield* Effect.isSuccess(read(file))) continue
      attached.delete(file)
      notes.set(file, Diligence.removed)
    }
    return { ids: [...new Set(attached.values())], attached, notes }
  }).pipe(locks.withLock(key))
})
