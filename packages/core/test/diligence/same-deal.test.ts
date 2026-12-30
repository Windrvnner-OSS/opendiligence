import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { eq } from "drizzle-orm"
import { DateTime, Deferred, Effect, Fiber, Layer, Schedule, Stream } from "effect"
import { TestClock } from "effect/testing"
import { AutomationTable } from "@opencode/core/automation/sql"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { SameDeal } from "@opencode/core/diligence/same-deal"
import { Diligence } from "@opencode/core/diligence/scope"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { KV } from "@opencode/core/kv"
import { KVTable } from "@opencode/core/kv/sql"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Automation } from "@opencode/schema/automation"
import { Session } from "@opencode/schema/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { pdfOf } from "../fixture/pdf"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([
        Global.node,
        Project.node,
        KV.node,
        Database.node,
        Bus.node,
        SessionStore.node,
        SessionProjector.node,
      ]),
      [
        Global.node.replace(
          Layer.unwrap(Effect.map(tmpdirScoped().pipe(Effect.orDie), (dir) => Global.layerWith({ data: dir.path }))),
        ),
      ],
    ),
    Watcher.testLayer,
  ),
)

type Deal = { id: Project.ID; canonical: AbsolutePath }
const qa = { file: "VDR/Log.xlsx", sheet: "Q&A", create: true }
const files = ["VDR/Lease.txt", "VDR/Terms/Notice.txt", "VDR/Terms/Rent.txt", "Model.txt"]

// Whole seconds, which a copy that keeps the times reproduces exactly.
const write = (root: string, names = files) =>
  Effect.promise(async () => {
    for (const file of names) {
      await Bun.write(path.join(root, file), `Contents of ${file}`)
      await fs.utimes(path.join(root, file), 1_700_000_000, 1_700_000_000)
    }
  })

const resolve = Effect.fnUntraced(function* (directory: string) {
  return (yield* (yield* Project.Service).resolve(AbsolutePath.make(directory))) as Deal
})

const open = Effect.fnUntraced(function* (directory: string, answer?: { previousID: Project.ID; same: boolean }) {
  return yield* (yield* SameDeal.make).open(AbsolutePath.make(directory), answer)
})

const chat = Effect.fnUntraced(function* (deal: Deal, id: string, parent?: Session.ID) {
  const { db } = yield* Database.Service
  const sessionID = Session.ID.make("ses_" + id)
  yield* db.insert(SessionTable).values({
    id: sessionID,
    project_id: deal.id,
    directory: deal.canonical,
    parent_id: parent,
    slug: id,
    version: "test",
    time_updated: 1000,
  })
  yield* Diligence.bind(db, sessionID, parent)
  return sessionID
})

const selectionKey = (deal: Deal) => Diligence.selectionKey(deal.id, deal.canonical)
const saveKey = (deal: Deal) => WorkbookFiles.backupKey({ projectId: deal.id, root: deal.canonical }, qa.file)

const select = Effect.fnUntraced(function* (
  deal: Deal,
  at: number,
  selection: NonNullable<Project.UpdateInput["selection"]>,
) {
  const { db } = yield* Database.Service
  yield* (yield* Project.Service).update({ projectID: deal.id, selection })
  yield* db
    .update(KVTable)
    .set({ time_updated: at })
    .where(eq(KVTable.key, selectionKey(deal)))
    .run()
})

// As the app does while a deal is open: note the selected files and the folder itself.
const observe = Effect.fnUntraced(function* (deal: Deal) {
  const scope = yield* Diligence.current((yield* Database.Service).db, deal.id, deal.canonical)
  const listing = yield* Effect.promise((signal) => Diligence.list(scope, signal))
  yield* SameDeal.remember(scope, listing.files.sort())
  return listing
})

const room = Effect.fnUntraced(function* (root: string, names = files) {
  yield* write(root, names)
  const deal = yield* resolve(root)
  yield* open(root)
  yield* (yield* Project.Service).update({ projectID: deal.id, name: "Atlas" })
  yield* select(deal, 2000, { folders: ["VDR"], files: ["Model.txt"], experimental: { qa: [qa] } })
  yield* observe(deal)
  return deal
})

