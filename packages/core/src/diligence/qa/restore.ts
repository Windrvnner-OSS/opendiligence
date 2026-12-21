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
  // A crash after COMMIT may precede cleanup. Keep just the old private
  // filename and hash for an idempotent retry, never an undo history.
  const prior = Option.getOrUndefined(decode(previous))
  yield* kv.set(key, {
    ...saved,
    ...(prior && !prior.created && { previous: { backup: prior.backup, hash: prior.hash } }),
  })
  return { ...saved, previous, projectID: yield* mapHeadings(kv, scope, saved, true), status: "saved" as const }
})

// Under the same immediate transaction as the grant check. Only observe
// the destination. In particular, never finish a rename on behalf of a user.
export const reconcile = Effect.fn("WorkbookRestore.reconcile")(function* (
  kv: KV.Interface,
  scope: Diligence.Scope,
  session: Session.ID,
  data: string,
) {
  const key = WorkbookFiles.backupKey(scope)
  const saved = Option.getOrUndefined(decode(yield* kv.get(key)))
  if (!saved || saved.session !== session || saved.binding !== scope.qa?.revision) return
  if (saved.before === undefined) {
    if (!saved.headings?.length || !WorkbookFiles.undone(scope, saved))
      return { ...saved, status: saved.created ? ("created" as const) : ("saved" as const) }
    // Restore stopped after it put the file back.
    yield* kv.remove(key)
    const projectID = yield* mapHeadings(kv, scope, saved, false)
    return { ...saved, status: "original" as const, previous: saved, projectID }
  }
  const status = WorkbookFiles.outcome(scope, { ...saved, before: saved.before }, data)
  if (status === "saved" || status === "created") return yield* finish(kv, scope, saved)
  const { previous, ...attempt } = saved
  if (status === "uncertain") return { ...attempt, status, previous: undefined }
  if (previous === undefined) yield* kv.remove(key)
  else yield* kv.set(key, previous)
  return { ...attempt, status, previous: attempt }
})

// Run only after the database transaction commits. A rollback must leave
// the previous recovery copy available to its still-current record.
export const retire = Effect.fn("WorkbookRestore.retire")(function* (data: string, previous: unknown) {
  if (previous !== undefined && !WorkbookFiles.discard(data, previous))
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
  const settle = Effect.fnUntraced(function* (sessionID: Session.ID) {
    const scope = yield* Diligence.scopeFor(db, sessionID, "chat")
    if (!scope) return
    const result = yield* reconcile(kv, scope, sessionID, global.data)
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
            : "Could not confirm whether the workbook was saved. Check the current file before making another change. Nothing was replayed.",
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
  for (const { value } of yield* KV.scanAll(kv, '["qa.lastSave",')) {
    const saved = Option.getOrUndefined(decode(value))
    if (!saved || !Schema.is(Session.ID)(saved.session)) continue
    const id = saved.session
    if (saved.before === undefined && !claimed.has(id)) {
      yield* retire(global.data, saved.previous)
      if (!saved.headings?.length) continue
    }
    const result = yield* db.transaction(() => settle(id), { behavior: "immediate" }).pipe(Effect.orDie)
    yield* committed(result)
  }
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
    const initial = yield* Diligence.scopeFor(db, session, "chat")
    if (!initial?.qa || initial.qa.create) return "stale" as const
    const file = path.join(initial.root, initial.qa.file)
    const request = { sessionID: session, agent: Agent.defaultID }
    let restored = false
    return yield* Effect.gen(function* () {
      const target = yield* access.resolve({ path: file, kind: "file" })
      if (target.absolute !== file || target.environment.id !== Environment.localID || target.externalDirectory)
        return "unavailable" as const
      // The banker just chose Restore. Respect current denials without
      // prompting again or giving the model a reusable grant.
      yield* permission.assertNotDenied({ ...request, action: "read", resources: [target.resource] })
      yield* permission.assertNotDenied({ ...request, action: "qa_write", resources: [initial.qa!.file] })
      const outcome = yield* db.transaction(
        () =>
          Effect.gen(function* () {
            const row = yield* db
              .select({ archived: SessionTable.time_archived, parent: SessionTable.parent_id })
              .from(SessionTable)
              .where(eq(SessionTable.id, session))
              .get()
              .pipe(Effect.orDie)
            if (!row || row.archived || row.parent) return { status: "stale" as const }
            const scope = yield* Diligence.scopeFor(db, session, "chat")
            if (
              !scope?.qa ||
              scope.qa.create ||
              scope.qa.revision !== initial.qa?.revision ||
              scope.root !== initial.root ||
              Installation.active()?.state !== "locked"
            )
              return { status: "stale" as const }
            const saved = Option.getOrUndefined(decode(yield* kv.get(WorkbookFiles.backupKey(scope))))
            if (
              !saved ||
              saved.id !== id ||
              saved.session !== session ||
              saved.binding !== scope.qa.revision ||
              saved.file !== scope.qa.file
            )
              return { status: "stale" as const }
            const status = WorkbookFiles.restore(scope, saved, global.data)
            if (status !== "restored") return { status }
            restored = true
            yield* kv.remove(WorkbookFiles.backupKey(scope))
            return { status, previous: saved, projectID: yield* mapHeadings(kv, scope, saved, false) }
          }),
        { behavior: "immediate" },
      )
      yield* committed(outcome)
      return outcome.status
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
