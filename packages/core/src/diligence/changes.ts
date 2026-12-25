export * as DealChanges from "./changes.js"

import type { Dirent } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Project } from "@opencode/schema/project"
import { comparablePathKey } from "@opencode/util/path"
import { isDeepStrictEqual } from "node:util"
import { Clock, Effect, FiberMap, Queue, Schedule, Schema, Semaphore, Stream } from "effect"
import { Bus } from "../bus.js"
import { Watcher } from "../filesystem/watcher.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { KV } from "../kv.js"
import { Diligence } from "./scope.js"
import { ignored, inArchive, isArchiveFolder, isScratchFile } from "./archive.js"

const Observation = Schema.Struct({
  // From Environment.stampOf. SameDeal recognises a file by it, and relies on a copy never having the same one.
  stamp: Schema.String,
  change: Schema.NullOr(Schema.Literals(["added", "revised", "newly_accessible"])),
  at: Schema.Number,
})
const Entry = Schema.Union([
  Schema.Struct({ path: Schema.String, ...Observation.fields }),
  Schema.Struct({
    path: Schema.String,
    stamp: Schema.Null,
    change: Schema.Literal("unavailable"),
    at: Schema.Number,
    // Older inventories discarded the last observation when a file went missing.
    last: Schema.optionalKey(Observation),
  }),
])
const Inventory = Schema.Struct({
  files: Schema.Array(Schema.String),
  folders: Schema.Array(Schema.String),
  entries: Schema.Array(Entry),
  // When the deal was first checked. Older inventories don't have it.
  since: Schema.optionalKey(Schema.Number),
  // Selected files and folders that the last check couldn't read.
  unread: Schema.optionalKey(Schema.Array(Schema.String)),
})
const decode = Schema.decodeUnknownSync(Inventory)
export const key = (project: Project.Current) => JSON.stringify(["deal_changes", project.id, project.directory])
export const inventory = Effect.fn("DealChanges.inventory")(function* (kv: KV.Interface, project: Project.Current) {
  const saved = yield* kv.get(key(project))
  if (saved !== undefined) return decode(saved)
})

// Folder contents from the last scan, keyed by selected path, with the folder's own times.
type Listings = Map<
  string,
  { stamp: string; names: readonly string[]; archives: readonly string[]; links: readonly string[] }
>

// Only metadata goes into the deal's local inventory. Directory traversal never follows links.
// With `reuse`, a folder whose own times are unchanged since the last scan is not listed again,
// so checking a network share costs one stat per file and folder.
async function scan(scope: Diligence.Scope, signal: AbortSignal, listings: Listings, reuse: boolean) {
  const seen = new Map<string, string>()
  const visited = new Set<string>()
  const unread: string[] = []
  const links: string[] = []
  // Selected names are checked against the grant. Their contents come from listing them, which
  // never follows a link: links are neither files nor folders to lstat.
  const pending: { file: string; absolute?: string }[] = [...scope.folders, ...scope.files].map((file) => ({ file }))
  while (pending.length && !signal.aborted) {
    await Promise.all(
      pending.splice(-16).map(async (item) => {
        const absolute =
          item.absolute ??
          (await Diligence.resolveRead(scope, item.file).catch((error: unknown) => {
            if (error instanceof Diligence.LinkError) return error
          }))
        if (absolute instanceof Diligence.LinkError) return void links.push(item.file)
        const stat = absolute && (await fs.lstat(absolute, { bigint: true }).catch(() => undefined))
        if (!absolute || !stat) return void unread.push(item.file)
        if (stat.isFile()) seen.set(item.file, Environment.stampOf(stat))
        if (!stat.isDirectory()) return
        visited.add(item.file)
        const stamp = `${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`
        const cached = listings.get(item.file)
        const listing = reuse && cached?.stamp === stamp ? cached : await list(absolute)
        if (!listing) return void unread.push(item.file)
        listings.set(item.file, { ...listing, stamp })
        links.push(...listing.links.map((name) => item.file + "/" + name))
        for (const name of listing.names)
          pending.push({ file: item.file + "/" + name, absolute: path.join(absolute, name) })
      }),
    )
  }
  for (const folder of listings.keys()) if (!visited.has(folder)) listings.delete(folder)
  return { seen, unread: unread.sort(), links: links.sort() }
}

