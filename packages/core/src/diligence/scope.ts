export * as Diligence from "./scope.js"

import { Installation } from "./installation.js"
import fs from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { fileURLToPath } from "node:url"
import { Project } from "@opencode/schema/project"
import type { Session } from "@opencode/schema/session"
import { eq } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { Database } from "../database/database.js"
import { KV } from "../kv.js"
import { KVTable } from "../kv/sql.js"
import { SessionTable } from "../session/sql.js"

// The backend binds its installation before importing the service graph.
export const desktop = Installation.desktop
type DB = Database.Interface["db"]
export type Scope = typeof Project.SavedSelection.Type & { projectId: string; root: string }
const selectionKey = (id: string, root: string) => JSON.stringify(["selection", id, root])
const sessionKey = (id: string) => "selection.session." + id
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

function selected(project: Project.Info, value: KV.Value | undefined) {
  if (value === undefined) return project
  return { ...project, selection: Schema.decodeUnknownSync(Project.SavedSelection)(value) }
}

export const selections = Effect.fn("Scope.selections")(function* (kv: KV.Interface, projects: Project.Info[]) {
  const entries = yield* KV.scanAll(kv, '["selection",')
  const saved = new Map(entries.map(({ key, value }) => [key, value]))
  return projects.map((project) => selected(project, saved.get(selectionKey(project.id, project.canonical))))
})

export const update = Effect.fn("Scope.update")(function* (
  kv: KV.Interface,
  project: Project.Info,
  input: Project.UpdateInput["selection"],
  liveAccessExpansion: boolean,
) {
  const key = selectionKey(project.id, project.canonical)
  const saved = selected(project, yield* kv.get(key))
  if (
    !input ||
    (isDeepStrictEqual(input.folders.toSorted(), saved.selection?.folders.toSorted() ?? []) &&
      isDeepStrictEqual(input.files.toSorted(), saved.selection?.files.toSorted() ?? []))
  )
    return saved
  // Live expansion lets existing readers resolve added grants. Removing any grant
  // always retires the binding, including an edit that also adds other grants.
  const removed =
    saved.selection?.folders.some((name) => !input.folders.includes(name)) ||
    saved.selection?.files.some((name) => !input.files.includes(name))
  const revision = removed || !liveAccessExpansion ? crypto.randomUUID() : (saved.selection?.revision ?? key)
  const value = { folders: [...input.folders], files: [...input.files], revision }
  yield* kv.set(key, value)
  return { ...project, selection: value }
})

const current = Effect.fn("Scope.current")(function* (db: DB, projectId: string, root: string) {
  const key = selectionKey(projectId, root)
  const value = projectId.startsWith("scratch-") || projectId === Project.ID.global ? undefined : yield* get(db, key)
  const selected =
    value === undefined
      ? { folders: [], files: [], revision: key }
      : Schema.decodeUnknownSync(Project.SavedSelection)(value)
  // Even a restored copy of an older DB must not rebind old chats or pre-setup queues.
  const installation = Installation.current()
  const revision = installation
    ? JSON.stringify([installation.id, installation.connection?.credentialID, selected.revision])
    : selected.revision
  return { projectId, root, ...selected, revision }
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

export const scopeFor = Effect.fn("Scope.scopeFor")(function* (db: DB, id: Session.ID) {
  const row = yield* db
    .select({ projectId: SessionTable.project_id, root: SessionTable.directory, workspace: SessionTable.workspace_id })
    .from(SessionTable)
    .where(eq(SessionTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (!row || row.workspace) return
  const scope = yield* current(db, row.projectId, row.root)
  if ((yield* get(db, sessionKey(id))) === scope.revision) return scope
})

export const check = (db: DB, id: Session.ID) =>
  scopeFor(db, id).pipe(Effect.flatMap((scope) => (scope ? Effect.succeed(scope) : Effect.interrupt)))

// The session binding is immutable. During streaming only the saved revision can change.
export const isCurrent = (db: DB, scope: Scope) =>
  current(db, scope.projectId, scope.root).pipe(Effect.map((latest) => latest.revision === scope.revision))

export const allowedRoots = (scope: Scope) => scope.folders.map((name) => path.join(scope.root, name))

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
    (await fs.realpath(absolute)) !== absolute
  )
    throw new Error("Outside selection")
  return absolute
}

export async function attachment(scope: Scope, uri: string) {
  return resolveRead(scope, fileURLToPath(uri), "file")
}

export async function targets(scope: Scope, input: string) {
  const root = path.resolve(scope.root, input)
  const candidates =
    root === scope.root ? [...allowedRoots(scope), ...scope.files.map((name) => path.join(root, name))] : [root]
  const checked = await Promise.all(
    candidates.map(async (candidate) => {
      const file = await resolveRead(scope, candidate).catch(() => undefined)
      if (file) return { absolute: file, directory: (await fs.stat(file)).isDirectory() }
    }),
  )
  return checked.filter((item) => item !== undefined)
}

// rg always includes explicit file arguments, even if they do not match its --glob.
export async function searchTargets(scope: Scope, input: string, pattern?: string, hidden = true) {
  const checked = await targets(scope, input)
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

export const toolNames = ["read", "glob", "grep", "question", "subagent"] as const

export function tools(scope: Scope, reviewer: boolean) {
  const selected = scope.files.length + scope.folders.length > 0
  return new Set<string>(
    toolNames.filter((name) => {
      if (name === "question") return !reviewer
      if (name === "subagent") return selected && !reviewer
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