// The same deal as if it had been opened at `address`, a second address of its folder. A link stands
// in for one: opening it here would resolve to the folder, so what the app stored is moved instead.
const readdress = Effect.fnUntraced(function* (deal: Deal, address: string) {
  const { db } = yield* Database.Service
  yield* Effect.promise(() => fs.symlink(deal.canonical, address, "junction"))
  const other = { id: Project.ID.make("project-at-" + path.basename(address)), canonical: AbsolutePath.make(address) }
  yield* db.insert(ProjectTable).values({ id: other.id, worktree: other.canonical, name: "Atlas", sandboxes: [] }).run()
  for (const row of yield* db.select().from(KVTable).all()) {
    const key = row.key
      .replaceAll(deal.id, other.id)
      .replaceAll(JSON.stringify(deal.canonical), JSON.stringify(address))
    yield* db.update(KVTable).set({ key, time_updated: row.time_updated }).where(eq(KVTable.key, row.key)).run()
  }
  yield* db.update(SessionTable).set({ project_id: other.id, directory: address, time_updated: 1000 }).run()
  yield* db.delete(ProjectTable).where(eq(ProjectTable.id, deal.id)).run()
  return other
})

const access = Effect.fnUntraced(function* (deal: Deal) {
  const { db } = yield* Database.Service
  const scope = yield* Diligence.current(db, deal.id, deal.canonical)
  return { folders: scope.folders, files: scope.files, log: scope.logs.at(0)?.file }
})

const chatsAt = Effect.fnUntraced(function* (deal: Deal) {
  const store = yield* SessionStore.Service
  return (yield* store.list({ project: deal.id }))
    .filter((session) => session.location.directory === deal.canonical)
    .map((session) => String(session.id))
    .toSorted()
})

const scopeOf = Effect.fnUntraced(function* (id: Session.ID) {
  return yield* Diligence.scopeFor((yield* Database.Service).db, id)
})

const base = Effect.fnUntraced(function* () {
  const dir = (yield* tmpdirScoped()).path
  yield* Effect.promise(() => fs.mkdir(path.join(dir, "Deals")))
  return (name: string) => path.join(dir, "Deals", name)
})

it.live("a second address of a folder opens the one deal where it is kept", () =>
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const at = yield* base()
    const folder = at("Atlas")
    const original = yield* room(folder)
    const lead = yield* chat(original, "lead")
    const deal = yield* readdress(original, at("Z"))
    // A running chat doesn't matter: nothing moves.
    yield* store.claim(lead)
    for (const address of [folder, deal.canonical, folder])
      expect(yield* open(address)).toEqual({ directory: deal.canonical, status: "unchanged", previous: [] })
    expect(yield* chatsAt(deal)).toEqual([lead])
    expect(yield* chatsAt(original)).toEqual([])
    expect(yield* access(original)).toEqual({ folders: [], files: [], log: undefined })
    expect((yield* (yield* Project.Service).list({ archived: true })).map((item) => item.id)).toEqual([deal.id])
  }),
)

it.live("a remounted deal keeps its chat after its only selected PDF was edited", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const watcher = yield* Watcher.Test
    const at = yield* base()
    const file = path.join(at("Atlas"), "Terms.pdf")
    yield* Effect.promise(() =>
      Bun.write(
        file,
        pdfOf(1, () => "Draft"),
      ),
    )
    const old = yield* resolve(at("Atlas"))
    yield* open(old.canonical)
    yield* select(old, 2000, { folders: [], files: ["Terms.pdf"] })
    const lead = yield* chat(old, "lead")
    yield* observe(old)
    const identity = kv.get(Diligence.identityKey(old.id, old.canonical))
    const before = yield* identity
    expect(before).toBeDefined()

    yield* Effect.promise(() =>
      Bun.write(
        file,
        pdfOf(1, () => "Signed terms"),
      ),
    )
    yield* watcher.emit({ path: file, type: "update" })
    yield* identity.pipe(
      Effect.repeat({ until: (sample) => !Bun.deepEquals(sample, before), schedule: Schedule.spaced("10 millis") }),
      Effect.timeoutOption("5 seconds"),
    )
    yield* Effect.promise(() => fs.rename(at("Atlas"), at("Atlas-1")))
    expect(yield* open(at("Atlas-1"))).toMatchObject({ status: "moved" })
    expect(yield* scopeOf(lead)).toMatchObject({ root: at("Atlas-1"), files: ["Terms.pdf"] })
  }),
)