async function list(absolute: string) {
  const children = await fs.readdir(absolute, { withFileTypes: true }).catch(() => undefined)
  if (!children) return
  const names = (keep: (child: Dirent) => boolean) => children.filter(keep).map((child) => child.name)
  return {
    names: names((child) =>
      child.isDirectory() ? !isArchiveFolder(child.name) : child.isFile() && !isScratchFile(child.name),
    ),
    archives: names((child) => child.isDirectory() && isArchiveFolder(child.name)),
    links: names((child) => child.isSymbolicLink() && !isScratchFile(child.name)),
  }
}

/** How many documents each Archive folder has. None for a folder that can't be read whole. */
export async function count(scope: Diligence.Scope, archives: readonly string[], signal: AbortSignal) {
  const files = async (absolute: string): Promise<number> => {
    signal.throwIfAborted()
    const children = await fs.readdir(absolute, { withFileTypes: true })
    const folders = children.filter((child) => child.isDirectory())
    const inside = await Promise.all(folders.map((child) => files(path.join(absolute, child.name))))
    return inside.reduce(
      (total, count) => total + count,
      children.filter((child) => child.isFile() && !isScratchFile(child.name)).length,
    )
  }
  const counts = await Promise.all(
    archives.map((folder) =>
      Diligence.resolveRead(scope, folder)
        .then(files)
        .catch(() => undefined),
    ),
  )
  // An empty folder has nothing that was left out.
  return new Map(archives.map((folder, index) => [folder, counts[index]] as const).filter(([, count]) => count !== 0))
}

const withoutArchives = (scope: Diligence.Scope) => ({
  ...scope,
  folders: scope.folders.filter((name) => !isArchiveFolder(name)),
})

// The links that the last check of each open deal found, so that a search doesn't list every folder again.
const found = new Map<string, { readonly scope: Diligence.Scope; readonly links: readonly string[] }>()

/** The links in this file or folder of a deal. Links are not followed, so a search leaves out what they lead to. */
export const links = Effect.fn("DealChanges.links")(function* (scope: Diligence.Scope, input: string) {
  const last = found.get(Diligence.selectionKey(scope.projectId, scope.root))
  const all =
    last && isDeepStrictEqual([last.scope.files, last.scope.folders], [scope.files, scope.folders])
      ? last.links
      : (yield* Effect.promise((signal) => scan(withoutArchives(scope), signal, new Map(), false))).links
  const folder = path.relative(scope.root, path.resolve(scope.root, input)).replaceAll(path.sep, "/")
  return all.filter((link) => !folder || link === folder || link.startsWith(folder + "/"))
})

function selected(selection: Pick<Diligence.Scope, "files" | "folders">, file: string) {
  const separator = file.indexOf("/")
  return separator < 0 ? selection.files.includes(file) : selection.folders.includes(file.slice(0, separator))
}

function compare(
  old: typeof Inventory.Type | undefined,
  scope: Diligence.Scope,
  seen: Map<string, string>,
  at: number,
) {
  const previous = new Map(old?.entries.map((item) => [item.path, item]))
  const entries: (typeof Entry.Type)[] = []
  // The files of a folder that was never read may have been there all along.
  const within = (file: string, folder: string) => (file + "/").startsWith(folder + "/")
  const unknown = old?.unread?.filter((folder) => !old.entries.some((entry) => within(entry.path, folder)))
  for (const [path, stamp] of seen) {
    const before = previous.get(path)
    previous.delete(path)
    if (before?.stamp === stamp) {
      entries.push(before)
      continue
    }
    if (before?.change === "unavailable" && before.last?.stamp === stamp) {
      entries.push({ path, ...before.last })
      continue
    }
    const change = !old
      ? null
      : !selected(old, path) || unknown?.some((folder) => within(path, folder))
        ? "newly_accessible"
        : before
          ? "revised"
          : "added"
    entries.push({ path, stamp, at, change })
  }
  // Missing within a grant is reportable. Dropped grants must lose their paths entirely.
  for (const item of previous.values()) {
    if (!selected(scope, item.path) || ignored(item.path)) continue
    if (item.change === "unavailable") {
      entries.push(item)
      continue
    }
    const { path, ...last } = item
    entries.push({ path, stamp: null, at, change: "unavailable", last })
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path))
}

