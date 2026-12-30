export * as SameDeal from "./same-deal.js"

import type { BigIntStats } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode/util/global"
import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm"
import { Context, Effect, Option, Schema, Semaphore, Stream } from "effect"
import { AutomationTable } from "../automation/sql.js"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { Watcher } from "../filesystem/watcher.js"
import { KV } from "../kv.js"
import { KVTable } from "../kv/sql.js"
import { Project } from "../project.js"
import type { ProjectSchema } from "../project/schema.js"
import { ProjectTable, upsertProject, visibleProject } from "../project/sql.js"
import type { AbsolutePath } from "../schema.js"
import { SessionEvent } from "../session/event.js"
import { SessionTable } from "../session/sql.js"
import { isScratchFile } from "./archive.js"
import { WorkbookFiles } from "./qa/files.js"
import { WorkbookRestore } from "./qa/restore.js"
import { Diligence } from "./scope.js"

// A deal is kept under its folder's address: the project ID is a hash of it, and the chats, file
// selection, identity sample and last Q&A save are stored under that ID and address. One folder
// can have several addresses (\\nas\deals and \\192.168.1.20\deals, or /Volumes/Deals-1 after a
// remount), and every one of them must open the same deal.

/** How long a deal's own address may take to answer before it counts as gone. */
const ADDRESS_TIMEOUT = "2 seconds"
const SAMPLE = 32
const BATCHES = 8
const ENOUGH = 3

/** Reads a deal's own address. Only tests set it, to stand in for a share that stopped answering. */
export const Stat = Context.Reference<(directory: string) => Promise<BigIntStats>>("@opencode/SameDeal/Stat", {
  defaultValue: () => (directory) => fs.stat(directory, { bigint: true }),
})

type Row = typeof ProjectTable.$inferSelect
type Deal = Pick<Row, "id" | "worktree">
// Older installations also recorded changes. Only the file identities are used.
const Identity = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      stamp: Schema.NullOr(Schema.String),
      last: Schema.optionalKey(Schema.Struct({ stamp: Schema.String })),
    }),
  ),
})
type Identity = typeof Identity.Type
/** What a matching deal's own address has now: this folder, nothing, or another folder. */
type State = "same" | "gone" | "different"

const keys = {
  selection: (deal: Deal) => Diligence.selectionKey(deal.id, deal.worktree),
  identity: (deal: Deal) => Diligence.identityKey(deal.id, deal.worktree),
  save: (deal: Deal, file: string) => WorkbookFiles.backupKey({ projectId: deal.id, root: deal.worktree }, file),
  // The folder's file number when it was last opened, to know it by once its address is gone.
  folder: (deal: Deal) => JSON.stringify(["deal_folder", deal.id, deal.worktree]),
  // Deals the user said are not this one.
  separate: (deal: Deal) => JSON.stringify(["deal_separate", deal.id, deal.worktree]),
}
const decodeSeparate = Schema.decodeUnknownSync(Schema.Array(Project.ID))
const decodeRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))

// For a file it just wrote to a share, a Mac can report its own guess at the times, a moment off.
// Shares count in steps of 100 ns and that guess is finer, which tells the two apart.
function sameTime(a: string, b: string) {
  if (a === b) return true
  const [one, two] = [BigInt(a), BigInt(b)]
  return (one % 100n === 0n) !== (two % 100n === 0n) && Math.abs(Number(one - two)) < 1_000_000_000
}

