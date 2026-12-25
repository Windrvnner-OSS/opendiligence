import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect, Layer, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { DealChanges } from "@opencode/core/diligence/changes"
import { Diligence } from "@opencode/core/diligence/scope"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Project } from "@opencode/core/project"
import { KV } from "@opencode/core/kv"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Project.node, KV.node, Database.node, Bus.node])),
    Watcher.testLayer,
  ),
)

// Root can list every folder.
const itWithPermissions = process.platform === "win32" || process.getuid?.() === 0 ? it.live.skip : it.live

const room = Effect.gen(function* () {
  const root = (yield* tmpdirScoped()).path
  const projects = yield* Project.Service
  const kv = yield* KV.Service
  const project = yield* projects.resolve(AbsolutePath.make(root))
  const select = (folders: string[], files: string[] = []) =>
    projects.update({ projectID: project.id, selection: { folders, files } })
  const write = (file: string, contents = "confidential") =>
    Effect.promise(() => Bun.write(path.join(root, file), contents))
  const changes = DealChanges.inventory(kv, project).pipe(
    Effect.map((data) => data?.entries.filter((item) => item.change).map((item) => [item.path, item.change])),
  )
  const until = (count: number) =>
    changes.pipe(
      Effect.filterOrFail((items) => items?.length === count),
      Effect.retry(Schedule.spaced("10 millis")),
      Effect.timeout("10 seconds"),
    )
  return { root, project, select, write, changes, until }
})

it.live("opening a deal detects offline changes without a session and excludes archives and links", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    const beacon = yield* room
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.write("VDR/Legal/Notice.pdf")
    yield* beacon.write("VDR/Model.xlsx")
    yield* atlas.select(["VDR", "99_ARCHIVE"])
    yield* beacon.select(["VDR"])
    for (const deal of [atlas, beacon]) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* DealChanges.track(deal.project)
          expect(yield* deal.until(0)).toEqual([])
        }),
      )
    }
    yield* atlas.write("VDR/Model.xlsx", "revised confidential workbook")
    yield* Effect.promise(() => fs.unlink(path.join(atlas.root, "VDR/Legal/Notice.pdf")))
    yield* Effect.promise(() => fs.symlink(beacon.root, path.join(atlas.root, "VDR/link"), "junction"))
    yield* atlas.write("VDR/Archive Policy/New.pdf")
    yield* atlas.write("VDR/Legal/0. Archives/Old.pdf")
    yield* atlas.write("99_ARCHIVE/Old.pdf")
    yield* atlas.write("Private.txt")
    yield* DealChanges.track(atlas.project)
    expect((yield* atlas.until(3))?.sort()).toEqual([
      ["VDR/Archive Policy/New.pdf", "added"],
      ["VDR/Legal/Notice.pdf", "unavailable"],
      ["VDR/Model.xlsx", "revised"],
    ])
    expect(yield* beacon.changes).toEqual([])
    const inventory = yield* DealChanges.inventory(yield* KV.Service, atlas.project)
    expect(JSON.stringify(inventory)).not.toContain("confidential")
  }),
)

it.live("a request for changes names the archive folders it left out and counts their files", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.write("VDR/Legal/0. Archives/Old.pdf")
    yield* atlas.write("VDR/Legal/0. Archives/2024/Older.pdf")
    yield* atlas.write("VDR/Legal/0. Archives/~$Old.docx")
    yield* atlas.write("99_ARCHIVE/Old.pdf")
    yield* Effect.promise(() => fs.mkdir(path.join(atlas.root, "VDR/Archive")))
    yield* atlas.select(["VDR", "99_ARCHIVE"])
    const refresh = yield* DealChanges.track(atlas.project)
    const { archives } = yield* refresh
    expect(archives.toSorted()).toEqual(["99_ARCHIVE", "VDR/Archive", "VDR/Legal/0. Archives"])
    const scope = {
      projectId: atlas.project.id,
      root: atlas.root,
      revision: "",
      files: [],
      folders: ["VDR", "99_ARCHIVE"],
      logs: [],
    }
    const count = Effect.promise((signal) => DealChanges.count(scope, archives, signal))
    // The empty folder has nothing that was left out.
    expect(Object.fromEntries(yield* count)).toEqual({ "99_ARCHIVE": 1, "VDR/Legal/0. Archives": 2 })
    // Stop ends the count.
    const stopped = yield* Effect.promise(() => DealChanges.count(scope, archives, AbortSignal.abort()))
    expect([...stopped.values()]).toEqual([undefined, undefined, undefined])
    // A folder that disappears can't be counted.
    yield* Effect.promise(() => fs.rm(path.join(atlas.root, "99_ARCHIVE"), { recursive: true }))
    expect((yield* count).has("99_ARCHIVE")).toBe(true)
    expect((yield* count).get("99_ARCHIVE")).toBeUndefined()
  }),
)

