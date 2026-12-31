export * as NorthFiles from "./north-files.js"

import { Hash } from "@opencode/util/hash"
import { Context, Effect, Option, Schedule, Schema } from "effect"
import { HttpClientRequest } from "effect/http"
import { lookup } from "mime-types"
import fs from "node:fs/promises"
import path from "node:path"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import type { KV } from "../kv.js"
import { redactor, send } from "../plugin/provider/cohere-north-auth.js"
import type { SessionMessage } from "../session/message.js"
import { Installation } from "./installation.js"
import { Diligence } from "./scope.js"

// My Files formats that OpenDiligence can also read. Images stay on the existing vision path.
export const tabular = (file: string) => /\.(csv|tsv|tab|xls|xlsx|xlsm|xltx|xltm)$/i.test(file)
export const supports = (file: string) =>
  tabular(file) || /\.(pdf|docx|pptx|txt|md|html?|jsonl?|xml|ya?ml|org|rst|eml|svg)$/i.test(file)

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
const Uploaded = Schema.Struct({
  id,
  status: Schema.String,
  status_details: Schema.optional(Schema.NullOr(Schema.String)),
})
const deleted = Schema.Struct({ id, deleted: Schema.Literal(true) })
const decode = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ id, digest: Schema.String })))
const locks = KeyedMutex.makeUnsafe<string>()
const missing = (error: Error) => "status" in error && error.status === 404
const invalid = "Invalid North file reply. Check My Files."

// Normal reads and temporary excerpts share file transport and identity checks, but differ in retention.
export function client(baseURL: string, token: string, redact: (message: string) => string) {
  const url = (id: string) => `${baseURL}/v1/files/${encodeURIComponent(id)}`
  const signed = (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.bearerToken(request, token)
  const mismatch = () => new Error(invalid)
  return {
    upload(blob: Blob, ext: string) {
      const form = new FormData()
      form.append("file", blob, `opendiligence-${crypto.randomUUID()}${ext}`)
      return send(
        baseURL,
        signed(HttpClientRequest.bodyFormData(HttpClientRequest.post(baseURL + "/v1/files"), form)),
        {
          operation: "file upload",
          schema: Uploaded,
          invalid,
          redact,
        },
      )
    },
    check(id: string) {
      return send(baseURL, signed(HttpClientRequest.get(url(id))), {
        operation: "file check",
        schema: Uploaded,
        invalid,
        redact,
      }).pipe(Effect.filterOrFail((result) => result.id === id, mismatch))
    },
    remove(id: string) {
      return send(baseURL, signed(HttpClientRequest.delete(url(id))), {
        operation: "file removal",
        schema: deleted,
        invalid,
        redact,
      }).pipe(Effect.filterOrFail((result) => result.id === id, mismatch))
    },
  }
}

// A cached ID has no fresh status. Its first GET shares the same deadline as subsequent checks.
export const ready = <R>(poll: Effect.Effect<typeof Uploaded.Type, Error, R>, file?: typeof Uploaded.Type) =>
  (!file || file.status === "uploaded"
    ? poll.pipe(
        Effect.repeat({ schedule: Schedule.spaced("1 second"), until: (current) => current.status !== "uploaded" }),
        Effect.timeoutOrElse({
          duration: "2 minutes",
          orElse: () =>
            file
              ? Effect.succeed(file)
              : Effect.fail(new Error("North file check timed out. Try reading it again later.")),
        }),
      )
    : Effect.succeed(file)
  ).pipe(
    Effect.filterOrFail(
      (current) => ["processed", "uploaded", "error"].includes(current.status),
      () => new Error(invalid),
    ),
  )

// The list contains only IDs returned by our own uploads, in access order. Neither project nor token is its owner.
export const prepare = Effect.fn("North.files")(function* (
  baseURL: string,
  token: string,
  selection: Selection,
  redact = redactor(token),
) {
  const files = client(baseURL, token, redact)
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
      yield* files.remove(oldest[1]).pipe(Effect.catchIf(missing, () => Effect.void))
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
      if (!bytes) return yield* Effect.fail(new Error("Exceeds OpenDiligence’s 100 MB limit for uploading originals."))
      const ext = path.extname(file).toLowerCase()
      const digest = Hash.sha256(bytes) + ext
      const cached = entries.get(digest)
      const poll = (id: string) => read(file).pipe(Effect.andThen(files.check(id)))
      const found = cached
        ? yield* ready(poll(cached)).pipe(Effect.catchIf(missing, () => Effect.undefined))
        : undefined
      if (cached) entries.delete(digest)
      const create = () =>
        read(file).pipe(
          Effect.flatMap(() =>
            files.upload(new Blob([bytes], { type: lookup(ext) || "application/octet-stream" }), ext),
          ),
        )
      const remote =
        found ??
        (yield* create().pipe(
          Effect.catchIf(
            (error) => entries.size > 0 && "quota" in error && error.quota === true,
            () => evict().pipe(Effect.andThen(create())),
          ),
        ))
      entries.set(digest, remote.id)
      yield* save()
      // The target is soft. One extra removal lets new uploads catch up after a failed deletion.
      for (let count = 0; count < 2 && entries.size > 100; count++) {
        if (!(yield* Effect.isSuccess(evict()))) break
      }
      // Keep the ID even if indexing takes longer, fails or the check is interrupted.
      const current = found ?? (yield* ready(poll(remote.id), remote))
      if (current.status === "error")
        return yield* Effect.fail(
          new Error(
            `North could not process this file. ${current.status_details ? redact(current.status_details) + " " : ""}Check My Files and the deployment's file settings.`,
          ),
        )
      if (current.status !== "processed")
        return yield* Effect.fail(new Error("North is still processing this file. Try reading it again later."))
      return current.id
    })

    const paths = new Set(selection.reads.values())
    for (const file of paths) {
      const result = yield* resolve(file).pipe(Effect.result)
      if (result._tag === "Success") attached.set(file, result.success)
      else notes.set(file, result.failure.message)
    }
    // Another upload or an indexing check could have outlived any earlier grant.
    for (const file of paths) {
      if (yield* Effect.isSuccess(read(file))) continue
      attached.delete(file)
      notes.set(file, Diligence.removed)
    }
    return { ids: [...new Set(attached.values())], attached, notes }
  }).pipe(locks.withLock(key))
})