/** Use the existing preparation listing. A disconnected drive must not erase the last usable sample. */
export const remember = Effect.fn("SameDeal.remember")(function* (scope: Diligence.Scope, files: string[]) {
  const kv = yield* KV.Service
  const db = (yield* Database.Service).db
  const step = Math.max(1, Math.ceil(files.length / SAMPLE))
  const entries = []
  for (let batch = 0; batch < Math.min(step, BATCHES) && entries.length < SAMPLE; batch++) {
    const sample = files.filter((_, index) => index % step === batch)
    const stats = yield* Effect.promise((signal) => Diligence.metadata(scope, signal, sample))
    for (const { path, stat } of stats)
      if (stat?.isFile() && stat.ino && stat.nlink === 1n) entries.push({ path, stamp: Environment.stampOf(stat) })
    if (entries.length >= Math.min(ENOUGH, files.length)) break
  }
  if (!entries.length) return
  const sample = entries.slice(0, SAMPLE)
  const key = Diligence.identityKey(scope.projectId, scope.root)
  // Check and save together so a late event cannot restore a sample cleared by revocation.
  const save = db
    .transaction(
      () =>
        Effect.gen(function* () {
          const latest = yield* Diligence.current(db, scope.projectId, scope.root)
          if (
            latest.revision !== scope.revision ||
            !sample.every((entry) => Diligence.includes(latest, path.join(scope.root, entry.path)))
          )
            return false
          yield* kv.set(key, { entries: sample })
          return true
        }),
      { behavior: "immediate" },
    )
    .pipe(Effect.orDie)
  if (!(yield* save)) return

  // A save can replace a file. Only recheck sampled paths, and resolve them again before trusting the stamp.
  const index = new Map(sample.map((entry) => [path.join(scope.root, entry.path), entry]))
  const refresh = Effect.fnUntraced(function* (update: Watcher.Update) {
    const entry = index.get(update.path)
    if (!entry) return
    const latest = yield* Diligence.current(db, scope.projectId, scope.root)
    if (latest.revision !== scope.revision) return
    const stat = yield* Effect.promise(() =>
      Diligence.resolveRead(latest, entry.path, "file")
        .then((file) => fs.lstat(file, { bigint: true }))
        .catch(() => undefined),
    )
    if (!stat?.isFile() || !stat.ino || stat.nlink !== 1n) return
    const stamp = Environment.stampOf(stat)
    if (stamp === entry.stamp) return
    entry.stamp = stamp
    yield* save
  })

  const watcher = yield* Watcher.Service
  const parents = Map.groupBy(index.keys(), path.dirname)
  // Watching a nested folder on Windows blocks renaming the deal. Never watch an entire drive or share recursively.
  const tree =
    process.platform === "win32" &&
    path.dirname(scope.root) !== scope.root &&
    [...parents.keys()].some((parent) => parent !== scope.root)
  const targets: Watcher.WatchInput[] = tree
    ? [{ type: "directory", path: scope.root }]
    : Array.from(parents, ([parent, files]) => ({
        type: "entries",
        path: parent,
        names: files.map((file) => path.basename(file)),
      }))
  for (const target of targets) {
    const updates = yield* watcher.subscribe(target)
    yield* updates.pipe(Stream.runForEach(refresh), Effect.forkScoped({ startImmediately: true }))
  }
})

/** Whether two file stamps, from any addresses of a share, are of the very same file. */
export function sameStamp(a: string, b: string) {
  const [one, two] = [a.split(":"), b.split(":")]
  return one[0] === two[0] && sameTime(one[1]!, two[1]!) && sameTime(one[2]!, two[2]!) && one[3] === two[3]
}

// Names, sizes and dates prove nothing: deal rooms are full of copies of the same templates. The
// identity also has each file's number and change time, which a copy never shares. A file with
// several hard links does share them, and some backup and dedupe tools link identical files into
// many folders, so it proves nothing either. Most of the files left must be the very same ones.
async function sameFiles(identity: Identity, logs: string[], read: (file: string) => Promise<BigIntStats>) {
  const present = identity.entries.filter((entry) => entry.stamp !== null)
  // A share that dropped while the app ran left every file unavailable, with what was last seen.
  const files = (present.length ? present : identity.entries).flatMap((entry) => {
    const stamp = entry.stamp ?? entry.last?.stamp
    // Some file systems have no file numbers and report 0.
    return stamp && !stamp.endsWith(":0") ? [{ path: entry.path, stamp }] : []
  })
  const step = Math.ceil(files.length / SAMPLE)
  const judge = async (file: (typeof files)[number]) => {
    const stat = await read(file.path).catch(() => undefined)
    if (stat && stat.nlink > 1n) return []
    const same = !!stat && sameStamp(Environment.stampOf(stat), file.stamp)
    // The app saves the Q&A logs itself.
    return !same && logs.includes(file.path) ? [] : [same]
  }
  // Look further only while linked files leave too little to judge.
  const judged: boolean[] = []
  for (let batch = 0; batch < Math.min(step, BATCHES) && judged.length < SAMPLE; batch++)
    judged.push(...(await Promise.all(files.filter((_, index) => index % step === batch).map(judge))).flat())
  return judged.length >= Math.min(ENOUGH, files.length) && judged.filter(Boolean).length * 2 > judged.length
}