export const track = Effect.fn("DealChanges.track")(function* (project: Project.Current) {
  const db = (yield* Database.Service).db
  const kv = yield* KV.Service
  const bus = yield* Bus.Service
  const watcher = yield* Watcher.Service
  const watches = yield* FiberMap.make<string>()
  const updates = yield* Queue.sliding<void>(1)
  const lock = yield* Semaphore.make(1)
  const listings: Listings = new Map()
  const id = Diligence.selectionKey(project.id, project.directory)
  yield* Effect.addFinalizer(() => Effect.sync(() => found.delete(id)))

  const subscribe = Effect.fnUntraced(function* (scope: Diligence.Scope) {
    const names = [...scope.files, ...scope.folders]
    const targets: Watcher.WatchInput[] = []
    // Windows keeps a project root's typed casing (FSUtil resolve), while realpath returns the disk's.
    const real = names.length ? yield* Effect.promise(() => fs.realpath(scope.root).catch(() => undefined)) : undefined
    if (real !== undefined && comparablePathKey(real) === comparablePathKey(scope.root)) {
      // A non-recursive parent watch also notices a selected folder being removed or restored.
      targets.push({ type: "entries", path: scope.root, names })
      for (const folder of scope.folders) {
        const absolute = yield* Effect.promise(() => Diligence.resolveRead(scope, folder).catch(() => undefined))
        if (absolute) targets.push({ type: "directory", path: absolute, root: scope.root })
      }
    }
    const next = new Map(targets.map((target) => [JSON.stringify(target), target]))
    for (const [key] of watches) if (!next.has(key)) yield* FiberMap.remove(watches, key)
    for (const [id, target] of next) {
      if (yield* FiberMap.has(watches, id)) continue
      const events = yield* watcher.subscribe(target)
      yield* FiberMap.run(
        watches,
        id,
        events.pipe(
          Stream.filter((event) => !inArchive(path.relative(scope.root, event.path))),
          Stream.runForEach(() => Queue.offer(updates, undefined)),
        ),
        { startImmediately: true },
      )
    }
  })

  // A request for changes lists every folder again. Background checks reuse unchanged listings.
  // Nothing comes back if the selection changed meanwhile.
  const check = (reuse: boolean) =>
    lock.withPermit(
      Effect.gen(function* () {
        const current = yield* Diligence.current(db, project.id, project.directory)
        const scope = withoutArchives(current)
        const { folders } = scope
        const files = [...current.files]
        yield* subscribe(scope)
        const old = yield* inventory(kv, project)
        const skipped = current.folders.filter(isArchiveFolder)
        if (!old && !files.length && !folders.length)
          return { entries: [], since: undefined, unread: [], links: [], archives: skipped }
        const { seen, unread, links } = yield* Effect.promise((signal) => scan(scope, signal, listings, reuse))
        const now = yield* Clock.currentTimeMillis
        const entries = compare(old, scope, seen, now)
        // An older inventory's earliest observation is from its first check.
        const since = old?.since ?? (old?.entries ?? []).reduce((first, entry) => Math.min(first, entry.at), now)
        const next = { files, folders, entries, since, unread }
        if (!isDeepStrictEqual(current, yield* Diligence.current(db, project.id, project.directory))) return
        if (!isDeepStrictEqual(old, next)) yield* kv.set(key(project), next)
        found.set(id, { scope: current, links })
        const inside = [...listings].flatMap(([folder, { archives }]) => archives.map((name) => folder + "/" + name))
        return { entries, since, unread, links, archives: [...skipped, ...inside] }
      }),
    )

  const update = check(true).pipe(Effect.ignoreCause({ log: "Error", message: "Could not update the deal inventory" }))
  yield* bus.subscribe(Project.Event.Updated).pipe(
    Stream.filter(({ data }) => data.id === project.id && !!data.selection),
    Stream.runForEach(() => update),
    Effect.forkScoped({ startImmediately: true }),
  )
  yield* Stream.fromQueue(updates).pipe(
    Stream.debounce("200 millis"),
    Stream.runForEach(() => update),
    Effect.forkScoped({ startImmediately: true }),
  )
  // Alerts alone miss a colleague's edit on a network share, which may send none.
  // Check file times on a timer as well.
  yield* update.pipe(Effect.repeat(Schedule.spaced("30 seconds")), Effect.forkScoped({ startImmediately: true }))
  return check(false).pipe(Effect.repeat({ until: (result) => result !== undefined }))
})
