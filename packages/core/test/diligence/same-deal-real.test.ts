// Temporary: real second addresses on a real share. Never merge.
import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { eq } from "drizzle-orm"
import { DateTime, Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { DealChanges } from "@opencode/core/diligence/changes"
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
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Session } from "@opencode/schema/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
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
  yield* Diligence.bind(db, sessionID, deal.id, deal.canonical, parent)
  return sessionID
})

const selectionKey = (deal: Deal) => Diligence.selectionKey(deal.id, deal.canonical)
const saveKey = (deal: Deal) => WorkbookFiles.backupKey({ projectId: deal.id, root: deal.canonical })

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
  const project = { id: deal.id, directory: deal.canonical, canonical: deal.canonical }
  return yield* yield* DealChanges.track(project)
})

const room = Effect.fnUntraced(function* (root: string, names = files) {
  yield* write(root, names)
  const deal = yield* resolve(root)
  yield* open(root)
  yield* (yield* Project.Service).update({ projectID: deal.id, name: "Atlas" })
  yield* select(deal, 2000, { folders: ["VDR"], files: ["Model.txt"], experimental: { qa } })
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
  return { folders: scope.folders, files: scope.files, log: scope.qa?.file }
})

const chatsAt = Effect.fnUntraced(function* (deal: Deal) {
  const store = yield* SessionStore.Service
  return (yield* store.list({ project: deal.id }))
    .filter((session) => session.location.directory === deal.canonical)
    .map((session) => String(session.id))
    .toSorted()
})

const scopeOf = Effect.fnUntraced(function* (id: Session.ID) {
  return yield* Diligence.scopeFor((yield* Database.Service).db, id, "chat")
})

const base = Effect.fnUntraced(function* () {
  const dir = (yield* tmpdirScoped()).path
  yield* Effect.promise(() => fs.mkdir(path.join(dir, "Deals")))
  return (name: string) => path.join(dir, "Deals", name)
})


const resolve2 = Effect.fnUntraced(function* (directory: string) {
  return (yield* (yield* Project.Service).resolve(AbsolutePath.make(directory), { persist: false })) as Deal
})
// A deal whose files are already there.
const room2 = Effect.fnUntraced(function* (root: string) {
  const deal = yield* resolve(root)
  yield* open(root)
  yield* (yield* Project.Service).update({ projectID: deal.id, name: "Atlas" })
  yield* select(deal, 2000, { folders: ["VDR"], files: ["Model.txt"] })
  yield* observe(deal)
  return deal
})

const { SERVER, FIRST, SECOND, DROP } = process.env as Record<string, string>
const stampsOf = async (root: string) => {
  const out: Record<string, string> = {}
  for (const file of files) {
    const stat = await fs.lstat(path.join(root, file), { bigint: true }).catch((error) => error.code as string)
    out[file] = typeof stat === "string" ? stat : `${DealChanges.stampOf(stat)} links ${stat.nlink}`
  }
  out["(folder)"] = await fs.stat(root, { bigint: true }).then((s) => String(s.ino), (error) => error.code)
  return out
}
const show = (label: string, value: unknown) => console.log("REAL " + label + " " + JSON.stringify(value))
const compare = async (label: string, a: string, b: string) => {
  const [one, two] = [await stampsOf(a), await stampsOf(b)]
  for (const file of Object.keys(one)) show(`${label} ${one[file] === two[file] ? "SAME" : "DIFFERENT"} ${file}`, [one[file], two[file]])
}

it.live("Beacon: files moved into another folder", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const at = (name: string) => path.join(FIRST, "deal", name)
    const old = yield* room(at("Atlas"))
    yield* Effect.promise(() => fs.mkdir(at("Beacon")))
    yield* Effect.promise(() => fs.rename(path.join(at("Atlas"), "VDR"), path.join(at("Beacon"), "VDR")))
    yield* Effect.promise(() => fs.rm(at("Atlas"), { recursive: true }))
    show("Beacon left at the old address", yield* Effect.promise(() => fs.readdir(at("Atlas")).catch((error) => error.code)))
    const inventory = yield* DealChanges.inventory(kv, { id: old.id, directory: old.canonical, canonical: old.canonical })
    const scope = { files: files, folders: ["VDR"], root: AbsolutePath.make(at("Beacon")) } as unknown as Diligence.Scope
    for (const entry of inventory!.entries) {
      const now = yield* Effect.promise(() =>
        fs.lstat(path.join(at("Beacon"), entry.path), { bigint: true }).then(
          (stat) => `${DealChanges.stampOf(stat)} links ${stat.nlink}`,
          (error) => error.code,
        ),
      )
      const read = yield* Effect.promise(() => Diligence.resolveRead(scope, entry.path, "file").catch((error) => String(error)))
      show(`Beacon ${entry.path} [noted, now, read]`, [entry.stamp, now, read])
    }
    show("Beacon folder numbers [noted, old, new]", [
      yield* kv.get(JSON.stringify(["deal_folder", old.id, old.canonical])),
      yield* Effect.promise(() => fs.stat(at("Atlas"), { bigint: true }).then((stat) => String(stat.ino), (error) => error.code)),
      yield* Effect.promise(() => fs.stat(at("Beacon"), { bigint: true }).then((stat) => String(stat.ino), (error) => error.code)),
    ])
    show("Beacon opened", yield* open(at("Beacon")))
  }),
)

it.live("Normal use: files copied to the share, then left alone", () =>
  Effect.promise(async () => {
    const source = await fs.mkdtemp(path.join(require("node:os").tmpdir(), "source-"))
    for (let n = 0; n < 20; n++) await Bun.write(path.join(source, `File ${n}.txt`), "x".repeat(n + 1))
    const target = path.join(FIRST, "deal", "Normal")
    show("Normal copy", Bun.spawnSync(["cp", "-Rp", source, target]).exitCode)
    const look = async () =>
      Promise.all(
        Array.from({ length: 20 }, async (_, n) =>
          DealChanges.stampOf(await fs.lstat(path.join(target, `File ${n}.txt`), { bigint: true })),
        ),
      )
    const first = await look()
    const began = Date.now()
    for (const wait of [2, 10, 20, 30]) {
      await Bun.sleep(wait * 1000)
      const now = await look()
      show(`Normal after ${Math.round((Date.now() - began) / 1000)} s [files whose times differ from the first look, of those not recognised]`, [
        now.filter((stamp, n) => stamp !== first[n]).length,
        now.filter((stamp, n) => !DealChanges.sameStamp(stamp, first[n]!)).length,
      ])
    }
  }),
)
