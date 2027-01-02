export * as ReadAhead from "./read-ahead.js"

import fs from "node:fs/promises"
import path from "node:path"
import { comparablePathKey } from "@opencode/util/path"
import { Project } from "@opencode/schema/project"
import { AppProcess } from "@opencode/util/process"
import { Clock, Effect, Queue, Semaphore, Stream } from "effect"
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
import { InventoryVersions } from "./inventory-versions.js"
import { SessionEvent } from "../session/event.js"
import { SameDeal } from "./same-deal.js"
import { SavedText } from "./saved-text.js"
import { Diligence } from "./scope.js"

// Shared by all open deals. Leaves half of the extractions that can run at once to searches and reads.
const turns = Semaphore.makeUnsafe(2)
const passes = new Map<string, ReturnType<typeof Semaphore.makeUnsafe>>()
const looks = new Map<string, { look: Promise<unknown> }>()
type Activity = {
  used: boolean
  running: boolean
  wake: Queue.Queue<void>
  lastSuccessfulAt?: number
  lastAttemptAt?: number
  generation?: number
}
const activity = new Map<string, Activity>()
const hour = 60 * 60 * 1000
const stopped = new Set<string>()
const generations = new Map<string, number>()

// In-memory snapshots let a newly connected desktop see a pass already in progress.
type PublishedProgress = Event.Data<typeof Project.Event.Preparation>
type Progress = Omit<PublishedProgress, "sequence" | "lastSuccessfulAt">
const progress = new Map<string, Map<symbol, Progress>>()
const visible = new Map<string, PublishedProgress>()
let sequence = 0
export const snapshots = () => [...visible.values()]

/** Stop preparation before deleting a project's saved text. */
export const deactivate = Effect.fn("ReadAhead.deactivate")(function* (deal: Project.ID) {
  stopped.add(deal)
  generations.set(deal, (generations.get(deal) ?? 0) + 1)
  const state = activity.get(deal)
  if (state) {
    state.used = false
    state.lastSuccessfulAt = undefined
    yield* Queue.clear(state.wake)
    yield* Queue.offer(state.wake, undefined)
  }
  Inventory.removeDeal(deal)
  visible.delete(deal)
  const closed = { projectID: deal, phase: "closed", total: 0, processed: 0, searchable: 0 } as const
  for (const owner of progress.get(deal)?.keys() ?? []) progress.get(deal)!.set(owner, closed)
  const bus = yield* Bus.Service
  yield* bus.publish(Project.Event.Preparation, { ...closed, sequence: ++sequence })
})

/** An explicit project open permits preparation again. */
export function reopen(deal: string) {
  if (!stopped.delete(deal)) return
  const state = activity.get(deal)
  if (state) Queue.offerUnsafe(state.wake, undefined)
}

/** Requests another pass for an open local deal. A pass already running satisfies the request. */
export function refresh(deal: string) {
  const state = activity.get(deal)
  if (!state || stopped.has(deal)) return false
  if (!state.running || visible.get(deal)?.phase === "finished") Queue.offerUnsafe(state.wake, undefined)
  return true
}