it.live("restoring a folder with unchanged files preserves their previous observations", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    yield* atlas.write("VDR/Initial.pdf")
    yield* atlas.select(["VDR"])
    const refresh = yield* DealChanges.track(atlas.project)
    yield* atlas.until(0)
    yield* atlas.write("VDR/New.pdf")
    const before = yield* refresh
    expect(yield* atlas.changes).toEqual([["VDR/New.pdf", "added"]])

    // Moving the folder leaves the files' own metadata intact.
    const folder = path.join(atlas.root, "VDR")
    const offline = path.join(atlas.root, "Offline")
    yield* Effect.promise(() => fs.rename(folder, offline))
    const missing = yield* refresh
    expect(yield* atlas.changes).toEqual([
      ["VDR/Initial.pdf", "unavailable"],
      ["VDR/New.pdf", "unavailable"],
    ])
    expect(yield* refresh).toEqual(missing)
    yield* Effect.promise(() => fs.rename(offline, folder))
    expect(yield* refresh).toEqual(before)
  }),
)

it.live("keeps the time of the first check, also for a deal that an earlier version checked", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    const kv = yield* KV.Service
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.select(["VDR"])
    const before = Date.now()
    const refresh = yield* DealChanges.track(atlas.project)
    const first = yield* refresh
    expect(first.since).toBeGreaterThanOrEqual(before)
    expect(first.entries.map((entry) => entry.change)).toEqual([null])
    yield* atlas.write("VDR/Model.xlsx", "revised")
    expect((yield* refresh).since).toBe(first.since)
    const { since: _, ...inventory } = (yield* DealChanges.inventory(kv, atlas.project))!
    const entries = inventory.entries.map((entry) => ({ ...entry, at: 1_000 }))
    yield* kv.set(DealChanges.key(atlas.project), { ...inventory, files: [], folders: ["VDR"], entries })
    expect((yield* refresh).since).toBe(1_000)
  }),
)

it.live("checks again when the selection changes during a check", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    const kv = yield* KV.Service
    const watcher = yield* Watcher.Service
    // Without an event, only the request below checks the deal.
    const select = (folders: string[]) =>
      kv.set(Diligence.selectionKey(atlas.project.id, atlas.project.directory), { folders, files: [], revision: "1" })
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.write("Fees/Fee.pdf")
    const refresh = yield* DealChanges.track(atlas.project).pipe(
      // A check starts watching folders after it has read the selection.
      Effect.provideService(Watcher.Service, {
        subscribe: (input) => select(["VDR", "Fees"]).pipe(Effect.andThen(watcher.subscribe(input))),
      }),
    )
    yield* select(["VDR"])
    expect((yield* refresh).entries.map((entry) => entry.path)).toEqual(["Fees/Fee.pdf", "VDR/Model.xlsx"])
  }),
)

it.live("names selected files and folders that it could not check", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.select(["VDR", "Offline"], ["Gone.pdf"])
    const refresh = yield* DealChanges.track(atlas.project)
    expect((yield* refresh).unread).toEqual(["Gone.pdf", "Offline"])
  }),
)

it.live("names links without following them, also before the first check and after the selection changed", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    const beacon = yield* room
    yield* beacon.write("Secret.pdf")
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.write("Fees/Archive/Old.pdf")
    const link = (name: string) =>
      Effect.promise(() => fs.symlink(beacon.root, path.join(atlas.root, name), "junction"))
    yield* Effect.forEach(["VDR/Legal", "Fees/Tax", "Fees/Archive/Older", "Linked"], link)
    const scope = {
      projectId: atlas.project.id,
      root: atlas.root,
      folders: ["VDR", "Linked"],
      files: [],
      logs: [],
      revision: "1",
    }
    expect(yield* DealChanges.links(scope, ".")).toEqual(["Linked", "VDR/Legal"])
    yield* atlas.select(["VDR", "Linked"])
    const refresh = yield* DealChanges.track(atlas.project)
    expect(yield* refresh).toMatchObject({ links: ["Linked", "VDR/Legal"], unread: [] })
    yield* link("VDR/HR")
    // A search uses what the last check found.
    expect(yield* DealChanges.links(scope, ".")).toEqual(["Linked", "VDR/Legal"])
    yield* refresh
    expect(yield* DealChanges.links(scope, "VDR")).toEqual(["VDR/HR", "VDR/Legal"])
    expect(yield* DealChanges.links({ ...scope, folders: ["Fees"] }, ".")).toEqual(["Fees/Tax"])
  }),
)