it.live("a deal whose address is gone moves to the new one with everything it has", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const projects = yield* Project.Service
    const at = yield* base()
    const old = yield* room(at("Atlas"))
    const lead = yield* chat(old, "lead")
    const reviewer = yield* chat(old, "reviewer", lead)
    yield* kv.set(saveKey(old), { id: "save", file: qa.file })
    const { db } = yield* Database.Service
    const daily = Automation.ID.make("aut_daily")
    yield* db.insert(AutomationTable).values({
      id: daily,
      project_id: old.id,
      session_id: lead,
      directory: old.canonical,
      name: "Daily check",
      trigger: { type: "every", every: "1 day" },
      tz: "UTC",
      action: { type: "prompt", prompt: "Check.", to: { session: lead } },
    })
    const saved = (yield* projects.list()).find((item) => item.id === old.id)?.selection
    yield* Effect.promise(() => fs.rename(at("Atlas"), at("Atlas-1")))
    // The share dropped while the deal was open, so every file was last seen as unavailable.
    expect((yield* observe(old)).missing).toHaveLength(2)
    const moved: string[] = []
    yield* bus.subscribe(SessionEvent.Moved).pipe(
      Stream.runForEach((event) => Effect.sync(() => moved.push(event.data.sessionID))),
      Effect.forkScoped({ startImmediately: true }),
    )

    expect(yield* open(at("Atlas-1"))).toEqual({
      directory: AbsolutePath.make(at("Atlas-1")),
      status: "moved",
      previous: [{ projectID: old.id, canonical: old.canonical, name: "Atlas" }],
    })
    const deal = yield* resolve(at("Atlas-1"))
    const listed = yield* projects.list({ archived: true })
    expect(listed.find((item) => item.id === deal.id)).toMatchObject({ name: "Atlas", selection: saved })
    for (const id of [lead, reviewer]) {
      expect((yield* scopeOf(id))?.root).toBe(deal.canonical)
      expect(DateTime.toEpochMillis((yield* store.get(id))!.time.updated)).toBe(1000)
    }
    // Its automation would otherwise stop, because its chat is in another project.
    expect(yield* db.select().from(AutomationTable).get()).toMatchObject({
      id: daily,
      project_id: deal.id,
      directory: deal.canonical,
      status: "active",
    })
    yield* Effect.yieldNow
    expect(moved.toSorted()).toEqual([lead, reviewer].toSorted())
    expect(yield* kv.get(saveKey(deal))).toEqual({ id: "save", file: qa.file })
    expect(yield* kv.get(Diligence.identityKey(deal.id, deal.canonical))).toBeDefined()
    expect(yield* kv.get(Diligence.identityKey(old.id, old.canonical))).toBeUndefined()

    // Nothing stays behind that could grant access.
    expect(yield* kv.get(selectionKey(old))).toBeUndefined()
    expect(yield* kv.get(saveKey(old))).toBeUndefined()
    expect(listed.find((item) => item.id === old.id)?.time.archived).toBeDefined()
    expect(yield* open(at("Atlas-1"))).toMatchObject({ status: "unchanged", previous: [] })
  }),
)

it.effect("an old address that never answers holds nothing up and counts as gone", () =>
  Effect.gen(function* () {
    const at = yield* base()
    const old = yield* room(at("Atlas"))
    yield* chat(old, "lead")
    yield* Effect.promise(() => fs.rename(at("Atlas"), at("Atlas-1")))
    const asked = yield* Deferred.make<void>()
    const visits: string[] = []
    const deals = yield* SameDeal.make.pipe(
      Effect.provideService(SameDeal.Stat, (directory) => {
        visits.push(directory)
        Deferred.doneUnsafe(asked, Effect.void)
        return new Promise(() => {})
      }),
    )
    const opening = yield* deals
      .open(AbsolutePath.make(at("Atlas-1")))
      .pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(asked)
    yield* Effect.yieldNow
    yield* TestClock.adjust("2 seconds")
    expect(yield* Fiber.join(opening)).toMatchObject({ status: "moved", directory: at("Atlas-1") })
    // Only the deal's own folder was ever looked up.
    expect(visits).toEqual([old.canonical])
  }),
)

