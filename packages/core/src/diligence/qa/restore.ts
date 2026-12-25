export * as WorkbookRestore from "./restore.js"

import { Global } from "@opencode/util/global"
import { Session } from "@opencode/schema/session"
import { eq } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import path from "node:path"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { SessionEvent } from "../../session/event.js"
import { SessionMessage } from "../../session/message.js"
import { SessionStore } from "../../session/store.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { Project } from "../../project.js"
import { SessionTable } from "../../session/sql.js"
import { Database } from "../../database/database.js"
import { FileMutation } from "../../file-mutation.js"
import { KV } from "../../kv.js"
import { Diligence } from "../scope.js"
import { Installation } from "../installation.js"
import { WorkbookEngine } from "./engine.js"
import { WorkbookFiles } from "./files.js"
import { Workbook } from "./log.js"
import { Template } from "./template.js"

const Saved = Schema.Struct({
  id: Schema.String,
  session: Schema.String,
  // Missing until a log created without a saved setting is finished.
  binding: Schema.optionalKey(Schema.String),
  file: Schema.String,
  backup: Schema.String,
  // Missing for a save made before Restore used the Archive copy.
  archive: Schema.optionalKey(Schema.String),
  hash: Schema.String,
  stamp: Schema.String,
  parent: Schema.String,
  messageID: Schema.optionalKey(Schema.String),
  callID: Schema.optionalKey(Schema.String),
  before: Schema.optionalKey(Schema.String),
  previous: Schema.optionalKey(Schema.Json),
  created: Schema.optionalKey(Schema.Boolean),
  headings: Workbook.Proposal.fields.headings,
})
const decode = Schema.decodeUnknownOption(Saved)

export const unconfirmed =
  "Could not confirm whether the workbook was saved. Check the current file before making another change."

// Recovery is bound to the session and confirmed workbook. Other selected
// sources can change independently. Every use still requires a current grant.
export const begin = Effect.fn("WorkbookRestore.begin")(function* (
  kv: KV.Interface,
  scope: Diligence.Scope,
  call: { sessionID: Session.ID; messageID: string; id: string },
  staged: WorkbookFiles.Prepared,
  headings?: typeof Saved.Type.headings,
) {
  const key = WorkbookFiles.backupKey(scope)
  const previous = yield* kv.get(key)
  const pending = {
    ...staged,
    id: crypto.randomUUID(),
    session: call.sessionID,
    messageID: call.messageID,
    callID: call.id,
    ...(scope.qa && { binding: scope.qa.revision }),
    ...(previous !== undefined && { previous }),
    ...(headings && { headings }),
  }
  yield* kv.set(key, pending)
  return pending
})

// The saved column map gains the headings a save adds. Restore marks every field that names one as not in the sheet.
const mapHeadings = Effect.fnUntraced(function* (
  kv: KV.Interface,
  scope: Diligence.Scope,
  { headings }: typeof Saved.Type,
  added: boolean,
) {
  if (!scope.qa?.columns || !headings?.length) return
  const columns = { ...scope.qa.columns }
  const names = headings.map((key) => Template.columns[key])
  for (const key of Workbook.fields)
    if (added ? headings.includes(key) : names.includes(columns[key] ?? ""))
      columns[key] = added ? Template.columns[key] : null
  yield* Diligence.saveLog(kv, scope, { ...scope.qa, columns })
  return scope.projectId
})

export const finish = Effect.fn("WorkbookRestore.finish")(function* (
  kv: KV.Interface,
  scope: Diligence.Scope,
  pending: typeof Saved.Type,
) {
  const { before, previous, ...saved } = pending
  const key = WorkbookFiles.backupKey(scope)
  if (before === "missing") {
    const binding = yield* Diligence.saveLog(kv, scope, {
      file: saved.file,
      sheet: Template.sheet,
      create: false,
      columns: Template.columns,
    })
    yield* kv.set(key, { ...saved, binding, created: true })
    return { ...saved, previous, projectID: scope.projectId, status: "created" as const }
  }
  yield* kv.set(key, saved)
  return { ...saved, previous, projectID: yield* mapHeadings(kv, scope, saved, true), status: "saved" as const }
})

