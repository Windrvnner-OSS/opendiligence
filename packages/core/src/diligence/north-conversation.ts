export * as NorthConversation from "./north-conversation.js"

import { AIError } from "@opencode/ai/effect"
import type { Session } from "@opencode/schema/session"
import { and, asc, eq, gt, inArray, lt, ne, sql } from "drizzle-orm"
import { Context, Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import { KVTable } from "../kv/sql.js"
import { SessionMessage } from "../session/message.js"
import { SessionMessageTable } from "../session/sql.js"
import { Installation } from "./installation.js"
import { Diligence } from "./scope.js"

interface Binding {
  db: Database.Interface["db"]
  sessionID: Session.ID
  account: string
  allowed: ReadonlySet<string>
  retry?: boolean
}
export const Current = Context.Reference<Binding | undefined>("opendiligence/NorthConversation", {
  defaultValue: () => undefined,
})

const keyFor = (sessionID: Session.ID) => "north.session." + sessionID
const ownerFor = (base: string, account: string, scope?: Diligence.Scope) =>
  JSON.stringify([base, account, scope?.projectId, scope?.root, scope?.revision])
const ids = Schema.Array(Schema.String)
const Sending = Schema.Struct({
  attempt: Schema.String.check(Schema.isUUID()),
  owner: Schema.NonEmptyString,
  skipped: ids,
  calls: ids,
})
const Exclusions = Schema.Struct({
  owner: Schema.String,
  skipped: Schema.optional(ids),
  // Present after interruption. Lists only prompts submitted since then.
  stopped: Schema.optional(ids),
  rejected: Schema.optional(ids),
})
export type Exclusions = typeof Exclusions.Type
const readExclusions = Schema.decodeUnknownOption(Exclusions)
const State = Schema.Struct({
  ...Exclusions.fields,
  id: Schema.NullOr(Schema.NonEmptyString),
  inputs: ids,
  calls: ids,
  pending: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
})
export type State = typeof State.Type
const decode = Schema.decodeUnknownOption(State, { onExcessProperty: "error" })
const readSending = Schema.decodeUnknownOption(Sending, { onExcessProperty: "error" })
const unsafe = (message: string) => new AIError({ reason: new AIError.InvalidRequest({ message }) })

export const release = (db: Binding["db"], sessionID: Session.ID) =>
  db
    .delete(KVTable)
    .where(eq(KVTable.key, keyFor(sessionID)))
    .run()
    .pipe(Effect.orDie)

const get = Effect.fnUntraced(function* (db: Binding["db"], sessionID: Session.ID) {
  const key = keyFor(sessionID)
  const row = yield* db.select().from(KVTable).where(eq(KVTable.key, key)).get().pipe(Effect.orDie)
  return { key, row, saved: row && Option.getOrUndefined(decode(row.value)) }
})

const unbound = (owner: string, skipped: readonly string[]): State => ({
  owner,
  id: null,
  inputs: [],
  skipped,
  calls: [],
  pending: [],
})

// Older failed creates stored the rejected IDs in inputs.
const skippedFor = (saved?: State) => new Set(saved?.skipped ?? (saved?.id ? [] : saved?.inputs))

// Retire only the uncertain binding. A reply already saved before a crash
// keeps its confirmed ID and outstanding results, but also waits for input.
const pause = (db: Binding["db"], key: string, current: typeof Sending.Type | State, stored: Schema.Json = current) => {
  const state = "attempt" in current ? unbound(current.owner, current.skipped) : current
  const value = { ...state, calls: current.calls, stopped: [] }
  const write =
    stored === null
      ? db.insert(KVTable).values({ key, value }).onConflictDoNothing()
      : db
          .update(KVTable)
          .set({ value })
          .where(and(eq(KVTable.key, key), eq(KVTable.value, stored)))
  return write.run().pipe(Effect.orDie, Effect.asVoid)
}

// Only the managed server's sweep knows that the previous execution is gone.
// Return the conditional write for its existing terminal event transaction.
export const abandoned = Effect.fn("NorthConversation.abandoned")(function* (db: Binding["db"], sessionID: Session.ID) {
  const { key, row, saved } = yield* get(db, sessionID)
  if (row && !saved) {
    const sending = Option.getOrUndefined(readSending(row.value))
    return sending ? pause(db, key, sending, row.value) : Effect.void
  }

  // Inbox delivery commits before Chat claims the request. Only the unanswered
  // user messages can be stranded here. Queued work is still in the inbox.
  const table = SessionMessageTable
  const boundary = db
    .select({ seq: sql<number>`coalesce(max(${table.seq}), -1)` })
    .from(table)
    .where(and(eq(table.session_id, sessionID), inArray(table.type, ["idle", "assistant"])))
  const delivered = yield* db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.session_id, sessionID), eq(table.type, "user"), gt(table.seq, boundary)))
    .all()
    .pipe(
      Effect.map((rows) => rows.map((row) => row.id)),
      Effect.orDie,
    )
  if (!saved) {
    if (!delivered.length) return
    const connection = Installation.current()?.connection
    const scope = yield* Diligence.scopeFor(db, sessionID)
    if (!scope || connection?.providerID !== "cohere-north") return Effect.void
    const owner = ownerFor(connection.baseURL, connection.credentialID, scope)
    return pause(db, key, unbound(owner, delivered), null)
  }
  // The retry timer died with the execution. A confirmed reply, however, can
  // be saved before Core projects the assistant, so keep its acknowledged inputs.
  const { rejected, ...state } = saved
  const skipped = skippedFor(state)
  for (const id of rejected ?? []) skipped.add(id)
  for (const id of delivered) if (!state.inputs.includes(id)) skipped.add(id)
  return pause(db, key, { ...state, skipped: [...skipped] }, row?.value)
})