it.live("an empty folder left where a share was mounted is gone, not another deal", () =>
  Effect.gen(function* () {
    const at = yield* base()
    yield* room(at("Atlas"))
    yield* Effect.promise(() => fs.rename(at("Atlas"), at("Atlas-1")))
    yield* Effect.promise(() => fs.mkdir(at("Atlas")))
    yield* write(at("Atlas"), [".DS_Store"])
    expect(yield* open(at("Atlas-1"))).toMatchObject({ status: "moved" })
  }),
)

it.live("a running chat holds a move back without failing or starting a second deal", () =>
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const at = yield* base()
    const old = yield* room(at("Atlas"))
    const lead = yield* chat(old, "lead")
    const reviewer = yield* chat(old, "reviewer", lead)
    yield* store.claim(reviewer)
    yield* Effect.promise(() => fs.rename(at("Atlas"), at("Atlas-1")))
    const waiting = yield* open(at("Atlas-1"))
    expect(waiting).toMatchObject({ status: "waiting", directory: old.canonical, previous: [{ projectID: old.id }] })
    expect(yield* chatsAt(old)).toEqual([lead, reviewer].toSorted())
    expect((yield* (yield* Project.Service).list({ archived: true })).map((item) => item.id)).toEqual([old.id])
    yield* store.release(reviewer)
    expect(yield* open(at("Atlas-1"))).toMatchObject({ status: "moved", directory: at("Atlas-1") })
    expect((yield* scopeOf(lead))?.root).toBe(at("Atlas-1"))
  }),
)

// The deal was renamed, and a new folder took its name.
const renamed = Effect.fnUntraced(function* () {
  const at = yield* base()
  const old = yield* room(at("Atlas"))
  const lead = yield* chat(old, "lead")
  yield* Effect.promise(() => fs.rename(at("Atlas"), at("Atlas old")))
  yield* write(at("Atlas"), ["VDR/Lease.txt", "VDR/Other.txt"])
  return { old, lead, folder: at("Atlas old") }
})

// Times seen on a real Mac share: its own guess for a file it just wrote, then the share's.
test("knows a file by a Mac's guess at its times", () => {
  const share = "25:1700000000000000000:1797911428342562200:3767377"
  for (const [stamp, same] of [
    [share, true],
    ["25:1700000000000000000:1797911428342606751:3767377", true],
    ["25:1700000000000000000:1797911433342606751:3767377", false],
    // Two shares filled from one template a moment apart can give the copies the same file numbers.
    ["25:1700000000000000000:1797911428342606700:3767377", false],
    ["25:1700000000000000000:1797911428342606751:3767378", false],
    ["26:1700000000000000000:1797911428342606751:3767377", false],
  ] as const) {
    expect([stamp, SameDeal.sameStamp(stamp, share)]).toEqual([stamp, same])
    expect([stamp, SameDeal.sameStamp(share, stamp)]).toEqual([stamp, same])
  }
})

it.live("asks when the old address now has another folder, and moves the deal on a yes", () =>
  Effect.gen(function* () {
    const { old, lead, folder } = yield* renamed()
    const offer = { directory: folder, status: "ask", previous: [{ projectID: old.id, canonical: old.canonical }] }
    expect(yield* open(folder)).toMatchObject(offer)
    // Closing the question decides nothing.
    expect(yield* open(folder)).toMatchObject(offer)
    expect((yield* scopeOf(lead))?.root).toBe(old.canonical)
    expect(yield* access(yield* resolve(folder))).toEqual({ folders: [], files: [], log: undefined })
    // Roots of different shares can have the same number, so the files there count as well.
    const deals = yield* SameDeal.make.pipe(
      Effect.provideService(SameDeal.Stat, () => fs.stat(folder, { bigint: true })),
    )
    expect(yield* deals.open(AbsolutePath.make(folder))).toMatchObject(offer)
    // While it waits, the old address would show the other folder.
    const store = yield* SessionStore.Service
    yield* store.claim(lead)
    const waiting = yield* open(folder, { previousID: old.id, same: true })
    expect(waiting).toMatchObject({ status: "waiting", directory: folder })
    yield* store.release(lead)
    expect(yield* open(folder, { previousID: old.id, same: true })).toMatchObject({ status: "moved" })
    expect((yield* scopeOf(lead))?.root).toBe(folder)
  }),
)