// For a save that stopped before it touched the workbook: Restore offers the save before it again.
// Withdrawing the log meanwhile has already removed the record, so there is nothing to put back.
export const abandon = Effect.fn("WorkbookRestore.abandon")(function* (
  kv: KV.Interface,
  scope: Diligence.Scope,
  pending: typeof Saved.Type,
) {
  const key = WorkbookFiles.backupKey(scope)
  if (Option.getOrUndefined(decode(yield* kv.get(key)))?.id !== pending.id) return
  if (pending.previous === undefined) yield* kv.remove(key)
  else yield* kv.set(key, pending.previous)
})

const pendingFor = Effect.fnUntraced(function* (kv: KV.Interface, scope: Diligence.Scope, session: Session.ID) {
  const saved = Option.getOrUndefined(decode(yield* kv.get(WorkbookFiles.backupKey(scope))))
  // Neither has a revision while a log created in the chat is saved. A revision names one file.
  if (!saved || saved.session !== session || saved.binding !== scope.qa?.revision) return
  return saved
})

// Reads the destination, so run it outside any database transaction: a slow
// share must not hold the database lock. reconcile applies the result.
export const observe = Effect.fn("WorkbookRestore.observe")(function* (
  kv: KV.Interface,
  scope: Diligence.Scope,
  session: Session.ID,
) {
  const saved = yield* pendingFor(kv, scope, session)
  if (!saved) return
  const before = saved.before
  if (before !== undefined)
    return {
      id: saved.id,
      status: yield* Effect.promise(() => WorkbookFiles.outcome(scope, { ...saved, before })),
    }
  if (!saved.headings?.length) return
  // Every start looks whether an interrupted Restore put the file back, before the app takes requests.
  // A share that doesn't answer can't hold that up. The next start looks again.
  const undone = yield* Effect.promise(() => WorkbookFiles.undone(scope, saved)).pipe(Effect.timeoutOption("5 seconds"))
  if (Option.getOrElse(undone, () => false)) return { id: saved.id, status: "undone" as const }
})

// Under the same immediate transaction as the grant check. Only observe
// the destination. In particular, never finish a rename on behalf of a user.
// A record that changed since it was observed counts as uncertain.
export const reconcile = Effect.fn("WorkbookRestore.reconcile")(function* (
  kv: KV.Interface,
  scope: Diligence.Scope,
  session: Session.ID,
  observed: Effect.Success<ReturnType<typeof observe>>,
) {
  const key = WorkbookFiles.backupKey(scope)
  const saved = yield* pendingFor(kv, scope, session)
  if (!saved) return
  const status = observed?.id === saved.id ? observed.status : "uncertain"
  if (saved.before === undefined) {
    if (status !== "undone") return { ...saved, status: saved.created ? ("created" as const) : ("saved" as const) }
    // Restore stopped after it put the file back.
    yield* kv.remove(key)
    const projectID = yield* mapHeadings(kv, scope, saved, false)
    return { ...saved, status: "original" as const, previous: saved, projectID }
  }
  if (status === "saved" || status === "created") return yield* finish(kv, scope, saved)
  const { previous, ...attempt } = saved
  if (status !== "original") return { ...attempt, status: "uncertain" as const, previous: undefined }
  if (previous === undefined) yield* kv.remove(key)
  else yield* kv.set(key, previous)
  return { ...attempt, status, previous: attempt }
})

// The Archive copy of a save that did not happen would only pile up, or outlive the access that allowed it.
export const forget = Effect.fn("WorkbookRestore.forget")(function* (
  scope: Diligence.Scope,
  saved: Parameters<typeof WorkbookFiles.forget>[1],
) {
  if (!(yield* Effect.promise(() => WorkbookFiles.forget(scope, saved))))
    yield* Effect.logWarning("Could not remove the Archive copy of an unfinished workbook save")
})

