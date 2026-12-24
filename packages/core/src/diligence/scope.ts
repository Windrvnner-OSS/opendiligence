export * as Diligence from "./scope.js"

import { WorkbookFiles } from "./qa/files.js"
import { Workbook } from "./qa/log.js"
import { Installation } from "./installation.js"
import fs from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { fileURLToPath } from "node:url"
import { Project } from "@opencode/schema/project"
import { comparablePathKey } from "@opencode/util/path"
import type { Session } from "@opencode/schema/session"
import { and, eq, inArray, isNull, like, or, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { Database } from "../database/database.js"
import { KV } from "../kv.js"
import { KVTable } from "../kv/sql.js"
import { SessionTable } from "../session/sql.js"

// The backend binds its installation before importing the service graph.
export const desktop = Installation.desktop
type DB = Database.Interface["db"]
type StoredSelection = typeof Project.StoredSelection.Type
export type Scope = StoredSelection & { projectId: string; root: string }
export const selectionKey = (id: string, root: string) => JSON.stringify(["selection", id, root])
const sessionPrefix = "selection.session."
const sessionKey = (id: string) => sessionPrefix + id
// A lead whose deal lost a file. Its old work stays fenced until it has ended, then Reopen lifts this.
const paused = (revision: string) => "paused:" + revision

// Never transfer a conversation across installations, logins or initial setup.
function installedRevision(revision: string) {
  const installation = Installation.current()
  return installation ? JSON.stringify([installation.id, installation.connection?.credentialID, revision]) : revision
}

const get = (db: DB, key: string) =>
  db
    .select()
    .from(KVTable)
    .where(eq(KVTable.key, key))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.value),
    )

const decodeSelection = Schema.decodeUnknownSync(Project.StoredSelection)
const storedSelection = (value: KV.Value | undefined) => (value === undefined ? undefined : decodeSelection(value))

function selected(project: Project.Info, value: StoredSelection | undefined): Project.Info {
  if (value === undefined) return project
  const { qa, ...selection } = value
  return { ...project, selection: { ...selection, ...(qa && { experimental: { qa } }) } }
}

export const selections = Effect.fn("Scope.selections")(function* (kv: KV.Interface, projects: Project.Info[]) {
  const entries = yield* KV.scanAll(kv, '["selection",')
  const saved = new Map(entries.map(({ key, value }) => [key, value]))
  return projects.map((project) =>
    selected(project, storedSelection(saved.get(selectionKey(project.id, project.canonical)))),
  )
})

export const update = Effect.fn("Scope.update")(function* (
  kv: KV.Interface,
  project: Project.Info,
  input: Project.UpdateInput["selection"],
  db: DB,
) {
  const key = selectionKey(project.id, project.canonical)
  const old = storedSelection(yield* kv.get(key))
  const saved = selected(project, old)
  if (!input) return { project: saved }
  const same =
    isDeepStrictEqual(input.folders.toSorted(), old?.folders.toSorted() ?? []) &&
    isDeepStrictEqual(input.files.toSorted(), old?.files.toSorted() ?? [])
  const proposed = input.experimental?.qa
  const log = proposed === undefined ? old?.qa : proposed
  const qa =
    log && Workbook.allowedName(log.sheet) && WorkbookFiles.inAccess(input, log.file, log.create)
      ? revised(old?.qa, log)
      : undefined
  if (same && isDeepStrictEqual(qa, old?.qa)) return { project: saved }
  // A log-only change does not change read access.
  const removed =
    old?.folders.some((name) => !input.folders.includes(name)) || old?.files.some((name) => !input.files.includes(name))
  const revision = removed ? crypto.randomUUID() : (old?.revision ?? key)
  const value = { folders: [...input.folders], files: [...input.files], revision, ...(qa && { qa }) }
  yield* kv.set(key, value)
  // A withdrawn grant invalidates every old execution immediately, including
  // orphaned restart claims. Reopen moves each lead to the new selection once that work has ended.
  if (desktop && removed && old) yield* pause(db, project, installedRevision(old.revision), installedRevision(revision))
  const next = selected(project, value)
  // Keep Restore across unrelated source changes. Only removing or
  // rebinding the log retires its private copy after commit.
  if (old?.qa?.revision !== qa?.revision) {
    const backupKey = WorkbookFiles.backupKey({ projectId: project.id, root: project.canonical })
    const previous = yield* kv.get(backupKey)
    if (previous !== undefined) yield* kv.remove(backupKey)
    return { project: next, previous }
  }
  return { project: next }
})