it.live("remembers a no, even once the old address is gone", () =>
  Effect.gen(function* () {
    const { old, lead, folder } = yield* renamed()
    expect(yield* open(folder, { previousID: old.id, same: false })).toMatchObject({ status: "unchanged" })
    yield* Effect.promise(() => fs.rm(old.canonical, { recursive: true }))
    expect(yield* open(folder)).toMatchObject({ status: "unchanged", directory: folder })
    expect((yield* scopeOf(lead))?.root).toBe(old.canonical)
  }),
)

it.live("files moved into another folder don't move the deal by themselves", () =>
  Effect.gen(function* () {
    const at = yield* base()
    const old = yield* room(at("Atlas"))
    yield* Effect.promise(() => fs.mkdir(at("Beacon")))
    yield* Effect.promise(() => fs.rename(path.join(at("Atlas"), "VDR"), path.join(at("Beacon"), "VDR")))
    yield* Effect.promise(() => fs.rm(at("Atlas"), { recursive: true }))
    expect(yield* open(at("Beacon"))).toMatchObject({ status: "ask", previous: [{ projectID: old.id }] })
    expect(yield* access(old)).toMatchObject({ folders: ["VDR"] })
  }),
)

const split = Effect.fnUntraced(function* (gone: boolean, other: { at: number; log?: typeof qa }) {
  const kv = yield* KV.Service
  const at = yield* base()
  const original = yield* room(at("Atlas"))
  const lead = yield* chat(original, "lead")
  const { db } = yield* Database.Service
  const [log] = (yield* Diligence.current(db, original.id, original.canonical)).logs
  const first = { id: "first", file: qa.file, binding: log!.revision }
  yield* kv.set(saveKey(original), first)
  const from = yield* readdress(original, at("Z"))
  const to = yield* resolve(at("Atlas"))
  const own = yield* chat(to, "own")
  yield* select(to, other.at, {
    folders: [],
    files: ["Model.txt", "Fees.txt"],
    ...(other.log && { experimental: { qa: [other.log] } }),
  })
  const later = yield* chat(to, "later")
  if (gone) yield* Effect.promise(() => fs.unlink(at("Z")))
  return { from, to, lead, own, later, first }
})

for (const gone of [false, true])
  it.live(
    `a deal split over two addresses is combined with the latest access (old address ${gone ? "gone" : "works"})`,
    () =>
      Effect.gen(function* () {
        const store = yield* SessionStore.Service
        const kv = yield* KV.Service
        const { from, to, lead, own, later } = yield* split(gone, { at: 3000 })
        yield* store.claim(own)
        expect(yield* open(to.canonical)).toMatchObject({ status: "waiting", directory: to.canonical })
        expect(yield* chatsAt(from)).toEqual([lead])
        yield* store.release(own)
        expect(yield* open(to.canonical)).toEqual({
          directory: to.canonical,
          status: "combined",
          previous: [{ projectID: from.id, canonical: from.canonical, name: "Atlas" }],
        })
        expect(yield* chatsAt(to)).toEqual([lead, own, later].toSorted())
        // Exactly the later choice: neither the folder nor the Q&A log only the older one had.
        expect(yield* access(to)).toEqual({ folders: [], files: ["Model.txt", "Fees.txt"], log: undefined })
        for (const id of [lead, later]) expect((yield* scopeOf(id))?.files).toEqual(["Model.txt", "Fees.txt"])
        // The only record of a Q&A save is kept.
        expect(yield* kv.get(saveKey(to))).toMatchObject({ id: "first" })
        expect(yield* open(to.canonical)).toMatchObject({ status: "unchanged" })
      }),
  )

