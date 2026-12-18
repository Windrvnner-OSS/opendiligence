export * as WorkbookRestore from "./restore.js"

import { Global } from "@opencode/util/global"
import type { Session } from "@opencode/schema/session"
import { eq } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import path from "node:path"
import { Agent } from "../../agent.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { SessionTable } from "../../session/sql.js"
import { Database } from "../../database/database.js"
import { FileMutation } from "../../file-mutation.js"
import { KV } from "../../kv.js"
import { Diligence } from "../scope.js"
import { Installation } from "../installation.js"
import { WorkbookEngine } from "./engine.js"
import { WorkbookFiles } from "./files.js"

const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    session: Schema.String,
    revision: Schema.String,
    binding: Schema.String,
    file: Schema.String,
    backup: Schema.String,
    hash: Schema.String,
    stamp: Schema.String,
    parent: Schema.String,
  }),
)

// Kept in the same private database transaction as the approved save. Only
// the opaque save ID and display name go back to the native transcript.
export const remember = Effect.fn("WorkbookRestore.remember")(function* (
  kv: KV.Interface,
  scope: Diligence.Scope,
  session: Session.ID,
  saved: NonNullable<ReturnType<typeof WorkbookFiles.install>>,
) {
  const key = WorkbookFiles.backupKey(scope)
  const previous = yield* kv.get(key)
  const id = crypto.randomUUID()
  const log = scope.qa!
  yield* kv.set(key, { id, session, revision: scope.revision, binding: log.revision, file: log.file, ...saved })
  return { id, file: log.file, previous }
})

// Run only after the database transaction commits. A rollback must leave
// the previous recovery copy available to its still-current record.
export const retire = Effect.fn("WorkbookRestore.retire")(function* (data: string, previous: unknown) {
  if (previous !== undefined && !WorkbookFiles.discard(data, previous))
    yield* Effect.logWarning("Could not discard retired workbook backup")
})

// Native user action only. Never accept a path or a workbook from the client,
// model or transcript. An old button cannot roll back a more recent save.
export const make = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const kv = yield* KV.Service
  const global = yield* Global.Service
  return Effect.fn("WorkbookRestore.run")(function* (session: Session.ID, id: string) {
    if (!Diligence.desktop || !WorkbookEngine.enabled) return "unavailable" as const
    const mutations = yield* FileMutation.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const initial = yield* Diligence.scopeFor(db, session)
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
            const scope = yield* Diligence.scopeFor(db, session)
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
              saved.revision !== scope.revision ||
              saved.binding !== scope.qa.revision ||
              saved.file !== scope.qa.file
            )
              return { status: "stale" as const }
            const status = WorkbookFiles.restore(scope, saved, global.data)
            if (status !== "restored") return { status }
            restored = true
            yield* kv.remove(WorkbookFiles.backupKey(scope))
            return { status, previous: saved }
          }),
        { behavior: "immediate" },
      )
      yield* retire(global.data, outcome.previous)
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