/** Lets a project's leads bound to one selection continue with another, once their old work has ended. */
export const pause = (
  db: DB,
  project: { readonly id: Project.ID; readonly canonical: string },
  prior: string,
  next: string,
) => {
  const leads = db
    .select({ key: sql<string>`${sessionPrefix} || ${SessionTable.id}` })
    .from(SessionTable)
    .where(
      and(
        eq(SessionTable.project_id, project.id),
        eq(SessionTable.directory, project.canonical),
        isNull(SessionTable.workspace_id),
        isNull(SessionTable.parent_id),
      ),
    )
  return db
    .update(KVTable)
    .set({ value: paused(next) })
    .where(and(inArray(KVTable.key, leads), or(eq(KVTable.value, prior), eq(KVTable.value, paused(prior)))))
    .run()
    .pipe(Effect.orDie)
}

/** The leads that still have to move to their deal's current selection, in one project or all. */
export const waiting = (db: DB, project?: { readonly id: Project.ID; readonly canonical: string }) =>
  db
    .select({ id: SessionTable.id })
    .from(SessionTable)
    .innerJoin(KVTable, eq(KVTable.key, sql`${sessionPrefix} || ${SessionTable.id}`))
    .where(
      and(
        // The stored value is JSON, so it starts with a quote.
        like(sql`${KVTable.value}`, `"${paused("")}%`),
        project && and(eq(SessionTable.project_id, project.id), eq(SessionTable.directory, project.canonical)),
      ),
    )
    .all()
    .pipe(Effect.orDie)

type Log = NonNullable<NonNullable<NonNullable<Project.UpdateInput["selection"]>["experimental"]>["qa"]>

// The same log keeps its revision, because Restore finds its backup by it, and its column map if none is sent.
const revised = (old: StoredSelection["qa"], log: Log) =>
  old && old.file === log.file && old.sheet === log.sheet && old.create === log.create
    ? { ...old, ...log }
    : { ...log, revision: crypto.randomUUID() }

export const current = Effect.fn("Scope.current")(function* (db: DB, projectId: string, root: string) {
  const key = selectionKey(projectId, root)
  const value = projectId.startsWith("scratch-") || projectId === Project.ID.global ? undefined : yield* get(db, key)
  const selected = storedSelection(value) ?? { folders: [], files: [], revision: key }
  return { projectId, root, ...selected, revision: installedRevision(selected.revision) }
})