it.live("a running chat at one of three addresses holds the others back too, so all are tried again", () =>
  Effect.gen(function* () {
    const store = yield* SessionStore.Service
    const { db } = yield* Database.Service
    const { from, to, lead, own, later } = yield* split(false, { at: 3000 })
    const third = {
      id: Project.ID.make("project-at-Y"),
      canonical: AbsolutePath.make(from.canonical.slice(0, -1) + "Y"),
    }
    yield* Effect.promise(() => fs.symlink(to.canonical, third.canonical, "junction"))
    yield* db
      .insert(ProjectTable)
      .values({ id: third.id, worktree: third.canonical, name: "Atlas", sandboxes: [] })
      .run()
    for (const row of yield* db.select().from(KVTable).all()) {
      const key = row.key
        .replace(from.id, third.id)
        .replace(JSON.stringify(from.canonical), JSON.stringify(third.canonical))
      if (key !== row.key && !row.key.startsWith("selection.session."))
        yield* db
          .insert(KVTable)
          .values({ ...row, key })
          .run()
    }
    const busy = yield* chat(third, "busy")
    yield* store.claim(busy)
    expect(yield* open(to.canonical)).toMatchObject({
      status: "waiting",
      directory: to.canonical,
      previous: expect.arrayContaining([
        expect.objectContaining({ projectID: from.id }),
        expect.objectContaining({ projectID: third.id }),
      ]),
    })
    yield* store.release(busy)
    expect(yield* open(to.canonical)).toMatchObject({ status: "combined" })
    expect(yield* chatsAt(to)).toEqual([busy, lead, own, later].toSorted())
  }),
)

it.live("combining keeps the older address's access and Q&A setup when they were changed last", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const { from, to, lead, later, first } = yield* split(false, { at: 1500 })
    yield* kv.set(saveKey(to), { id: "second", file: qa.file })
    expect(yield* open(to.canonical)).toMatchObject({ status: "combined" })
    expect(yield* access(to)).toEqual({ folders: ["VDR"], files: ["Model.txt"], log: qa.file })
    expect((yield* scopeOf(lead))?.folders).toEqual(["VDR"])
    expect((yield* scopeOf(later))?.files).toEqual(["Model.txt"])
    // Both had saved a workbook, so the one of the kept setup stays.
    expect(yield* kv.get(saveKey(to))).toEqual(first)
    expect(yield* kv.get(saveKey(from))).toBeUndefined()
  }),
)

it.live("combining addresses cannot restore revoked attachments from the superseded selection", () =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const { to, later } = yield* split(false, { at: 1000 })
    const file = path.join(to.canonical, "Note.txt")
    yield* write(to.canonical, ["Note.txt"])
    // Delivered by a version that did not yet stamp attachments.
    yield* db.insert(SessionMessageTable).values({
      id: SessionMessage.ID.create(),
      session_id: later,
      seq: 1,
      type: "user",
      data: { text: "Review", time: { created: 1 }, metadata: { documents: { sessionID: later, files: [file] } } },
    })
    const check = Diligence.check(db, later, "attachments")
    expect((yield* check).attachments).toEqual([file])
    yield* select(to, 1200, { folders: [], files: ["Note.txt"] })
    yield* select(to, 1500, { folders: [], files: [] })
    expect((yield* check).attachments).toEqual([])
    expect(yield* open(to.canonical)).toMatchObject({ status: "combined" })
    expect(yield* access(to)).toEqual({ folders: ["VDR"], files: ["Model.txt"], log: qa.file })
    expect((yield* check).attachments).toEqual([])
  }),
)

it.live("combining two setups of the same Q&A log keeps its latest save restorable", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const { db } = yield* Database.Service
    const { to, first } = yield* split(false, { at: 3000 })
    yield* select(to, 3000, { folders: ["VDR"], files: [], experimental: { qa: [qa] } })
    yield* kv.set(saveKey(to), { id: "second", file: qa.file })
    yield* db
      .update(KVTable)
      .set({ time_updated: 1 })
      .where(eq(KVTable.key, saveKey(to)))
      .run()
    const log = (yield* Diligence.current(db, to.id, to.canonical)).logs[0]
    expect(log?.revision).not.toBe(first.binding)
    expect(yield* open(to.canonical)).toMatchObject({ status: "combined" })
    expect(yield* kv.get(saveKey(to))).toEqual({ ...first, binding: log!.revision })
  }),
)