// Only a save made before Restore used the Archive copy has a private one to discard.
// Run only after the database transaction commits. A rollback must leave
// the previous recovery copy available to its still-current record.
export const retire = Effect.fn("WorkbookRestore.retire")(function* (data: string, previous: unknown) {
  if (previous !== undefined && !(yield* Effect.promise(() => WorkbookFiles.discard(data, previous))))
    yield* Effect.logWarning("Could not discard retired workbook backup")
})

// Only announce a committed new log or column map. Read the current selection so a later
// access change cannot be replaced by an older snapshot from the proposal.
export const afterCommit = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const kv = yield* KV.Service
  const bus = yield* Bus.Service
  const global = yield* Global.Service
  return Effect.fn("WorkbookRestore.afterCommit")(function* (result?: { previous?: unknown; projectID?: string }) {
    yield* retire(global.data, result?.previous)
    if (result?.projectID)
      yield* Project.publishSelection(db, kv, bus, result.projectID).pipe(
        Effect.ignoreCause({ log: "Warn", message: "Could not refresh the project after workbook creation" }),
      )
  })
})

// Use the original running tool part so Rune can offer the usual Restore
// button. Close the interrupted turn without asking a model to repeat it.
export const recover = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const kv = yield* KV.Service
  const global = yield* Global.Service
  const bus = yield* Bus.Service
  const store = yield* SessionStore.Service
  const committed = yield* afterCommit
  const claimed = new Set(yield* store.listSuspended())
  // A failed database commit may leave a pending save even when the turn
  // itself finished. Repair that binding without reopening the conversation.
  const settle = Effect.fnUntraced(function* (sessionID: Session.ID, observed: Parameters<typeof reconcile>[3]) {
    const scope = yield* Diligence.scopeFor(db, sessionID)
    if (!scope) return
    const result = yield* reconcile(kv, scope, sessionID, observed)
    if (!result?.messageID || !result.callID || !claimed.has(sessionID)) return result
    const record = yield* store.message(SessionMessage.ID.make(result.messageID))
    if (record?.sessionID !== sessionID || record.message.type !== "assistant") return result
    const step = record.message
    const part = step.content.find((part) => part.type === "tool" && part.id === result.callID)
    if (part?.type !== "tool" || part.name !== "qa_write" || part.state.status !== "running") return result
    const tool = { sessionID, assistantMessageID: step.id, id: part.id, executed: part.executed === true }
    const release = { commit: (seq: number) => store.release(sessionID, seq) }
    if (result.status === "original" || result.status === "uncertain") {
      const error = {
        type: "workbook",
        message:
          result.status === "original"
            ? result.before === "missing"
              ? "Saving was interrupted. The Q&A log was not created."
              : "Saving was interrupted. The original workbook is unchanged."
            : unconfirmed + " Nothing was replayed.",
      }
      yield* bus.publishAll([
        [SessionEvent.Tool.Failed, { ...tool, error }],
        [SessionEvent.Execution.Failed, { sessionID, error }, release],
      ])
    } else {
      const text = "The workbook was saved before the interruption. No edit was repeated."
      const notice = {
        sessionID,
        assistantMessageID: step.id,
        ordinal: step.content.filter((part) => part.type === "text").length,
      }
      yield* bus.publishAll([
        [
          SessionEvent.Tool.Success,
          {
            ...tool,
            content: [{ type: "text", text }],
            ...(result.status === "saved" && { metadata: { restore: { id: result.id, file: result.file } } }),
          },
        ],
        [SessionEvent.Text.Started, notice],
        [SessionEvent.Text.Ended, { ...notice, text }],
        [SessionEvent.Execution.Interrupted, { sessionID, reason: "user" }, release],
      ])
    }
    return result
  })
  const begun = new Set<unknown>()
  for (const { value } of yield* KV.scanAll(kv, '["qa.lastSave",')) {
    const saved = Option.getOrUndefined(decode(value))
    if (!saved || !Schema.is(Session.ID)(saved.session)) continue
    begun.add(saved.callID)
    const id = saved.session
    if (saved.before === undefined && !claimed.has(id)) {
      yield* retire(global.data, saved.previous)
      if (!saved.headings?.length) continue
    }
    // Observe the workbook before the transaction so a slow share never holds the database lock.
    const scope = yield* Diligence.scopeFor(db, id)
    const observed = scope && (yield* observe(kv, scope, id))
    const result = yield* db.transaction(() => settle(id, observed), { behavior: "immediate" }).pipe(Effect.orDie)
    yield* committed(result)
    // Without `before`, the save did happen and Restore put the file back, so its copy stays.
    if (scope && result?.status === "original" && result.before !== undefined) yield* forget(scope, result)
  }
  // A draft lives only in memory. Say that it is gone rather than let the model continue without it.
  for (const sessionID of yield* store.listSuspended()) {
    const [step] = yield* store.messages({ sessionID, order: "desc", limit: 1 }).pipe(Effect.orElseSucceed(() => []))
    if (step?.type !== "assistant") continue
    const part = step.content.find((part) => part.type === "tool" && part.name === "qa_write")
    if (part?.type !== "tool" || begun.has(part.id)) continue
    // A shutdown has already settled the call. A crash left it running.
    const settled = part.state.status === "error" && part.state.error.type === "aborted"
    if (!settled && part.state.status !== "running") continue
    const error = {
      type: "workbook",
      message: "The app closed before this Q&A draft was saved, so the draft is lost. Ask for it again.",
    }
    const failed = { sessionID, assistantMessageID: step.id, id: part.id, executed: part.executed === true, error }
    const notice = {
      sessionID,
      assistantMessageID: step.id,
      ordinal: step.content.filter((part) => part.type === "text").length,
    }
    if (!settled) yield* bus.publish(SessionEvent.Tool.Failed, failed)
    yield* bus.publishAll([
      [SessionEvent.Text.Started, notice],
      [SessionEvent.Text.Ended, { ...notice, text: error.message }],
      [SessionEvent.Execution.Failed, { sessionID, error }, { commit: (seq: number) => store.release(sessionID, seq) }],
    ])
  }
  yield* sweep(kv, global.data).pipe(
    Effect.ignoreCause({ log: "Warn", message: "Could not remove unused workbook backups" }),
  )
})

