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
import { eq, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { Database } from "../database/database.js"
import { KV } from "../kv.js"
import { KVTable } from "../kv/sql.js"
import { SessionTable } from "../session/sql.js"

// The backend binds its installation before importing the service graph.
export const desktop = Installation.desktop
type DB = Database.Interface["db"]
type Selection = NonNullable<ReturnType<typeof storedSelection>>
export type Scope = Selection & { projectId: string; root: string }
export const selectionKey = (id: string, root: string) => JSON.stringify(["selection", id, root])
const sessionKey = (id: string) => "selection.session." + id

// A conversation never continues under another installation or login. Older versions also saved the
// selection's revision here, and put "paused:" in front.
function installed() {
  const installation = Installation.current()
  return installation && JSON.stringify([installation.id, installation.connection?.credentialID])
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
const storedSelection = (value: KV.Value | undefined) => {
  if (value === undefined) return undefined
  const { qa, logs = qa ? [qa] : [], ...selection } = decodeSelection(value)
  return { ...selection, logs }
}

function selected(project: Project.Info, value: Selection | undefined): Project.Info {
  if (value === undefined) return project
  const { logs, web, ...selection } = value
  return {
    ...project,
    selection: {
      ...selection,
      ...((logs.length || web) && { experimental: { ...(logs.length && { qa: logs }), ...(web && { web }) } }),
    },
  }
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
) {
  const key = selectionKey(project.id, project.canonical)
  const old = storedSelection(yield* kv.get(key))
  const saved = selected(project, old)
  if (!input) return { project: saved }
  const same =
    isDeepStrictEqual(input.folders.toSorted(), old?.folders.toSorted() ?? []) &&
    isDeepStrictEqual(input.files.toSorted(), old?.files.toSorted() ?? [])
  const logs = (input.experimental?.qa ?? old?.logs ?? [])
    .filter((log) => Workbook.allowedName(log.sheet) && WorkbookFiles.inAccess(input, log.file, log.create))
    .reduce<SavedLog[]>((logs, log) => withLog(logs, revised(old?.logs ?? [], log)), [])
  const web = input.experimental?.web ?? old?.web ?? false
  if (same && isDeepStrictEqual(logs, old?.logs ?? []) && web === (old?.web ?? false)) return { project: saved }
  // A change to only the logs or web access does not change read access.
  const removed =
    old?.folders.some((name) => !input.folders.includes(name)) || old?.files.some((name) => !input.files.includes(name))
  const revision = removed ? crypto.randomUUID() : (old?.revision ?? key)
  const value = { folders: [...input.folders], files: [...input.files], revision, logs, ...(web && { web }) }
  yield* kv.set(key, value)
  // Keep Restore across unrelated source changes. Only removing or
  // rebinding a log retires its private copy after commit.
  const retired = yield* Effect.forEach(
    (old?.logs ?? []).filter((log) => !logs.some((kept) => kept.revision === log.revision)),
    Effect.fnUntraced(function* (log) {
      const backupKey = WorkbookFiles.backupKey({ projectId: project.id, root: project.canonical }, log.file)
      const saved = yield* kv.get(backupKey)
      // The last save can be of another log in the same workbook.
      if (!Schema.is(Schema.Struct({ binding: Schema.Literal(log.revision) }))(saved)) return []
      yield* kv.remove(backupKey)
      return [saved]
    }),
  )
  return { project: selected(project, value), retired: retired.flat() }
})

export type SavedLog = Selection["logs"][number]
type Log = NonNullable<NonNullable<NonNullable<Project.UpdateInput["selection"]>["experimental"]>["qa"]>[number]

export const sameLog = (a: Log, b: Log) => a.file === b.file && a.sheet === b.sheet

// The same log keeps its revision, because Restore finds its backup by it, and its column map if none is sent.
const revised = (logs: readonly SavedLog[], log: Log) => ({
  ...(logs.find((old) => sameLog(old, log) && old.create === log.create) ?? { revision: crypto.randomUUID() }),
  ...log,
})

// It takes the place of the same log, or of the one that was to be created in its file.
const withLog = (logs: readonly SavedLog[], log: SavedLog) => {
  const place = logs.findIndex((old) => sameLog(old, log) || (old.create && old.file === log.file))
  return place < 0 ? [...logs, log] : logs.with(place, log)
}

export const current = Effect.fn("Scope.current")(function* (db: DB, projectId: string, root: string) {
  const key = selectionKey(projectId, root)
  const value = projectId.startsWith("scratch-") || projectId === Project.ID.global ? undefined : yield* get(db, key)
  return { projectId, root, ...(storedSelection(value) ?? { folders: [], files: [], revision: key, logs: [] }) }
})

const bound = Effect.fnUntraced(function* (db: DB, id: Session.ID) {
  const value = yield* get(db, sessionKey(id))
  const current = installed()
  if (typeof value !== "string" || !current) return value !== undefined
  return value.replace(/^paused:/, "").startsWith(current.slice(0, -1))
})

export const bind = Effect.fn("Scope.bind")(function* (db: DB, id: Session.ID, parent?: Session.ID) {
  if (parent && !(yield* bound(db, parent))) return yield* Effect.interrupt
  yield* db
    .insert(KVTable)
    .values({ key: sessionKey(id), value: installed() ?? "" })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

/** What the chat's own deal has selected now. Look it up again after a wait, because a file can be removed meanwhile. */
export const scopeFor = Effect.fn("Scope.scopeFor")(function* (db: DB, id: Session.ID) {
  const row = yield* db
    .select({ projectId: SessionTable.project_id, root: SessionTable.directory, workspace: SessionTable.workspace_id })
    .from(SessionTable)
    .where(eq(SessionTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (!row || row.workspace || !(yield* bound(db, id))) return
  return yield* current(db, row.projectId, row.root)
})

export const check = (db: DB, id: Session.ID) =>
  scopeFor(db, id).pipe(Effect.flatMap((scope) => (scope ? Effect.succeed(scope) : Effect.interrupt)))

export const removed = "This file was removed from the deal, or was never added to it."

export const allowedRoots = (scope: Scope) => scope.folders.map((name) => path.join(scope.root, name))

/** A file or folder that is a link, or in a linked folder. Links are not followed: they can lead out of the selection. */
export class LinkError extends Error {}

/** Whether a path is in the selection. Doesn't look at the disk. */
export function includes(scope: Pick<Scope, "root" | "folders" | "files">, absolute: string) {
  const relative = path.relative(scope.root, absolute)
  return scope.folders.includes(relative.split(path.sep)[0]!) || scope.files.includes(relative)
}

async function look(absolute: string) {
  const stat = await fs.lstat(absolute)
  return { stat, real: stat.isSymbolicLink() ? undefined : await fs.realpath(absolute) }
}

const looks = new Map<string, ReturnType<typeof look>>()

// On a drive that hangs, a look goes on after its search was stopped. The next search joins it instead of adding one.
function sharedLook(absolute: string) {
  const running = looks.get(absolute) ?? look(absolute).finally(() => looks.delete(absolute))
  looks.set(absolute, running)
  return running
}

export async function resolveRead(scope: Scope, input: string, kind?: "file", inspect = look) {
  const absolute = path.resolve(scope.root, input)
  const relative = path.relative(scope.root, absolute)
  const [first] = relative.split(path.sep)
  const folder = scope.folders.includes(first!)
  if (!includes(scope, absolute)) throw new Error("Outside selection")
  if (!relative || first === ".." || path.isAbsolute(relative)) throw new Error("Outside selection")
  const { stat, real } = await inspect(absolute)
  // Windows keeps a project root's typed casing (FSUtil resolve), while realpath returns the disk's.
  if (real === undefined || comparablePathKey(real) !== comparablePathKey(absolute))
    throw new LinkError("Links are not followed")
  if (
    !(stat.isFile() || (kind !== "file" && stat.isDirectory())) ||
    (first === relative && stat.isDirectory() !== folder)
  )
    throw new Error("Outside selection")
  return absolute
}

export async function attachment(scope: Scope, uri: string) {
  return resolveRead(scope, fileURLToPath(uri), "file")
}

// Adds what can't be reached to `missing`, such as a folder on a network drive that is offline, and links to `links`.
export async function targets(scope: Scope, input: string, missing: string[] = [], links: string[] = []) {
  const root = path.resolve(scope.root, input)
  const candidates =
    root === scope.root ? [...allowedRoots(scope), ...scope.files.map((name) => path.join(root, name))] : [root]
  const checked: { absolute: string; directory: boolean }[] = []
  // On a drive that hangs, each check holds one of the service's file workers (UV_THREADPOOL_SIZE in shell_env.rs).
  // Leave some for everything else.
  for (let i = 0; i < candidates.length; i += 32) {
    const batch = await Promise.all(
      candidates.slice(i, i + 32).map(async (candidate) => {
        const file = await resolveRead(scope, candidate, undefined, sharedLook).catch((error: unknown) => {
          if (error instanceof LinkError) return error
        })
        const relative = path.relative(scope.root, candidate)
        if (file instanceof LinkError) return void links.push(relative.replaceAll(path.sep, "/"))
        const info = file && (await fs.stat(file).catch(() => undefined))
        if (info) return { absolute: file, directory: info.isDirectory() }
        missing.push(relative)
      }),
    )
    checked.push(...batch.filter((item) => item !== undefined))
  }
  return checked
}

// rg always includes explicit file arguments, even if they do not match its --glob.
export async function searchTargets(
  scope: Scope,
  input: string,
  pattern?: string,
  hidden = true,
  missing: string[] = [],
  links: string[] = [],
) {
  const checked = await targets(scope, input, missing, links)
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

// Save a log from the chat only over the settings its approval was based on.
export const saveLog = Effect.fn("Scope.saveLog")(function* (kv: KV.Interface, scope: Scope, log: Log) {
  const key = selectionKey(scope.projectId, scope.root)
  const value = storedSelection(yield* kv.get(key))
  if (!value || !isDeepStrictEqual(value.logs, scope.logs)) return yield* Effect.interrupt
  const saved = revised(value.logs, log)
  yield* kv.set(key, {
    ...value,
    folders: [...value.folders],
    files: [...value.files],
    logs: withLog(value.logs, saved),
  })
  return saved.revision
})

// Select a folder that the app created. The time stays the same: SameDeal keeps the selection that the
// banker changed last.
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
})

export const toolNames = [
  "deal_changes",
  "read",
  "glob",
  "grep",
  "question",
  "automation_create",
  "automation_update",
  "automation_list",
  "automation_pause",
  "automation_resume",
  "automation_delete",
  "subagent",
  "qa_inspect",
  "qa_select",
  "qa_propose",
  "qa_write",
  "financial_model",
  "recalculate_workbook",
  "webfetch",
  "skill",
] as const

/** Tools of the MCP servers the user added, and OpenCode's own for their resources and events. */
export const mcpTools = new Set([
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
  "opencode_list_mcp_events",
])

export function tools(scope: Scope, reviewer: boolean, workbook = false) {
  const selected = scope.files.length + scope.folders.length > 0
  return new Set<string>(
    toolNames.filter((name) => {
      // Without a selection, `read` opens only the files beside the user's skills.
      if (name === "skill" || name === "read") return true
      if (name === "question" || name.startsWith("automation_")) return !reviewer
      if (name === "webfetch") return scope.web === true
      if (name === "subagent") return selected && !reviewer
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