it.live("a copy or a folder of shortcuts is never the deal, whether or not the old address works", () =>
  Effect.gen(function* () {
    const at = yield* base()
    const old = yield* room(at("Atlas"))
    yield* chat(old, "lead")
    yield* Effect.promise(() => fs.cp(at("Atlas"), at("Copy"), { recursive: true, preserveTimestamps: true }))
    const stats = yield* Effect.promise(() =>
      Promise.all(["Atlas", "Copy"].map((name) => fs.stat(path.join(at(name), "Model.txt"), { bigint: true }))),
    )
    expect(stats[1]!.mtimeNs).toBe(stats[0]!.mtimeNs)
    yield* Effect.promise(() => fs.mkdir(at("Links")))
    yield* Effect.promise(() => fs.symlink(path.join(at("Atlas"), "VDR"), path.join(at("Links"), "VDR"), "junction"))
    for (const name of ["Copy", "Links"])
      expect(yield* open(at(name))).toEqual({
        directory: AbsolutePath.make(at(name)),
        status: "unchanged",
        previous: [],
      })
    yield* Effect.promise(() => fs.rename(at("Atlas"), at("Elsewhere")))
    expect(yield* open(at("Copy"))).toMatchObject({ status: "unchanged" })
    expect(yield* chatsAt(old)).toHaveLength(1)
  }),
)

// Deal rooms start from the same template set, copied or linked into each of them.
for (const linked of [false, true])
  it.live(`two deals full of the same ${linked ? "linked" : "copied"} templates stay two deals`, () =>
    Effect.gen(function* () {
      const store = yield* SessionStore.Service
      const at = yield* base()
      const templates = Array.from({ length: 40 }, (_, index) => `VDR/Template ${index}.txt`)
      yield* write(at("Templates"), templates)
      for (const name of ["Atlas", "Beacon"]) {
        for (const file of templates) {
          const target = path.join(at(name), file)
          yield* Effect.promise(async () => {
            await fs.mkdir(path.dirname(target), { recursive: true })
            if (linked) return fs.link(path.join(at("Templates"), file), target)
            await fs.copyFile(path.join(at("Templates"), file), target)
            await fs.utimes(target, 1_700_000_000, 1_700_000_000)
          })
        }
      }
      const atlas = yield* room(at("Atlas"), ["Model.txt", "VDR/Atlas lease.txt", "VDR/Atlas notice.txt"])
      const beacon = yield* room(at("Beacon"), ["Model.txt", "VDR/Beacon lease.txt", "VDR/Beacon notice.txt"])
      const chats = [yield* chat(atlas, "atlas"), yield* chat(beacon, "beacon")]
      const apart = { status: "unchanged", previous: [] }
      for (const deal of [atlas, beacon]) expect(yield* open(deal.canonical)).toMatchObject(apart)
      // Not even when one of them can't be reached, which would move it without asking.
      yield* Effect.promise(() => fs.rename(at("Atlas"), at("Offline")))
      expect(yield* open(at("Beacon"))).toMatchObject(apart)
      const { db } = yield* Database.Service
      yield* db.delete(SessionTable).where(eq(SessionTable.id, chats[1]!)).run()
      yield* db
        .delete(KVTable)
        .where(eq(KVTable.key, selectionKey(beacon)))
        .run()
      expect(yield* open(at("Beacon"))).toMatchObject({ ...apart, directory: beacon.canonical })
      expect((yield* store.get(chats[0]!))?.location.directory).toBe(atlas.canonical)
    }),
  )

it.live("a deal is still recognised when a tool linked most of its files elsewhere", () =>
  Effect.gen(function* () {
    const at = yield* base()
    const names = Array.from({ length: 200 }, (_, index) => `VDR/File ${index}.txt`)
    yield* write(at("Atlas"), names)
    yield* Effect.promise(async () => {
      await fs.mkdir(at("Backup"))
      for (const [index, file] of names.entries())
        if (index % 40) await fs.link(path.join(at("Atlas"), file), path.join(at("Backup"), String(index)))
    })
    yield* room(at("Atlas"), ["Model.txt"])
    yield* Effect.promise(() => fs.rename(at("Atlas"), at("Atlas-1")))
    expect(yield* open(at("Atlas-1"))).toMatchObject({ status: "moved" })
  }),
)