// A copy that could not be removed when its save was replaced, undone or withdrawn has no record left.
// List the copies first: a save is recorded before its copy is written, so a new one is never taken for unused.
const sweep = Effect.fnUntraced(function* (kv: KV.Interface, data: string) {
  const copies = yield* Effect.promise(() => WorkbookFiles.backups(data))
  if (!copies.length) return
  // Search the whole records, so a copy stays even if this version can't read the record that names it.
  const records = JSON.stringify(yield* KV.scanAll(kv, '["qa.lastSave",'))
  const unused = copies.filter((name) => !records.includes(name))
  yield* Effect.promise(() => Promise.all(unused.map((name) => WorkbookFiles.removeBackup(data, name))))
})

// Native user action only. Never accept a path or a workbook from the client,
// model or transcript. An old button cannot roll back a more recent save.
export const make = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const kv = yield* KV.Service
  const global = yield* Global.Service
  const committed = yield* afterCommit
  return Effect.fn("WorkbookRestore.run")(function* (session: Session.ID, id: string) {
    if (!Diligence.desktop || !WorkbookEngine.enabled) return "unavailable" as const
    const mutations = yield* FileMutation.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const initial = yield* Diligence.scopeFor(db, session)
    if (!initial?.qa || initial.qa.create) return "stale" as const
    const file = path.join(initial.root, initial.qa.file)
    const request = { sessionID: session, agent: Agent.defaultID }
    const current = Effect.fnUntraced(function* () {
      const row = yield* db
        .select({ archived: SessionTable.time_archived, parent: SessionTable.parent_id })
        .from(SessionTable)
        .where(eq(SessionTable.id, session))
        .get()
        .pipe(Effect.orDie)
      if (!row || row.archived || row.parent) return
      const scope = yield* Diligence.scopeFor(db, session)
      if (
        !scope?.qa ||
        scope.qa.create ||
        scope.qa.revision !== initial.qa?.revision ||
        scope.root !== initial.root ||
        Installation.active()?.state !== "locked"
      )
        return
      const saved = Option.getOrUndefined(decode(yield* kv.get(WorkbookFiles.backupKey(scope))))
      if (
        !saved ||
        saved.id !== id ||
        saved.session !== session ||
        saved.binding !== scope.qa.revision ||
        saved.file !== scope.qa.file
      )
        return
      return { scope, saved }
    })
    let restored = false
    // The app may give up on a slow share and close the request. What was started still finishes, so
    // no staged copy stays behind and the record matches the workbook.
    const replace = Effect.gen(function* () {
      const before = yield* current()
      if (!before) return "stale" as const
      // Read the Archive copy and stage it before the transaction, so a slow
      // share never holds the database lock. Inside it, only checks and the rename.
      const staged = yield* Effect.promise(() => WorkbookFiles.stageRestore(before.scope, before.saved, global.data))
      if (staged.status !== "staged") return staged.status
      const finish = Effect.fnUntraced(function* (now: typeof before) {
        restored = true
        yield* kv.remove(WorkbookFiles.backupKey(now.scope))
        const projectID = yield* mapHeadings(kv, now.scope, now.saved, false)
        return { status: "restored" as const, previous: now.saved, projectID }
      })
      const outcome = yield* db
        .transaction(
          () =>
            Effect.gen(function* () {
              const now = yield* current()
              if (!now) return { status: "stale" as const }
              const status = yield* Effect.promise(() => WorkbookFiles.finishRestore(now.scope, staged))
              return status === "restored" ? yield* finish(now) : { status }
            }),
          { behavior: "immediate" },
        )
        .pipe(Effect.ensuring(Effect.promise(() => WorkbookFiles.releaseRestore(staged))))
      if (outcome.status === "restored") yield* committed(outcome)
      if (outcome.status !== "uncertain") return outcome.status
      // A share can lose the reply to a rename it carried out. Look again, outside the transaction.
      const found = yield* Effect.promise(() => WorkbookFiles.outcome(before.scope, staged.prepared))
      if (found === "original") return "unchanged" as const
      if (found !== "saved") return "uncertain" as const
      restored = true
      const settled = yield* db.transaction(
        () => Effect.flatMap(current(), (now) => (now ? finish(now) : Effect.undefined)),
        { behavior: "immediate" },
      )
      yield* committed(settled)
      return "restored" as const
    }).pipe(Effect.uninterruptible)
    return yield* Effect.gen(function* () {
      const target = yield* access.resolve({ path: file, kind: "file" })
      if (target.absolute !== file || target.environment.id !== Environment.localID || target.externalDirectory)
        return "unavailable" as const
      // The banker just chose Restore. Respect current denials without
      // prompting again or giving the model a reusable grant.
      yield* permission.assertNotDenied({ ...request, action: "read", resources: [target.resource] })
      yield* permission.assertNotDenied({ ...request, action: "qa_write", resources: [initial.qa!.file] })
      return yield* replace
    }).pipe(
      mutations.withLock([file]),
      Effect.catch(() =>
        restored
          ? Effect.logWarning("Workbook bytes were restored, but recovery metadata could not be committed").pipe(
              Effect.as("restored" as const),
            )
          : Effect.succeed("unavailable" as const),
      ),
    )
  })
})