/** A newly acquired location will start its initial pass when its plugin activates. */
export function request(deal: string) {
  if (stopped.has(deal)) return false
  refresh(deal)
  return true
}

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
    const active: Activity = activity.get(deal) ?? { used: false, running: false, wake: yield* Queue.sliding<void>(1) }
    activity.set(deal, active)
    const owner = Symbol()
    const instances = progress.get(deal) ?? new Map<symbol, Progress>()
    progress.set(deal, instances)
    const closed = { projectID: deal, phase: "closed", total: 0, processed: 0, searchable: 0 } as const
    instances.set(owner, closed)
    const publish = Effect.fnUntraced(function* (data: Progress) {
      const event = { ...data, sequence: ++sequence, lastSuccessfulAt: active.lastSuccessfulAt }
      if (data.phase === "closed") visible.delete(deal)
      else visible.set(deal, event)
      yield* bus.publish(Project.Event.Preparation, event)
    })
    const update = Effect.fnUntraced(function* (data: Progress) {
      if (stopped.has(deal) || active.generation !== (generations.get(deal) ?? 0)) return
      instances.set(owner, data)
      yield* publish(data)
    })
    const remove = Effect.fnUntraced(function* () {
      const wasActive = [...instances.keys()].at(-1) === owner
      instances.delete(owner)
      if (!instances.size) {
        progress.delete(deal)
        passes.delete(deal)
        activity.delete(deal)
        yield* Queue.shutdown(active.wake)
        void last.look.finally(() => {
          if (!progress.has(deal) && looks.get(deal) === last) looks.delete(deal)
        })
        Inventory.remove({ projectId: deal, root: location.project.directory })
      }
      if (wasActive) yield* publish([...instances.values()].at(-1) ?? closed)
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

    let preparing: { scope: Diligence.Scope; snapshot: Inventory.Snapshot } | undefined
    const read = Effect.gen(function* () {
      if (stopped.has(deal)) return
      const generation = generations.get(deal) ?? 0
      const valid = () => !stopped.has(deal) && (generations.get(deal) ?? 0) === generation
      active.generation = generation
      active.used = false
      active.running = true
      const lastGood = visible.get(deal)
      const startedAt = yield* Clock.currentTimeMillis
      active.lastAttemptAt = startedAt
      yield* update({ projectID: deal, phase: "listing", total: 0, processed: 0, searchable: 0 })
      yield* clean
      if (!valid()) return
      const scope = yield* Diligence.current(db, deal, location.project.directory)
      const previous = Inventory.previous(scope)
      const listing = yield* look((signal) => Diligence.list(scope, signal))
      const files = listing.files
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
      const removals = store.removals(deal)
      yield* SameDeal.remember(scope, files.sort())
      if (!valid()) return
      const current = yield* Diligence.current(db, deal, scope.root)
      if (
        !valid() ||
        current.revision !== scope.revision ||
        JSON.stringify([current.folders.toSorted(), current.files.toSorted()]) !==
          JSON.stringify([scope.folders.toSorted(), scope.files.toSorted()])
      )
        return
      const stamps = new Map<string, string>()
      const snapshot = { listing, stamps, refreshedAt: startedAt }
      preparing = { scope, snapshot }
      Inventory.begin(scope, snapshot)
      const documents = files.filter(Documents.supports)
      const versions = previous
        ? yield* look((signal) =>
            InventoryVersions.read(
              scope,
              files.filter((file) => (Documents.supports(file) || Documents.plain(file)) && previous.stamps.has(file)),
              signal,
            ),
          )
        : new Map<string, string>()
      for (const file of files.filter(Documents.plain)) {
        const version = versions.get(file)
        if (version && version === previous?.stamps.get(file) && !stamps.has(file)) stamps.set(file, version)
      }
      const counts = { total: documents.length, processed: 0, searchable: 0 }
      yield* update({ projectID: deal, phase: "preparing", ...counts })
      let shown = 0
      yield* Effect.forEach(
        documents,
        (file) =>
          Effect.gen(function* () {
            const searchable = yield* Effect.gen(function* () {
              if (!valid() || store.removals(deal) !== removals) return false
              const credited = stamps.get(file)
              if (credited) {
                const cached = yield* Documents.cached(
                  { store, deal, removals },
                  AbsolutePath.make(path.join(scope.root, file)),
                  credited,
                )
                if (cached !== undefined) return cached
              }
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
              if (!valid()) return false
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
      if (!valid()) return
      if (listing.missing.length || listing.unread.length || store.removals(deal) !== removals) {
        yield* update(Inventory.get(scope) && lastGood?.phase === "finished" ? lastGood : closed)
        return
      }
      const latest = yield* Diligence.current(db, deal, scope.root)
      if (
        latest.revision !== scope.revision ||
        JSON.stringify([latest.folders.toSorted(), latest.files.toSorted()]) !==
          JSON.stringify([scope.folders.toSorted(), scope.files.toSorted()])
      ) {
        yield* update(closed)
        return
      }
      Inventory.record(scope, snapshot)
      active.lastSuccessfulAt = yield* Clock.currentTimeMillis
      yield* update(counts.total ? { projectID: deal, phase: "finished", ...counts } : closed)
    }).pipe(
      Effect.onError(() => update(closed)),
      Effect.ignoreCause({ log: "Warn", message: "Could not read the deal's documents ahead" }),
      Effect.ensuring(
        Effect.sync(() => {
          if (preparing) Inventory.end(preparing.scope, preparing.snapshot)
          preparing = undefined
          active.running = false
        }),
      ),
    )

    // A user message is deal activity. Synthetic work and an open but idle window do not schedule scans.
    yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
      Stream.filter(({ data }) => data.item.type === "user"),
      Stream.runForEach(() =>
        Effect.gen(function* () {
          if (stopped.has(deal)) return
          active.used = true
          const scope = yield* Diligence.current(db, deal, location.project.directory)
          const snapshot = Inventory.get(scope)
          const last = Math.max(snapshot?.refreshedAt ?? 0, active.lastAttemptAt ?? 0)
          if (!active.running && (!last || (yield* Clock.currentTimeMillis) - last >= hour)) {
            active.used = false
            yield* Queue.offer(active.wake, undefined)
          }
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    const refreshedAt = Diligence.current(db, deal, location.project.directory).pipe(
      Effect.map((scope) => {
        const snapshot = Inventory.get(scope)?.refreshedAt
        return snapshot === undefined ? active.lastAttemptAt : Math.max(snapshot, active.lastAttemptAt ?? 0)
      }),
    )
    yield* hourly(refreshedAt, active).pipe(Effect.forkScoped({ startImmediately: true }))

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
      Stream.map(() => undefined),
      Stream.merge(Stream.fromQueue(active.wake)),
      // Keep the sample watches after preparation until this selection changes or the deal closes.
      Stream.switchMap(() =>
        Stream.fromEffect(read.pipe(pass.withPermit)).pipe(Stream.concat(Stream.never), Stream.scoped),
      ),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
}

/** Runs the hourly check only for deals used since their last pass. */
export const hourly = Effect.fn("ReadAhead.hourly")(function* (
  refreshedAt: Effect.Effect<number | undefined>,
  active: Activity,
) {
  while (true) {
    const snapshot = yield* refreshedAt
    const now = yield* Clock.currentTimeMillis
    if (active.used && !active.running && (snapshot === undefined || now - snapshot >= hour)) {
      active.used = false
      yield* Queue.offer(active.wake, undefined)
    }
    const wait = snapshot === undefined || now - snapshot >= hour ? hour : snapshot + hour - now
    yield* Effect.sleep(wait)
  }
})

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
