export * as Diligence from "./scope.js"

import { inArchive, isScratchFile } from "./archive.js"
import { WorkbookFiles } from "./qa/files.js"
import { Workbook } from "./qa/log.js"
import { Installation } from "./installation.js"
import fs from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { fileURLToPath } from "node:url"
import { Project } from "@opencode/schema/project"
import { comparablePathKey, containsDirectory } from "@opencode/util/path"
import type { Session } from "@opencode/schema/session"
import { eq, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { Database } from "../database/database.js"
import { KV } from "../kv.js"
import { KVTable } from "../kv/sql.js"
import { SessionMessageTable, SessionTable } from "../session/sql.js"

// The backend binds its installation before importing the service graph.
export const desktop = Installation.desktop
type DB = Database.Interface["db"]
type Selection = NonNullable<ReturnType<typeof storedSelection>>
export type Scope = Selection & { projectId: string; root: string; attachments?: readonly string[] }
export const selectionKey = (id: string, root: string) => JSON.stringify(["selection", id, root])
// Keep the previous storage key so an upgrade can still recognise a moved deal.
export const identityKey = (id: string, root: string) => JSON.stringify(["deal_changes", id, root])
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
  const { logs, web } = value
  return {
    ...project,
    selection: {
      files: value.files,
      folders: value.folders,
      revision: value.revision,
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

export const chooseLog = "This project has several saved Q&A logs. Choose one in Project Settings before continuing."

export const update = Effect.fn("Scope.update")(function* (
  kv: KV.Interface,
  project: Project.Info,
  input: Project.UpdateInput["selection"],
) {
  const key = selectionKey(project.id, project.canonical)
  const old = storedSelection(yield* kv.get(key))
  const saved = selected(project, old)
  if (!input) return { project: saved, removed: false }
  const same =
    isDeepStrictEqual(input.folders.toSorted(), old?.folders.toSorted() ?? []) &&
    isDeepStrictEqual(input.files.toSorted(), old?.files.toSorted() ?? [])
  const requested = input.experimental?.qa
  const existing = old?.logs ?? []
  if (requested && requested.length > 1) return yield* Effect.fail("Choose only one Q&A log for this project.")
  const logs = (requested ?? existing)
    .filter((log) => Workbook.allowedName(log.sheet) && WorkbookFiles.inAccess(input, log.file, log.create))
    .map((log) => revised(existing, log))
  if (!requested && existing.length > 1 && logs.length !== existing.length) return yield* Effect.fail(chooseLog)
  const web = input.experimental?.web ?? old?.web ?? false
  if (same && isDeepStrictEqual(logs, old?.logs ?? []) && web === (old?.web ?? false)) return { project: saved, removed: false }
  // A change to only the logs or web access does not change read access.
  const removed = [
    ...(old?.folders ?? []).filter((name) => !input.folders.includes(name)),
    ...(old?.files ?? []).filter((name) => !input.files.includes(name)),
  ]
  const revision = removed.length ? crypto.randomUUID() : (old?.revision ?? key)
  // Keep only the last removal of each path. Other attachments survive a selection revision.
  const generation = (old?.revocations?.generation ?? 0) + (removed.length ? 1 : 0)
  const paths = { ...old?.revocations?.paths }
  for (const name of removed) paths[comparablePathKey(path.join(project.canonical, name))] = generation
  const value = {
    folders: [...input.folders],
    files: [...input.files],
    revision,
    logs,
    ...(generation && { revocations: { generation, paths } }),
    ...(web && { web }),
  }
  if (!existing.length && logs.length) yield* retireCreations(kv, project.id, project.canonical)
  yield* kv.set(key, value)
  if (removed.length && old) {
    yield* kv.remove(identityKey(project.id, project.canonical))
    // Removing an unrelated file must not silently reset a sensitivity. Replay still
    // requires a fresh authorized read and the exact workbook digest.
    const model = Schema.StructWithRest(Schema.Struct({ revision: Schema.String, source: Schema.String }), [
      Schema.Record(Schema.String, Schema.Json),
    ])
    for (const entry of yield* KV.scanAll(kv, "calc.session.")) {
      const record = Schema.decodeUnknownOption(model)(entry.value)
      if (Option.isNone(record) || record.value.revision !== old.revision) continue
      const root = project.canonical
      const file = path.resolve(root, record.value.source)
      // An attachment that was never selected did not lose access.
      if (includes({ ...old, root }, file) && !includes({ ...input, root }, file)) yield* kv.remove(entry.key)
      else yield* kv.set(entry.key, { ...record.value, revision })
    }
  }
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
  return { project: selected(project, value), retired: retired.flat(), removed: removed.length > 0 }
})

export type SavedLog = Selection["logs"][number]
type Log = NonNullable<NonNullable<NonNullable<Project.UpdateInput["selection"]>["experimental"]>["qa"]>[number]

export const sameLog = (a: Log, b: Log) => a.file === b.file && a.sheet === b.sheet

// The same log keeps its revision, because Restore finds its backup by it, and its column map if none is sent.
const revised = (logs: readonly SavedLog[], log: Log) => ({
  ...(logs.find((old) => sameLog(old, log) && old.create === log.create) ?? { revision: crypto.randomUUID() }),
  ...log,
})

export const hasProject = (projectId: string) => !projectId.startsWith("scratch-") && projectId !== Project.ID.global

export const current = Effect.fn("Scope.current")(function* (db: DB, projectId: string, root: string) {
  const key = selectionKey(projectId, root)
  const value = hasProject(projectId) ? yield* get(db, key) : undefined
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
export const scopeFor = Effect.fn("Scope.scopeFor")(function* (
  db: DB,
  id: Session.ID,
  read?: "attachments" | { file: string; reference?: true },
): Effect.fn.Return<Scope | undefined> {
  const row = yield* db
    .select({ projectId: SessionTable.project_id, root: SessionTable.directory, workspace: SessionTable.workspace_id })
    .from(SessionTable)
    .where(eq(SessionTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (!row || row.workspace || !(yield* bound(db, id))) return
  const scope = yield* current(db, row.projectId, row.root)
  if (!read || (read !== "attachments" && includes(scope, path.resolve(scope.root, read.file)))) return scope
  // Only delivered user messages count. Forks copy history, so require the original chat too.
  // A viewer click or quote is the user's own action even after a scheduled run.
  const reference = read !== "attachments" && read.reference
  const files = yield* db
    .all<{ file: string; generation: number }>(
      sql`
        SELECT attachment.value AS file, max(coalesce(json_extract(message.data, '$.metadata.documents.generation'), 0)) AS generation
        FROM ${SessionMessageTable} AS message, json_each(message.data, '$.metadata.documents.files') AS attachment
        WHERE message.session_id = ${id} AND message.type = 'user'
          AND json_extract(message.data, '$.metadata.documents.sessionID') = ${id}
          AND (${reference ? 1 : 0} OR (
            SELECT type FROM ${SessionMessageTable}
            WHERE session_id = ${id} AND (type = 'user'
              OR (type = 'synthetic' AND json_extract(data, '$.metadata.source') = 'automation'))
            ORDER BY seq DESC LIMIT 1
          ) = 'user')
        GROUP BY attachment.value
      `,
    )
    .pipe(Effect.orDie)
  const revoked = Object.entries(scope.revocations?.paths ?? {})
  const attachments = files
    .filter((entry) => !revoked.some(([root, at]) => at > entry.generation && containsDirectory(root, entry.file)))
    .map((entry) => entry.file)
  return { ...scope, attachments }
})

export const check = (db: DB, id: Session.ID, read?: "attachments" | { file: string }) =>
  scopeFor(db, id, read).pipe(Effect.flatMap((scope) => (scope ? Effect.succeed(scope) : Effect.interrupt)))

export const removed = "This file was removed from the deal, or was never added to it."

export const allowedRoots = (scope: Scope) => scope.folders.map((name) => path.join(scope.root, name))

/** A file or folder that is a link, or in a linked folder. Links are not followed: they can lead out of the selection. */
export class LinkError extends Error {}

/** Whether a path is in the selection. Doesn't look at the disk. */
export function includes(scope: Pick<Scope, "root" | "folders" | "files">, absolute: string) {
  const relative = path.relative(scope.root, absolute)
  return scope.folders.includes(relative.split(path.sep)[0]!) || scope.files.includes(relative)
}

export async function resolveRead(scope: Scope, input: string, kind?: "file") {
  const absolute = path.resolve(scope.root, input)
  const relative = path.relative(scope.root, absolute)
  const [first] = relative.split(path.sep)
  const folder = scope.folders.includes(first!)
  const attached = scope.attachments?.includes(absolute)
  if (!attached && (!includes(scope, absolute) || !relative || first === ".." || path.isAbsolute(relative)))
    throw new Error("Outside selection")
  const stat = await fs.lstat(absolute)
  // Windows keeps a project root's typed casing (FSUtil resolve), while realpath returns the disk's.
  if (stat.isSymbolicLink() || comparablePathKey(await fs.realpath(absolute)) !== comparablePathKey(absolute))
    throw new LinkError("Links are not followed")
  if (
    !(stat.isFile() || (!attached && kind !== "file" && stat.isDirectory())) ||
    (first === relative && stat.isDirectory() !== folder)
  )
    throw new Error("Outside selection")
  return absolute
}

export async function attachment(scope: Scope, uri: string) {
  return resolveRead(scope, fileURLToPath(uri), "file")
}

// Adds what can't be reached to `missing`, such as a folder on a network drive that is offline, and links to `links`.
export async function targets(
  scope: Scope,
  input: string,
  missing: string[] = [],
  links: string[] = [],
  signal?: AbortSignal,
) {
  const root = path.resolve(scope.root, input)
  const candidates =
    root === scope.root ? [...allowedRoots(scope), ...scope.files.map((name) => path.join(root, name))] : [root]
  const checked = []
  for (const candidate of new Set(candidates)) {
    signal?.throwIfAborted()
    const file = await resolveRead(scope, candidate).catch((error: unknown) => {
      if (error instanceof LinkError) return error
    })
    const relative = path.relative(scope.root, candidate)
    if (file instanceof LinkError) {
      links.push(relative.replaceAll(path.sep, "/"))
      continue
    }
    const info = file && (await fs.stat(file).catch(() => undefined))
    if (file && info) checked.push({ absolute: file, directory: info.isDirectory() })
    else missing.push(relative.replaceAll(path.sep, "/"))
  }
  return checked
}

/** A current listing for dates, read-ahead and search omissions. Never follow links or count archive contents. */
export async function list(scope: Scope, signal: AbortSignal, input = ".", collectFiles = true) {
  const files = new Set<string>()
  const missing: string[] = []
  const unread: string[] = []
  const links: string[] = []
  const archives: string[] = []
  const pending: string[] = []
  const roots = await targets(scope, input, missing, links, signal)
  const relative = path.relative(scope.root, path.resolve(scope.root, input)).replaceAll(path.sep, "/")
  const historical = !!relative && inArchive(relative + (roots[0]?.directory ? "/" : ""))
  function add(file: string, directory: boolean) {
    if (!historical && directory && inArchive(file + "/")) archives.push(file)
    else if (directory) pending.push(file)
    else if (collectFiles && !isScratchFile(file)) files.add(file)
  }
  for (const root of roots) add(path.relative(scope.root, root.absolute).replaceAll(path.sep, "/"), root.directory)
  while (pending.length) {
    signal.throwIfAborted()
    const folder = pending.pop()!
    const children = await fs.readdir(path.join(scope.root, folder), { withFileTypes: true }).catch(() => undefined)
    if (!children) {
      unread.push(folder)
      continue
    }
    for (const child of children) {
      const file = folder + "/" + child.name
      if (child.isSymbolicLink()) links.push(file)
      else if (child.isDirectory() && child.name !== ".git") add(file, true)
      else if (child.isFile()) add(file, false)
    }
  }
  return { files: [...files], roots, links: links.sort(), missing, unread, archives: archives.sort(), historical }
}

export async function metadata(scope: Scope, signal: AbortSignal, files: string[]) {
  const read = async (file: string) => ({
    path: file,
    stat: await fs.lstat(path.join(scope.root, file), { bigint: true }).catch(() => undefined),
  })
  const entries = []
  // Leave one of four filesystem workers available if a share stops answering.
  const batch = 3
  for (let i = 0; i < files.length; i += batch) {
    signal.throwIfAborted()
    entries.push(...(await Promise.all(files.slice(i, i + batch).map(read))))
  }
  return entries
}

// rg always includes explicit file arguments, even if they do not match its --glob.
export function searchTargets(
  scope: Scope,
  checked: Awaited<ReturnType<typeof targets>>,
  pattern?: string,
  hidden = true,
) {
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

// A creation interrupted after writing the file may still be waiting to bind it.
// A newer choice supersedes that intent, even if the banker later clears the choice.
const retireCreations = Effect.fnUntraced(function* (kv: KV.Interface, projectId: string, root: string) {
  const prefix = JSON.stringify(["qa.lastSave", projectId, root]).slice(0, -1) + ","
  for (const { key, value } of yield* KV.scanAll(kv, prefix)) {
    if (Schema.is(Schema.Struct({ before: Schema.Literal("missing") }))(value) && !("binding" in value))
      yield* kv.remove(key)
  }
})

// Save a log from the chat only over the settings its approval was based on.
export const saveLog = Effect.fn("Scope.saveLog")(function* (kv: KV.Interface, scope: Scope, log: Log) {
  const key = selectionKey(scope.projectId, scope.root)
  const value = storedSelection(yield* kv.get(key))
  if (!value || value.logs.length > 1 || !isDeepStrictEqual(value.logs, scope.logs)) return yield* Effect.interrupt
  const saved = revised(value.logs, log)
  if (!value.logs.length) yield* retireCreations(kv, scope.projectId, scope.root)
  yield* kv.set(key, {
    ...value,
    folders: [...value.folders],
    files: [...value.files],
    logs: [saved],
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
  "calculator",
  "financial_model",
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
      if (name === "financial_model" && scope.attachments?.length) return true
      if (name === "skill" || name === "read" || name === "calculator") return true
      if (name === "question" || name === "subagent" || name.startsWith("automation_")) return !reviewer
      if (name === "webfetch") return scope.web === true
      if (name === "qa_select" && scope.logs.length) return false
      if (name.startsWith("qa_")) return selected && !reviewer && workbook
      return selected
    }),
  )
}

// Built-ins capture the sidecar database at plugin activation, like FileAccess and Permission.
export const access = Effect.gen(function* () {
  if (!desktop) return
  const db = Option.getOrThrow(yield* Effect.serviceOption(Database.Service)).db
  return (id: Session.ID, file?: string) => check(db, id, file ? { file } : undefined)
})