// Keep excluded questions out of summaries as well as the Chat request.
export const exclusions = (db: Binding["db"], sessionID: Session.ID) =>
  get(db, sessionID).pipe(
    Effect.map(({ saved, row }) => saved ?? (row && Option.getOrUndefined(readExclusions(row.value)))),
  )

// The projector maps only excluded IDs when copying settled messages into a fork.
export const inherit = (db: Binding["db"], sessionID: Session.ID, owner: string, skipped: string[]) =>
  db
    .insert(KVTable)
    .values({ key: keyFor(sessionID), value: unbound(owner, skipped) })
    .run()
    .pipe(Effect.orDie)

// Only fresh user submissions can restart a stopped chat. Ignore earlier work
// delivered while waiting, without discarding anything still parked in the queue.
export const inbox = Effect.fn("NorthConversation.inbox")(function* (
  db: Binding["db"],
  sessionID: Session.ID,
  id: string,
  event: "submitted" | "delivered",
) {
  const { key, row, saved } = yield* get(db, sessionID)
  if (!row || !saved?.stopped || saved.stopped.includes(id)) return
  const value =
    event === "submitted"
      ? { ...saved, stopped: [...saved.stopped, id] }
      : { ...saved, skipped: [...(saved.skipped ?? []), id] }
  yield* db
    .update(KVTable)
    .set({ value })
    .where(and(eq(KVTable.key, key), eq(KVTable.value, row.value)))
    .run()
    .pipe(Effect.orDie)
})

// Rune also commits a rewind when Stop returns an unanswered prompt to the composer.
// Keep an uncertain send locked. Only replace a thread if the rewind removed acknowledged input.
export const rewind = Effect.fn("NorthConversation.rewind")(function* (db: Binding["db"], sessionID: Session.ID) {
  const { key, saved } = yield* get(db, sessionID)
  if (!saved) return
  const last = saved.inputs.at(-1)
  if (!last) return
  const table = SessionMessageTable
  const retained = yield* db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.session_id, sessionID), eq(table.id, SessionMessage.ID.make(last))))
    .get()
    .pipe(Effect.orDie)
  if (retained) return
  const skipped = [...(saved.skipped ?? []), ...(saved.rejected ?? [])]
  if (!skipped.length) return yield* release(db, sessionID)
  yield* db
    .update(KVTable)
    .set({ value: unbound(saved.owner, skipped) })
    .where(eq(KVTable.key, key))
    .run()
    .pipe(Effect.orDie)
})

// Auto-compaction can happen between delivery (including tool completion) and the
// next request. Recover the unacknowledged suffix, even if Core restarted there.
export const afterCompaction = Effect.fn("NorthConversation.afterCompaction")(function* (
  db: Binding["db"],
  sessionID: Session.ID,
  messages: readonly SessionMessage.Info[],
) {
  const checkpoint = messages[0]
  if (checkpoint?.type !== "compaction") return messages
  const { saved } = yield* get(db, sessionID)
  const last = saved?.inputs.at(-1)
  const fresh = saved?.stopped?.map((id) => SessionMessage.ID.make(id))
  if (!last && !fresh?.length) return messages
  const table = SessionMessageTable
  const seq = (id: string) =>
    db
      .select({ seq: table.seq })
      .from(table)
      .where(and(eq(table.session_id, sessionID), eq(table.id, SessionMessage.ID.make(id))))
  const rows = yield* db
    .select()
    .from(table)
    .where(
      and(
        eq(table.session_id, sessionID),
        last ? gt(table.seq, seq(last)) : inArray(table.id, fresh ?? []),
        lt(table.seq, seq(checkpoint.id)),
        ne(table.type, "compaction"),
        ne(table.type, "system"),
      ),
    )
    .orderBy(asc(table.seq))
    .all()
    .pipe(Effect.orDie)
  const { SessionHistory } = yield* Effect.promise(() => import("../session/history.js"))
  const tail = yield* SessionHistory.decodeMessageRows(db, rows).pipe(Effect.orDie)
  // A replacement needs the summary too. Keep the new prompt verbatim after it.
  return [...(last ? [] : [checkpoint]), ...tail, ...messages.slice(1)]
})

