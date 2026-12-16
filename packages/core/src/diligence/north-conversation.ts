export * as NorthConversation from "./north-conversation.js"

import { AIError } from "@opencode/ai/effect"
import type { Session } from "@opencode/schema/session"
import { and, asc, eq, gt, lt, ne } from "drizzle-orm"
import { Context, Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import { KVTable } from "../kv/sql.js"
import { SessionHistory } from "../session/history.js"
import { SessionMessage } from "../session/message.js"
import { SessionMessageTable } from "../session/sql.js"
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
const ids = Schema.Array(Schema.String)
const State = Schema.Struct({
  owner: Schema.String,
  id: Schema.NullOr(Schema.NonEmptyString),
  inputs: ids,
  skipped: Schema.optional(ids),
  rejected: Schema.optional(ids),
  calls: ids,
  pending: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
})
export type State = typeof State.Type
const decode = Schema.decodeUnknownOption(State)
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

// Rune also commits a rewind when Stop returns an unanswered prompt to the composer.
// Keep an uncertain send locked. Only replace a thread if the rewind removed acknowledged input.
export const rewind = Effect.fn("NorthConversation.rewind")(function* (db: Binding["db"], sessionID: Session.ID) {
  const { saved } = yield* get(db, sessionID)
  const last = saved?.inputs.at(-1)
  if (!last) return
  const table = SessionMessageTable
  const retained = yield* db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.session_id, sessionID), eq(table.id, SessionMessage.ID.make(last))))
    .get()
    .pipe(Effect.orDie)
  if (!retained) yield* release(db, sessionID)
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
  if (!last) return messages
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
        gt(table.seq, seq(last)),
        lt(table.seq, seq(checkpoint.id)),
        ne(table.type, "compaction"),
        ne(table.type, "system"),
      ),
    )
    .orderBy(asc(table.seq))
    .all()
    .pipe(Effect.orDie)
  const tail = yield* SessionHistory.decodeMessageRows(db, rows).pipe(Effect.orDie)
  return [...tail, ...messages.slice(1)]
})

export const open = Effect.fn("NorthConversation.open")(function* (session: Binding, base: string) {
  const { db, sessionID } = session
  const scope = Diligence.desktop ? yield* Diligence.check(db, sessionID) : undefined
  const owner = JSON.stringify([base, session.account, scope?.projectId, scope?.root, scope?.revision])
  const { key, row, saved } = yield* get(db, sessionID)
  if (row && !saved)
    return yield* unsafe(
      "A North request is in progress or its delivery is uncertain. Do not resend it automatically. Start a new chat if needed.",
    )
  if (saved && saved.owner !== owner)
    return yield* unsafe("This North conversation belongs to another connection or project.")

  // Only a scheduled retry may reuse the rejected input and pending tool results.
  const abandoned = !session.retry && saved?.rejected
  const skipped = new Set(saved?.skipped)
  if (abandoned) for (const id of abandoned) skipped.add(id)
  const previous = saved && abandoned ? { ...saved, pending: [] } : saved

  // Claim before sending. A crash, cancellation or ambiguous transport failure must not replay a write on recovery.
  const sending = { attempt: crypto.randomUUID() }
  const start = Effect.gen(function* () {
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
  })
  const claim = and(eq(KVTable.key, key), eq(KVTable.value, sending))
  const rejected = (attempted: string[], retryable: boolean) =>
    db
      .update(KVTable)
      .set({
        value: {
          owner,
          id: previous?.id ?? null,
          calls: previous?.calls ?? [],
          inputs: previous?.inputs ?? [],
          pending: retryable ? (previous?.pending ?? []) : [],
          skipped: retryable ? [...skipped] : [...skipped, ...attempted],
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
  return { previous: previous?.id ? previous : undefined, skipped, start, rejected, save }
})
