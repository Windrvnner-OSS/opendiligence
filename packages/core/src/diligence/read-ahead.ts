export * as ReadAhead from "./read-ahead.js"

import fs from "node:fs/promises"
import path from "node:path"
import { comparablePathKey } from "@opencode/util/path"
import { Project } from "@opencode/schema/project"
import { AppProcess } from "@opencode/util/process"
import { Effect, Semaphore, Stream } from "effect"
import type { Event } from "@opencode/schema/event"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import { inArchive } from "./archive.js"
import { Documents } from "./documents.js"
import { Inventory } from "./inventory.js"
import { SameDeal } from "./same-deal.js"
import { SavedText } from "./saved-text.js"
import { Diligence } from "./scope.js"

// Shared by all open deals. Leaves half of the extractions that can run at once to searches and reads.
const turns = Semaphore.makeUnsafe(2)
const passes = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>()
const looks = new Map<string, { look: Promise<unknown> }>()

// In-memory snapshots let a newly connected desktop see a pass already in progress.
type PublishedProgress = Event.Data<typeof Project.Event.Preparation>
type Progress = Omit<PublishedProgress, "sequence">
const progress = new Map<string, Map<symbol, Progress>>()
const visible = new Map<string, PublishedProgress>()
let sequence = 0
export const snapshots = () => [...visible.values()]