// A conversation, its queued work and restored children share one binding across additions.
export const bind = Effect.fn("Scope.bind")(function* (
  db: DB,
  id: Session.ID,
  projectId: string,
  root: string,
  parent?: Session.ID,
) {
  const scope = yield* current(db, projectId, root)
  if (parent && (yield* get(db, sessionKey(parent))) !== scope.revision) return yield* Effect.interrupt
  yield* db
    .insert(KVTable)
    .values({ key: sessionKey(id), value: scope.revision })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

// Work needs the chat's own selection. What the user does in a chat ("chat") also works while old work still ends.
export const scopeFor = Effect.fn("Scope.scopeFor")(function* (db: DB, id: Session.ID, purpose?: "chat") {
  const row = yield* db
    .select({ projectId: SessionTable.project_id, root: SessionTable.directory, workspace: SessionTable.workspace_id })
    .from(SessionTable)
    .where(eq(SessionTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (!row || row.workspace) return
  const scope = yield* current(db, row.projectId, row.root)
  const binding = yield* get(db, sessionKey(id))
  if (binding === scope.revision || (purpose === "chat" && binding === paused(scope.revision))) return scope
})

export const reopen = (db: DB, id: Session.ID, scope: Scope) =>
  db
    .update(KVTable)
    .set({ value: scope.revision })
    .where(and(eq(KVTable.key, sessionKey(id)), eq(KVTable.value, paused(scope.revision))))
    .run()
    .pipe(Effect.orDie, Effect.asVoid)

export const check = (db: DB, id: Session.ID) =>
  scopeFor(db, id).pipe(Effect.flatMap((scope) => (scope ? Effect.succeed(scope) : Effect.interrupt)))

// Compare the operation’s original revision even after the chat has been reopened.
export const isCurrent = (db: DB, scope: Scope) =>
  current(db, scope.projectId, scope.root).pipe(Effect.map((latest) => latest.revision === scope.revision))

export const requireCurrent = (db: DB, scope: Scope) =>
  isCurrent(db, scope).pipe(Effect.flatMap((ok) => (ok ? Effect.void : Effect.interrupt)))

export const allowedRoots = (scope: Scope) => scope.folders.map((name) => path.join(scope.root, name))

/** Whether the selection covers a path, without looking at the disk. */
export function selects(scope: Scope, input: string) {
  const relative = path.relative(scope.root, path.resolve(scope.root, input))
  return scope.files.includes(relative) || scope.folders.includes(relative.split(path.sep)[0]!)
}

export async function resolveRead(scope: Scope, input: string, kind?: "file") {
  const absolute = path.resolve(scope.root, input)
  const relative = path.relative(scope.root, absolute)
  const [first] = relative.split(path.sep)
  const folder = scope.folders.includes(first!)
  if (!folder && !scope.files.includes(relative)) throw new Error("Outside selection")
  if (!relative || first === ".." || path.isAbsolute(relative)) throw new Error("Outside selection")
  const stat = await fs.lstat(absolute)
  if (
    !(stat.isFile() || (kind !== "file" && stat.isDirectory())) ||
    (first === relative && stat.isDirectory() !== folder) ||
    // Windows keeps a project root's typed casing (FSUtil resolve), while realpath returns the disk's.
    comparablePathKey(await fs.realpath(absolute)) !== comparablePathKey(absolute)
  )
    throw new Error("Outside selection")
  return absolute
}

export async function attachment(scope: Scope, uri: string) {
  return resolveRead(scope, fileURLToPath(uri), "file")
}

// Adds what can't be reached to `missing`, such as a folder on a network drive that is offline.
export async function targets(scope: Scope, input: string, missing: string[] = []) {
  const root = path.resolve(scope.root, input)
  const candidates =
    root === scope.root ? [...allowedRoots(scope), ...scope.files.map((name) => path.join(root, name))] : [root]
  const checked = await Promise.all(
    candidates.map(async (candidate) => {
      const file = await resolveRead(scope, candidate).catch(() => undefined)
      const info = file && (await fs.stat(file).catch(() => undefined))
      if (info) return { absolute: file, directory: info.isDirectory() }
      missing.push(path.relative(scope.root, candidate))
    }),
  )
  return checked.filter((item) => item !== undefined)
}

// rg always includes explicit file arguments, even if they do not match its --glob.
export async function searchTargets(
  scope: Scope,
  input: string,
  pattern?: string,
  hidden = true,
  missing: string[] = [],
) {
  const checked = await targets(scope, input, missing)
  return checked.flatMap(({ absolute, directory }) => {
    const relative = path.relative(scope.root, absolute)
    if (!hidden && relative.split(path.sep).some((part) => part.startsWith("."))) return []
    if (!directory && pattern) {
      const exclude = pattern.startsWith("!")
      const glob = exclude ? pattern.slice(1) : pattern
      const name = glob.includes("/") ? relative : path.basename(relative)
      if (path.matchesGlob(name, glob) === exclude) return []
    }
    return ["." + path.sep + relative]
  })
}

// Save a log from the chat only over the setting its approval was based on.
export const saveLog = Effect.fn("Scope.saveLog")(function* (kv: KV.Interface, scope: Scope, log: Log) {
  const key = selectionKey(scope.projectId, scope.root)
  const value = decodeSelection(yield* kv.get(key))
  if (!isDeepStrictEqual(value.qa, scope.qa)) return yield* Effect.interrupt
  const qa = revised(value.qa, log)
  yield* kv.set(key, { ...value, folders: [...value.folders], files: [...value.files], qa })
  return qa.revision
})

// Select a folder that the app created. The revision stays the same, so open chats continue. So does the
// time: SameDeal keeps the selection that the banker changed last.
export const addFolder = Effect.fn("Scope.addFolder")(function* (db: DB, scope: Scope, name: string) {
  const key = selectionKey(scope.projectId, scope.root)
  const value = decodeSelection(yield* get(db, key))
  const folders = [...new Set([...value.folders, name])]
  yield* db
    .update(KVTable)
    .set({ value: { ...value, folders, files: [...value.files] }, time_updated: sql`${KVTable.time_updated}` })
    .where(eq(KVTable.key, key))
    .run()
    .pipe(Effect.orDie)
  return { ...scope, folders }
})

export const toolNames = [
  "deal_changes",
  "read",
  "glob",
  "grep",
  "question",
  "subagent",
  "qa_inspect",
  "qa_select",
  "qa_propose",
  "qa_write",
  "financial_model",
  "recalculate_workbook",
] as const

export function tools(scope: Scope, reviewer: boolean, workbook = false) {
  const selected = scope.files.length + scope.folders.length > 0
  return new Set<string>(
    toolNames.filter((name) => {
      if (name === "question") return !reviewer
      if (["subagent", "deal_changes", "financial_model", "recalculate_workbook"].includes(name))
        return selected && !reviewer
      if (name === "qa_select") return selected && !reviewer && workbook && !scope.qa
      if (name.startsWith("qa_")) return selected && !reviewer && workbook
      return selected
    }),
  )
}

// Built-ins capture the sidecar database at plugin activation, like FileAccess and Permission.
export const access = Effect.gen(function* () {
  if (!desktop) return
  const db = Option.getOrThrow(yield* Effect.serviceOption(Database.Service)).db
  return (id: Session.ID) => check(db, id)
})