itWithPermissions("names a folder that it could not list", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.write("VDR/Legal/Notice.pdf")
    yield* atlas.select(["VDR"])
    const locked = path.join(atlas.root, "VDR/Legal")
    yield* Effect.acquireRelease(
      Effect.promise(() => fs.chmod(locked, 0o000)),
      () => Effect.promise(() => fs.chmod(locked, 0o755)),
    )
    const refresh = yield* DealChanges.track(atlas.project)
    expect((yield* refresh).unread).toEqual(["VDR/Legal"])
    // Its files were there before, so they are not reported as added.
    yield* Effect.promise(() => fs.chmod(locked, 0o755))
    expect((yield* refresh).unread).toEqual([])
    expect(yield* atlas.changes).toEqual([["VDR/Legal/Notice.pdf", "newly_accessible"]])
  }),
)

it.live("a replacement in a granted folder is revised and withdrawing the grant forgets missing paths", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    const file = "VDR/forecast.txt"
    const remove = Effect.promise(() => fs.unlink(path.join(atlas.root, file)))
    yield* atlas.write(file)
    yield* atlas.select(["VDR"])
    const refresh = yield* DealChanges.track(atlas.project)
    yield* atlas.until(0)
    yield* remove
    yield* refresh
    expect(yield* atlas.changes).toEqual([[file, "unavailable"]])
    yield* atlas.write(file, "replacement forecast")
    yield* refresh
    expect(yield* atlas.changes).toEqual([[file, "revised"]])

    yield* remove
    yield* refresh
    yield* atlas.select([])
    expect((yield* refresh).entries).toEqual([])
    expect((yield* DealChanges.inventory(yield* KV.Service, atlas.project))?.entries).toEqual([])
    yield* atlas.write(file)
    yield* atlas.select(["VDR"])
    yield* refresh
    expect(yield* atlas.changes).toEqual([[file, "newly_accessible"]])
  }),
)

it.live("office lock and temporary files never show up as changes", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.select(["VDR"])
    const refresh = yield* DealChanges.track(atlas.project)
    yield* atlas.until(0)
    for (const scratch of [
      "~$Model.xlsx",
      ".~lock.Model.xlsx#",
      "._Model.xlsx",
      ".DS_Store",
      "Thumbs.db",
      "~WRL0001.tmp",
    ])
      yield* atlas.write("VDR/" + scratch)
    yield* atlas.write("VDR/New.pdf")
    yield* refresh
    expect(yield* atlas.changes).toEqual([["VDR/New.pdf", "added"]])
    const inventory = yield* DealChanges.inventory(yield* KV.Service, atlas.project)
    expect(inventory?.entries.map((entry) => entry.path)).toEqual(["VDR/Model.xlsx", "VDR/New.pdf"])
  }),
)

it.live("scratch files that an earlier version recorded are forgotten, not reported as deleted", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    const kv = yield* KV.Service
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.write("VDR/.DS_Store")
    yield* atlas.select(["VDR"])
    const refresh = yield* DealChanges.track(atlas.project)
    yield* atlas.until(0)
    // Earlier versions listed every file.
    const [saved] = yield* KV.scanAll(kv, '["deal_changes",')
    const inventory = yield* DealChanges.inventory(kv, atlas.project)
    const scratch = [
      { path: "VDR/.DS_Store", stamp: "1:1:1:1", at: 1, change: null },
      { path: "VDR/~$Model.xlsx", stamp: null, at: 1, change: "unavailable" },
    ]
    yield* kv.set(saved!.key, { ...inventory!, entries: [...inventory!.entries, ...scratch] })
    expect((yield* refresh).entries.map((entry) => entry.path)).toEqual(["VDR/Model.xlsx"])
    expect(yield* atlas.changes).toEqual([])
  }),
)