/** Reads a deal's documents when it is opened or its selection changes, so that searches find their text saved. */
export const Plugin = {
  id: "opencode.deal.read_ahead",
  effect: Effect.fn("ReadAhead.Plugin")(function* () {
    if (!Diligence.desktop) return
    const location = yield* Location.Service
    const environment = yield* Environment.Service
    const deal = location.project.id
    if (location.workspaceID || environment.id !== Environment.localID || deal.startsWith("scratch-")) return
    const db = (yield* Database.Service).db
    const proc = yield* AppProcess.Service
    const access = yield* FileAccess.Service
    const store = yield* SavedText.Service
    const bus = yield* Bus.Service

    const pass = passes.get(deal) ?? Semaphore.makeUnsafe(1)
    passes.set(deal, pass)
    const owner = Symbol()
    const instances = progress.get(deal) ?? new Map<symbol, Progress>()
    progress.set(deal, instances)
    const closed = { projectID: deal, phase: "closed", total: 0, processed: 0, searchable: 0 } as const
    instances.set(owner, closed)
    const publish = Effect.fnUntraced(function* (data: Progress) {
      const event = { ...data, sequence: ++sequence }
      if (data.phase === "closed") visible.delete(deal)
      else visible.set(deal, event)
      yield* bus.publish(Project.Event.Preparation, event)
    })
    const update = Effect.fnUntraced(function* (data: Progress) {
      instances.set(owner, data)
      if ([...instances.keys()].at(-1) === owner) yield* publish(data)
    })
    const remove = Effect.fnUntraced(function* () {
      const active = [...instances.keys()].at(-1) === owner
      instances.delete(owner)
      if (!instances.size) {
        progress.delete(deal)
        passes.delete(deal)
        void last.look.finally(() => {
          if (!progress.has(deal) && looks.get(deal) === last) looks.delete(deal)
        })
        Inventory.remove({ projectId: deal, root: location.project.directory })
      }
      if (active) yield* publish([...instances.values()].at(-1) ?? closed)
    })
    yield* Effect.addFinalizer(remove)

    // A look at a drive that hangs holds some of Bun's few file workers until the drive answers, even if its fiber was
    // interrupted. So the deal's next look waits for the last one to end.
    const last = looks.get(deal) ?? { look: Promise.resolve<unknown>(undefined) }
    looks.set(deal, last)
    const look = <A>(use: (signal: AbortSignal) => Promise<A>) =>
      Effect.promise((signal) => {
        const next = last.look.then(() => (signal.aborted ? Promise.reject(signal.reason) : use(signal)))
        last.look = next.catch(() => undefined)
        return next
      })

    // Also catches what an earlier attempt or version left behind.
    const clean = Effect.gen(function* () {
      const scope = yield* Diligence.current(db, deal, location.project.directory)
      yield* store.removeFiles(deal, (files) =>
        Effect.succeed(files.filter((file) => !Diligence.includes(scope, file))),
      )
      yield* store.removeFiles(deal, (files) =>
        look(() =>
          gone(
            scope,
            files.filter((file) => inArchive(path.relative(scope.root, file))),
          ),
        ),
      )
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("Saved document text could not be deleted", cause)))

    const read = Effect.gen(function* () {
      yield* update({ projectID: deal, phase: "listing", total: 0, processed: 0, searchable: 0 })
      yield* clean
      const scope = yield* Diligence.current(db, deal, location.project.directory)
      const previous = Inventory.get(scope)
      Inventory.remove(scope)
      const startedAt = Date.now()
      const listing = yield* look((signal) => Diligence.list(scope, signal))
      const files = listing.files
      if (!listing.missing.length && !listing.unread.length) {
        const present = new Set(files.map((file) => comparablePathKey(path.join(scope.root, file))))
        yield* store.removeFiles(deal, (saved) =>
          look(() =>
            gone(
              scope,
              saved.filter(
                (file) => !inArchive(path.relative(scope.root, file)) && !present.has(comparablePathKey(file)),
              ),
            ),
          ),
        )
      }
      const removals = store.removals(deal)
      yield* SameDeal.remember(scope, files.sort())
      const stamps = new Map<string, string>()
      const documents = files.filter(Documents.supports)
      const metadata = previous
        ? yield* look((signal) =>
            Diligence.metadata(
              scope,
              signal,
              documents.filter((file) => previous.stamps.has(file)),
            ),
          )
        : []
      const versions = new Map(
        metadata.flatMap(({ path, stat }) => (stat?.isFile() ? [[path, Environment.stampOf(stat)] as const] : [])),
      )
      const counts = { total: documents.length, processed: 0, searchable: 0 }
      yield* update({ projectID: deal, phase: "preparing", ...counts })
      let shown = 0
      yield* Effect.forEach(
        documents,
        (file) =>
          Effect.gen(function* () {
            const searchable = yield* Effect.gen(function* () {
              if (store.removals(deal) !== removals) return false
              const version = versions.get(file)
              if (version && version === previous?.stamps.get(file)) {
                const cached = yield* Documents.cached(
                  { store, deal, removals },
                  AbsolutePath.make(path.join(scope.root, file)),
                  version,
                )
                if (cached !== undefined) {
                  stamps.set(file, version)
                  return cached
                }
              }
              const latest = yield* Diligence.current(db, deal, scope.root)
              const absolute = yield* Effect.tryPromise(() => Diligence.resolveRead(latest, file, "file"))
              const source = yield* access.resolve({ path: absolute })
              if (source.environment.id !== Environment.localID || source.absolute !== absolute) return false
              return yield* Documents.save(proc, source.environment.files, source.absolute, file, {
                store,
                deal,
                removals,
                observe: (stamp) => stamps.set(file, stamp),
              }).pipe(turns.withPermit)
            }).pipe(Effect.orElseSucceed(() => false))
            counts.processed++
            if (searchable) counts.searchable++
            const percent = Math.floor((counts.processed * 100) / counts.total)
            if (percent > shown && percent < 100) {
              shown = percent
              yield* update({ projectID: deal, phase: "preparing", ...counts })
            }
          }),
        { concurrency: 2, discard: true },
      )
      if (listing.missing.length || listing.unread.length || store.removals(deal) !== removals) {
        yield* update(closed)
        return
      }
      const latest = yield* Diligence.current(db, deal, scope.root)
      if (
        latest.revision === scope.revision &&
        JSON.stringify([latest.folders.toSorted(), latest.files.toSorted()]) ===
          JSON.stringify([scope.folders.toSorted(), scope.files.toSorted()])
      )
        Inventory.record(scope, { listing, stamps, refreshedAt: startedAt })
      yield* update(counts.total ? { projectID: deal, phase: "finished", ...counts } : closed)
    }).pipe(
      Effect.onError(() => update(closed)),
      Effect.ignoreCause({ log: "Warn", message: "Could not read the deal's documents ahead" }),
    )

    let observed = ""
    yield* bus.subscribe(Project.Event.Updated).pipe(
      Stream.filter(({ data }) => data.id === deal && !!data.selection),
      Stream.map(() => undefined),
      Stream.merge(Stream.make(undefined)),
      Stream.mapEffect(() => Diligence.current(db, deal, location.project.directory)),
      Stream.filter((scope) => {
        const next = JSON.stringify([scope.revision, scope.folders.toSorted(), scope.files.toSorted()])
        if (next === observed) return false
        observed = next
        return true
      }),
      // Keep the sample watches after preparation until this selection changes or the deal closes.
      Stream.switchMap(() =>
        Stream.fromEffect(read.pipe(pass.withPermit)).pipe(Stream.concat(Stream.never), Stream.scoped),
      ),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
}

/** The files that are no longer selected, or no longer exist. */
async function gone(scope: Diligence.Scope, files: readonly string[]) {
  const missing: string[] = []
  const kept = files.filter((file) => Diligence.includes(scope, file))
  for (let i = 0; i < kept.length; i += 2)
    await Promise.all(
      kept.slice(i, i + 2).map((file) =>
        fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") missing.push(file)
        }),
      ),
    )
  // Files on a drive that isn't connected look deleted too. Then the deal folder is missing, or empty.
  const reachable = missing.length > 0 && (await fs.readdir(scope.root).catch(() => [])).length > 0
  return files.filter((file) => !Diligence.includes(scope, file) || (reachable && missing.includes(file)))
}