export const make = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const kv = yield* KV.Service
  const bus = yield* Bus.Service
  const global = yield* Global.Service
  const projects = yield* Project.Service
  const stat = yield* Stat
  const lock = yield* Semaphore.make(1)

  const at = (deal: Deal) =>
    and(
      eq(SessionTable.project_id, deal.id),
      eq(SessionTable.directory, deal.worktree),
      isNull(SessionTable.workspace_id),
    )

  // A run holds this claim until it ends. A later one loads its chat from the new address.
  const running = Effect.fnUntraced(function* (deals: Deal[]) {
    return !!(yield* db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(and(or(...deals.map(at)), isNotNull(SessionTable.time_suspended)))
      .limit(1)
      .get()
      .pipe(Effect.orDie))
  })

  // Has chats or file access.
  const inUse = Effect.fnUntraced(function* (deal: Deal) {
    const scope = yield* Diligence.current(db, deal.id, deal.worktree)
    if (scope.files.length || scope.folders.length) return true
    return !!(yield* db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(at(deal))
      .limit(1)
      .get()
      .pipe(Effect.orDie))
  })

  const visit = async (deal: Deal, folder: string, identity: Identity, logs: string[]): Promise<State> => {
    const info = await stat(deal.worktree).catch(() => undefined)
    if (!info?.isDirectory()) return "gone"
    const read = (file: string) => fs.lstat(path.join(deal.worktree, file), { bigint: true })
    if (String(info.ino) === folder && (await sameFiles(identity, logs, read))) return "same"
    // macOS can leave an empty folder where a share was mounted.
    const names = await fs.readdir(deal.worktree).catch(() => [])
    return names.every(isScratchFile) ? "gone" : "different"
  }
  // An address that never answers holds one thread, however often its deal is looked for.
  const visits = new Map<string, Promise<State>>()

  // Whether `deal` is the one in the folder `here`, whose file number is `folder`. Only the files
  // of `here` are read until they match. Then the deal's own address is, as opening it would do.
  const compare = Effect.fnUntraced(function* (deal: Row, here: Deal, folder: string) {
    const identity = yield* kv.get(keys.identity(deal))
    if (!Schema.is(Identity)(identity)) return
    const scope = yield* Diligence.current(db, deal.id, deal.worktree)
    const logs = scope.logs.map((log) => log.file)
    // resolveRead refuses links, so a folder of shortcuts into a deal is not the deal.
    const read = (file: string) =>
      Diligence.resolveRead({ ...scope, root: here.worktree }, file, "file").then((absolute) =>
        fs.lstat(absolute, { bigint: true }),
      )
    if (!(yield* Effect.promise(() => sameFiles(identity, logs, read)))) return
    const key = folder + ":" + deal.worktree
    const visiting = visits.get(key) ?? visit(deal, folder, identity, logs).finally(() => visits.delete(key))
    visits.set(key, visiting)
    const state = yield* Effect.promise(() => visiting).pipe(
      Effect.timeoutOption(ADDRESS_TIMEOUT),
      Effect.map(Option.getOrElse((): State => "gone")),
    )
    // Files moved into another folder are not that folder.
    const known = state === "gone" ? yield* kv.get(keys.folder(deal)) : undefined
    return { deal, state: known !== undefined && known !== folder ? ("different" as const) : state }
  })

  // Moves everything `from` has to `to`, or nothing while a chat runs in either.
  const absorb = Effect.fnUntraced(function* (from: Row, to: Deal) {
    const result = yield* db
      .transaction(
        () =>
          Effect.gen(function* () {
            if (yield* running([from, to])) return
            yield* upsertProject(db, { id: to.id, canonical: to.worktree }).pipe(Effect.orDie)
            const saves = yield* Effect.forEach([from, to], (deal) =>
              KV.scanAll(kv, keys.save(deal, "").replace(/""\]$/, "")),
            )
            const files = [...new Set(saves.flat().map(({ value }) => `${decodeRecord(value).file}`))]
            const both = [from, to].flatMap((deal) => [
              keys.selection(deal),
              keys.identity(deal),
              ...files.map((file) => keys.save(deal, file)),
            ])
            const rows = yield* db.select().from(KVTable).where(inArray(KVTable.key, both)).all().pipe(Effect.orDie)
            const row = (key: string) => rows.find((row) => row.key === key)
            // Keep the selection the user changed last, with its Q&A setup. Joining the two could
            // share a file the user had since withdrawn.
            const changed = (deal: Deal) => row(keys.selection(deal))?.time_updated ?? -1
            const [kept, other] = changed(from) > changed(to) ? [from, to] : [to, from]
            const scope = yield* Diligence.current(db, kept.id, kept.worktree)
            const replaced = yield* Diligence.current(db, other.id, other.worktree)
            // Chats survive from both addresses, so keep both sets of attachment revocations.
            const selection = row(keys.selection(kept))
            if (selection && replaced.revocations) {
              const generation = Math.max(scope.revocations?.generation ?? 0, replaced.revocations.generation)
              const paths = { ...scope.revocations?.paths }
              for (const [file, at] of Object.entries(replaced.revocations.paths))
                paths[file] = Math.max(paths[file] ?? 0, at)
              selection.value = { ...decodeRecord(selection.value), revocations: { generation, paths } }
            }
            // Restore can undo one save of a workbook. If both deals saved a kept log, only the later can still match it.
            const settled = files.map((file) => {
              const [own, theirs] = [row(keys.save(kept, file)), row(keys.save(other, file))]
              const save = theirs && decodeRecord(theirs.value)
              const old = replaced.logs.find((log) => log.revision === save?.binding)
              const log = old && scope.logs.find((log) => Diligence.sameLog(log, old))
              if (!theirs || (own && (!log || own.time_updated >= theirs.time_updated)))
                return { file, source: own, retired: theirs }
              const value = { ...save, ...(log && { binding: log.revision }) }
              return { file, source: { ...theirs, value }, retired: own }
            })
            yield* db.delete(KVTable).where(inArray(KVTable.key, both)).run().pipe(Effect.orDie)
            const values = [
              { key: keys.selection(to), source: selection },
              { key: keys.identity(to), source: row(keys.identity(kept)) },
              ...settled.map(({ file, source }) => ({ key: keys.save(to, file), source })),
            ].flatMap(({ key, source }) => (source ? [{ ...source, key }] : []))
            if (values.length) yield* db.insert(KVTable).values(values).run().pipe(Effect.orDie)
            const chats = yield* db
              .select({ id: SessionTable.id, updated: SessionTable.time_updated })
              .from(SessionTable)
              .where(at(from))
              .all()
              .pipe(Effect.orDie)
            yield* db
              .update(SessionTable)
              .set({ project_id: to.id, directory: to.worktree, time_updated: sql`${SessionTable.time_updated}` })
              .where(at(from))
              .run()
              .pipe(Effect.orDie)
            // An automation only runs in the project of its chat.
            yield* db
              .update(AutomationTable)
              .set({ project_id: to.id, directory: to.worktree, time_updated: sql`${AutomationTable.time_updated}` })
              .where(and(eq(AutomationTable.project_id, from.id), eq(AutomationTable.directory, from.worktree)))
              .run()
              .pipe(Effect.orDie)
            yield* db
              .update(ProjectTable)
              .set({
                name: sql`coalesce(${ProjectTable.name}, ${from.name})`,
                icon_url_override: sql`coalesce(${ProjectTable.icon_url_override}, ${from.icon_url_override})`,
                icon_color: sql`coalesce(${ProjectTable.icon_color}, ${from.icon_color})`,
                time_archived: null,
              })
              .where(eq(ProjectTable.id, to.id))
              .run()
              .pipe(Effect.orDie)
            yield* db
              .update(ProjectTable)
              .set({ time_archived: Date.now() })
              .where(eq(ProjectTable.id, from.id))
              .run()
              .pipe(Effect.orDie)
            return { chats, retired: settled.map(({ retired }) => retired?.value) }
          }),
        { behavior: "immediate" },
      )
      .pipe(Effect.catchTag("SqlError", Effect.die))
    if (!result) return false
    // Everything has moved. The events tell open windows and the model where each chat works now.
    for (const chat of result.chats)
      yield* bus
        .publish(
          SessionEvent.Moved,
          { sessionID: chat.id, location: { directory: to.worktree }, projectID: to.id },
          {
            // Moving is not activity, so the chats keep their order.
            commit: () =>
              db
                .update(SessionTable)
                .set({ time_updated: chat.updated })
                .where(eq(SessionTable.id, chat.id))
                .run()
                .pipe(Effect.orDie, Effect.asVoid),
          },
        )
        .pipe(Effect.ignoreCause({ log: "Warn", message: "Could not announce a moved chat" }))
    for (const deal of [from, to]) yield* Project.publishSelection(db, kv, bus, deal.id)
    for (const saved of result.retired) yield* WorkbookRestore.retire(global.data, saved)
    return true
  })

  /** Finds the deal kept in this folder, whichever address it was opened by, and makes sure there is one. */
  const open = Effect.fn("SameDeal.open")(function* (
    input: AbsolutePath,
    answer?: { readonly previousID: Project.ID; readonly same: boolean },
  ) {
    const resolved = yield* projects.resolve(input, { persist: false })
    const here: Deal = { id: resolved.id, worktree: resolved.canonical }
    const opened = (directory: AbsolutePath, status: ProjectSchema.Opened["status"], previous: Row[] = []) => ({
      directory,
      status,
      previous: previous.map((row) => ({
        projectID: row.id,
        canonical: row.worktree,
        name: row.name ?? undefined,
      })),
    })
    const folder = yield* Effect.promise(() =>
      fs.stat(here.worktree, { bigint: true }).then(
        (info) => String(info.ino),
        () => "0",
      ),
    )
    if (folder === "0") return opened(here.worktree, "unchanged")
    const separate = [...decodeSeparate((yield* kv.get(keys.separate(here))) ?? [])]
    if (answer && !answer.same && !separate.includes(answer.previousID)) {
      separate.push(answer.previousID)
      yield* kv.set(keys.separate(here), separate)
    }
    const deals = yield* db
      .select()
      .from(ProjectTable)
      .where(and(visibleProject(), ne(ProjectTable.id, here.id)))
      .orderBy(desc(ProjectTable.time_active))
      .all()
      .pipe(Effect.orDie)
    const matches = yield* Effect.forEach(
      deals.filter((deal) => !separate.includes(deal.id)),
      (deal) => compare(deal, here, folder),
      { concurrency: 8 },
    )
    return yield* lock.withPermit(
      Effect.gen(function* () {
        // Another window can have joined two of them meanwhile.
        const found = yield* Effect.filter(
          matches.filter((match) => match !== undefined),
          (match) => inUse(match.deal),
        )
        const used = yield* inUse(here)
        // Open the deal where it is kept when that address works. A folder that already has chats
        // of its own takes in the others instead.
        const home = used ? undefined : found.find((match) => match.state === "same")?.deal
        const target = home ?? here
        const others = found.filter((match) => match.deal !== home)
        const separated = (match: (typeof others)[number]) =>
          match.state === "different" && !(answer?.same && answer.previousID === match.deal.id)
        const unsure = others.filter(separated).map((match) => match.deal)
        const joining = others.filter((match) => !separated(match)).map((match) => match.deal)
        // One running chat holds back every deal: opening the folder again is only retried while all of them wait.
        const joined =
          joining.length && !(yield* running([target, ...joining]))
            ? yield* Effect.filter(joining, (deal) => absorb(deal, target))
            : []
        const waiting = joining.filter((deal) => !joined.includes(deal))
        if ((yield* kv.get(keys.folder(target))) !== folder) yield* kv.set(keys.folder(target), folder)
        if (joined.length)
          return opened(target.worktree, used || home || joined.length > 1 ? "combined" : "moved", joined)
        // Until the running chat ends, the deal stays where it is, and this address must not start another.
        const stay = used || home ? undefined : waiting.find((deal) => deal.id !== answer?.previousID)
        if (waiting.length) return opened((stay ?? target).worktree, "waiting", waiting)
        if (unsure.length && !home) return opened(target.worktree, "ask", unsure.slice(0, 1))
        return opened(target.worktree, "unchanged")
      }),
    )
  })

  return { open }
})