// A network share may send no alert for a colleague's edit. File times are checked on a timer.
it.effect("a colleague's edit shows up without a file-change alert", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    yield* atlas.write("VDR/Model.xlsx")
    yield* atlas.select(["VDR"])
    yield* DealChanges.track(atlas.project)
    const settled = (count: number) =>
      Effect.gen(function* () {
        for (let tries = 0; tries < 500; tries++) {
          const items = yield* atlas.changes
          if (items?.length === count) return items
          yield* Effect.promise(() => Bun.sleep(10))
        }
        return yield* atlas.changes
      })
    expect(yield* settled(0)).toEqual([])
    yield* atlas.write("VDR/Model.xlsx", "revised by a colleague")
    yield* atlas.write("VDR/Added.pdf")
    yield* TestClock.adjust("31 seconds")
    expect((yield* settled(2))?.sort()).toEqual([
      ["VDR/Added.pdf", "added"],
      ["VDR/Model.xlsx", "revised"],
    ])
  }),
)

it.live("live subscriptions follow the selection and distinguish uploads from grants", () =>
  Effect.gen(function* () {
    const atlas = yield* room
    const watcher = yield* Watcher.Test
    yield* atlas.write("VDR/Initial.pdf")
    yield* atlas.write("Memo.txt")
    yield* atlas.select(["VDR"], ["Memo.txt"])
    const refresh = yield* DealChanges.track(atlas.project)
    yield* atlas.until(0)
    expect(yield* watcher.subscriptions()).toContainEqual({ type: "directory", path: path.join(atlas.root, "VDR") })
    expect(yield* watcher.subscriptions()).toContainEqual({
      type: "entries",
      path: atlas.root,
      names: ["Memo.txt", "VDR"],
    })
    yield* atlas.write("VDR/Legal/New.pdf")
    yield* atlas.write("Memo.txt", "revised")
    yield* watcher.emit({ path: path.join(atlas.root, "VDR/Legal/New.pdf"), type: "create" })
    yield* watcher.emit({ path: path.join(atlas.root, "Memo.txt"), type: "update" })
    expect((yield* atlas.until(2))?.sort()).toEqual([
      ["Memo.txt", "revised"],
      ["VDR/Legal/New.pdf", "added"],
    ])
    yield* atlas.write("Fees/Schedule.pdf")
    yield* atlas.select(["VDR", "Fees"], ["Memo.txt"])
    expect(yield* atlas.until(3)).toContainEqual(["Fees/Schedule.pdf", "newly_accessible"])
    yield* atlas.select(["Fees"])
    expect(yield* atlas.until(1)).toEqual([["Fees/Schedule.pdf", "newly_accessible"]])
    yield* atlas.write("VDR/After withdrawal.pdf")
    yield* watcher.emit({ path: path.join(atlas.root, "VDR/After withdrawal.pdf"), type: "create" })
    yield* refresh
    expect(yield* atlas.changes).toEqual([["Fees/Schedule.pdf", "newly_accessible"]])
    yield* atlas.select(["Fees", "VDR"])
    expect(yield* atlas.until(4)).toContainEqual(["VDR/After withdrawal.pdf", "newly_accessible"])
  }),
)

// Windows keeps a project folder's typed casing when it differs from the disk only in case (FSUtil resolve).
;(process.platform === "win32" ? it.live : it.live.skip)("a deal opened in another case is watched and tracked", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const parent = yield* Effect.promise(() => fs.realpath(tmp.path))
    yield* Effect.promise(() => Bun.write(path.join(parent, "Atlas", "VDR", "Model.xlsx"), "model"))
    const projects = yield* Project.Service
    const kv = yield* KV.Service
    const watcher = yield* Watcher.Test
    const project = yield* projects.resolve(AbsolutePath.make(path.join(parent, "atlas")))
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    const until = (count: number) =>
      DealChanges.inventory(kv, project).pipe(
        Effect.map((data) => data?.entries.filter((item) => item.change).map((item) => [item.path, item.change])),
        Effect.filterOrFail((items) => items?.length === count),
        Effect.retry(Schedule.spaced("10 millis")),
        Effect.timeout("10 seconds"),
      )
    yield* DealChanges.track(project)
    yield* until(0)
    expect(yield* watcher.subscriptions()).toContainEqual({
      type: "directory",
      path: path.join(project.directory, "VDR"),
    })
    yield* Effect.promise(() => Bun.write(path.join(parent, "Atlas", "VDR", "New.pdf"), "new"))
    yield* watcher.emit({ path: path.join(project.directory, "VDR", "New.pdf"), type: "create" })
    expect(yield* until(1)).toEqual([["VDR/New.pdf", "added"]])
  }),
)