export const open = Effect.fn("NorthConversation.open")(function* (session: Binding, base: string) {
  const { db, sessionID } = session
  const scope = Diligence.desktop ? yield* Diligence.check(db, sessionID) : undefined
  const owner = ownerFor(base, session.account, scope)
  const { key, row, saved } = yield* get(db, sessionID)
  if (row && !saved)
    return yield* unsafe(
      "A North request is in progress or its delivery is uncertain. Do not resend it automatically. Start a new chat if needed.",
    )
  if (saved && saved.owner !== owner)
    return yield* unsafe("This North conversation belongs to another connection or project.")

  // Only a scheduled retry may reuse the rejected input and pending tool results.
  const abandoned = !session.retry && saved?.rejected
  const skipped = skippedFor(saved)
  if (abandoned) for (const id of abandoned) skipped.add(id)
  const previous = saved && abandoned ? { ...saved, pending: [] } : saved

  // Claim before sending. A crash, cancellation or ambiguous transport failure must not replay a write on recovery.
  const start = Effect.fnUntraced(function* (candidate: string[]) {
    // A compacted prefix is rendered as a user message even on a new thread.
    const table = SessionMessageTable
    const checkpoint =
      !previous?.id && candidate.length > 1
        ? yield* db
            .select({ id: table.id })
            .from(table)
            .where(
              and(
                eq(table.session_id, sessionID),
                eq(table.id, SessionMessage.ID.make(candidate[0])),
                eq(table.type, "compaction"),
              ),
            )
            .get()
            .pipe(Effect.orDie)
        : undefined
    const attempted = checkpoint ? candidate.slice(1) : candidate
    // A fork or summary can be created even while a response is missing.
    const sending = {
      attempt: crypto.randomUUID(),
      owner,
      skipped: [...skipped, ...attempted],
      calls: previous?.calls ?? [],
    }
    const claimed = row
      ? yield* db
          .update(KVTable)
          .set({ value: sending })
          .where(and(eq(KVTable.key, key), eq(KVTable.value, row.value)))
          .returning()
          .get()
          .pipe(Effect.orDie)
      : yield* db
          .insert(KVTable)
          .values({ key, value: sending })
          .onConflictDoNothing()
          .returning()
          .get()
          .pipe(Effect.orDie)
    if (!claimed) return yield* unsafe("The North conversation has changed. Check the latest reply.")
    const claim = and(eq(KVTable.key, key), eq(KVTable.value, sending))
    const rejected = (retryable: boolean) =>
      db
        .update(KVTable)
        .set({
          value: {
            owner,
            id: previous?.id ?? null,
            calls: sending.calls,
            inputs: previous?.inputs ?? [],
            pending: retryable ? (previous?.pending ?? []) : [],
            skipped: retryable ? [...skipped] : sending.skipped,
            ...(saved?.stopped ? { stopped: saved.stopped } : {}),
            ...(retryable ? { rejected: attempted } : {}),
          },
        })
        .where(claim)
        .run()
        .pipe(Effect.orDie)
    const save = Effect.fnUntraced(function* (next: Omit<State, "owner">) {
      if (scope) yield* Diligence.check(db, sessionID)
      if (previous?.id && previous.id !== next.id)
        return yield* unsafe("North returned a different conversation. Delivery is uncertain.")
      if (!previous?.id) {
        // A create response must never attach a second chat to an already assigned remote thread.
        const bound = yield* db
          .insert(KVTable)
          .values({ key: JSON.stringify(["north.thread", base, next.id]), value: sessionID })
          .onConflictDoNothing()
          .returning()
          .get()
          .pipe(Effect.orDie)
        if (!bound) return yield* unsafe("North returned an already assigned conversation.")
      }
      const value = { owner, ...(skipped.size && { skipped: [...skipped] }), ...next }
      const saved = yield* db.update(KVTable).set({ value }).where(claim).returning().get().pipe(Effect.orDie)
      if (!saved) return yield* unsafe("This North conversation is no longer current.")
    })
    // A delivered invalid reply must never look like an in-flight send to a later sweep.
    const block = db
      .update(KVTable)
      .set({ value: { owner, skipped: sending.skipped } })
      .where(claim)
      .run()
      .pipe(Effect.orDie, Effect.asVoid)
    return { interrupt: pause(db, key, sending), block, rejected, save }
  })
  return { previous: previous?.id ? previous : undefined, skipped, stopped: saved?.stopped, calls: saved?.calls, start }
})
