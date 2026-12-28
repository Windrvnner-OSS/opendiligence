import { expect, spyOn } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Fiber, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Diligence } from "@opencode/core/diligence/scope"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { WorkbookRestore } from "@opencode/core/diligence/qa/restore"
import { Template } from "@opencode/core/diligence/qa/template"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { Project } from "@opencode/core/project"
import { ProjectSchema } from "@opencode/core/project/schema"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Session } from "@opencode/schema/session"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Global.node,
      Database.node,
      Bus.node,
      KV.node,
      Project.node,
      SessionStore.node,
      SessionProjector.node,
    ]),
    [
      Global.node.replace(
        Layer.unwrap(Effect.map(tmpdirScoped().pipe(Effect.orDie), (dir) => Global.layerWith({ data: dir.path }))),
      ),
    ],
  ),
)

const file = "room/Working.xlsx"
const begin = (qa: { file: string; sheet: string; create: boolean } | null) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const kv = yield* KV.Service
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    fs.mkdirSync(path.join(project.canonical, "room"))
    yield* projects.update({
      projectID: project.id,
      selection: { files: [], folders: ["room"], experimental: { qa: qa ? [qa] : [] } },
    })
    const sessionID = Session.ID.make("ses_workbook_created")
    yield* db.insert(SessionTable).values({
      id: sessionID,
      project_id: project.id,
      directory: project.canonical,
      slug: "create",
      version: "test",
    })
    yield* Diligence.bind(db, sessionID)
    const scope = yield* Diligence.check(db, sessionID)
    const pins = [(yield* Effect.promise(() => WorkbookFiles.read(scope, file, true))).pin]
    const staged = yield* Effect.promise(() => WorkbookFiles.prepare(scope, pins, Buffer.from("approved")))
    const call = { sessionID, messageID: SessionMessage.ID.create(), id: "call_create" }
    const pending = yield* db.transaction(() => WorkbookRestore.begin(kv, scope, call, staged, scope.logs[0]))
    return { project, sessionID, scope, pins, staged, call, pending }
  })
const finishes = (qa: Parameters<typeof begin>[0]) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const kv = yield* KV.Service
    const store = yield* SessionStore.Service
    const { project, sessionID, scope, pins, staged, pending } = yield* begin(qa)
    const updates: Project.Info[] = []
    const bus = yield* Bus.Service
    yield* bus.subscribe(ProjectSchema.Event.Updated).pipe(
      Stream.runForEach((event) => Effect.sync(() => updates.push(event.data))),
      Effect.forkScoped({ startImmediately: true }),
    )
    const rollback = yield* db
      .transaction(() =>
        Effect.gen(function* () {
          yield* Effect.promise(() => WorkbookFiles.commit(scope, pins, staged))
          yield* WorkbookRestore.finish(kv, scope, pending)
          return yield* Effect.fail("rollback")
        }),
      )
      .pipe(Effect.flip)
    expect(rollback).toBe("rollback")
    expect(yield* Diligence.check(db, sessionID)).toEqual(scope)
    yield* Effect.yieldNow
    expect(updates).toEqual([])
    const claimed = yield* store.listSuspended()
    expect(claimed).toEqual([])
    yield* WorkbookRestore.recover
    const current = yield* Diligence.check(db, sessionID)
    expect(current.logs).toMatchObject([{ file, sheet: "Q&A", create: false, columns: Template.columns }])
    yield* Effect.yieldNow
    expect(updates.map((info) => info.selection?.experimental?.qa)).toEqual([current.logs])
    yield* WorkbookRestore.recover
    yield* Effect.yieldNow
    expect(updates).toHaveLength(1)
    expect(fs.readFileSync(path.join(project.canonical, file), "utf8")).toBe("approved")
    expect(yield* store.messages({ sessionID })).toEqual([])
  })
it.live("finishes Save As after the turn settled but the binding commit failed", () =>
  finishes({ file, sheet: "Requests", create: true }),
)
it.live("finishes a log created in the chat after the turn settled but the binding commit failed", () => finishes(null))

it.live("an interrupted create says that no log was created", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const { sessionID, call } = yield* begin(null)
    yield* store.claim(sessionID)
    yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID: call.messageID,
      agent: Agent.defaultID,
      model: { id: Model.ID.make("fixture"), providerID: Provider.ID.make("fixture") },
      started: 0,
    })
    const tool = { sessionID, assistantMessageID: call.messageID, id: call.id }
    yield* bus.publish(SessionEvent.Tool.Input.Started, { ...tool, name: "qa_write" })
    yield* bus.publish(SessionEvent.Tool.Called, { ...tool, input: { proposal: "fixture" }, executed: false })
    yield* WorkbookRestore.recover
    expect((yield* store.messages({ sessionID })).find((message) => message.type === "idle")).toMatchObject({
      outcome: "failed",
      error: { message: "Saving was interrupted. The Q&A log was not created." },
    })
  }),
)

it.live("the start removes only the private copies that no save record names", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const global = yield* Global.Service
    const { scope, pending } = yield* begin({ file, sheet: "Requests", create: false })
    const name = () => crypto.randomUUID() + ".xlsx"
    const dir = path.join(global.data, "qa-backups")
    fs.mkdirSync(dir, { mode: 0o700 })
    const [kept, earlier, unreadable] = [name(), name(), name()]
    const { before: _, ...finished } = pending
    // A pending save still needs its own copy and the one of the save before it.
    const previous = { ...finished, backup: earlier }
    yield* kv.set(WorkbookFiles.backupKey(scope, file), { ...pending, backup: kept, before: "changed", previous })
    yield* kv.set(WorkbookFiles.backupKey({ projectId: "other", root: "/other" }, file), { copies: [unreadable] })
    for (const file of [kept, earlier, unreadable, name(), name(), "Notes.xlsx"])
      fs.writeFileSync(path.join(dir, file), "private", { mode: 0o600 })
    yield* WorkbookRestore.recover
    expect(fs.readdirSync(dir).sort()).toEqual([kept, earlier, unreadable, "Notes.xlsx"].sort())
  }),
)

it.live("removing the log says when its private copy can't be deleted, and the next start deletes it", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const projects = yield* Project.Service
    const { project, pending } = yield* begin({ file, sheet: "Requests", create: true })
    const dir = path.join(global.data, "qa-backups")
    fs.mkdirSync(dir, { mode: 0o700 })
    fs.writeFileSync(path.join(dir, pending.backup), "", { mode: 0o600 })
    const remove = (folders: string[]) =>
      projects.update({ projectID: project.id, selection: { files: [], folders, experimental: { qa: [] } } })
    const spy = spyOn(fs.promises, "unlink").mockRejectedValue(Object.assign(new Error("busy"), { code: "EBUSY" }))
    const updated = yield* remove(["room"]).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
    expect(updated.selection?.experimental).toBeUndefined()
    expect(updated.experimental?.notice).toContain("a private copy of the Q&A log could not be deleted")
    expect(fs.readdirSync(dir)).toEqual([pending.backup])
    yield* WorkbookRestore.recover
    expect(fs.readdirSync(dir)).toEqual([])
    expect((yield* remove([])).experimental).toBeUndefined()
  }),
)

it.effect("a share that doesn't answer can't hold up the start after a save that added headings", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const { scope, pending } = yield* begin({ file, sheet: "Requests", create: true })
    const { before: _, ...finished } = pending
    const key = WorkbookFiles.backupKey(scope, file)
    yield* kv.set(key, { ...finished, headings: ["status"] })
    const reached = Promise.withResolvers<void>()
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(fs.promises, "lstat").mockImplementation((() => {
          reached.resolve()
          return new Promise(() => {})
        }) as typeof fs.promises.lstat),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    const starting = yield* Effect.forkChild(WorkbookRestore.recover, { startImmediately: true })
    yield* Effect.promise(() => reached.promise)
    yield* Effect.yieldNow
    yield* TestClock.adjust("5 seconds")
    yield* Fiber.join(starting)
    expect(yield* kv.get(key)).toEqual({ ...finished, headings: ["status"] })
  }),
)

it.live("a failed project notification cannot turn a committed save into a failed write", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    let attempted = false
    const committed = yield* WorkbookRestore.afterCommit.pipe(
      Effect.provideService(Bus.Service, {
        ...bus,
        publish: () => {
          attempted = true
          return Effect.die(new Error("notification unavailable"))
        },
      }),
    )
    yield* committed({ projectID: project.id })
    expect(attempted).toBe(true)
  }),
)

it.live("recovering a log created in chat cannot replace or outlive a newer choice", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const kv = yield* KV.Service
    const { project, scope, pins, staged } = yield* begin(null)
    yield* Effect.promise(() => WorkbookFiles.commit(scope, pins, staged))
    const other = { file: "room/Other.xlsx", sheet: "Questions", create: false }
    const select = (qa: (typeof other)[]) =>
      projects.update({
        projectID: project.id,
        selection: { files: [], folders: ["room"], experimental: { qa } },
      })
    const selection = projects.list().pipe(Effect.map((list) => list.find((p) => p.id === project.id)?.selection))
    const chosen = (yield* select([other])).selection
    yield* WorkbookRestore.recover
    expect(yield* selection).toEqual(chosen)
    expect(yield* kv.get(WorkbookFiles.backupKey(scope, file))).toBeUndefined()
    yield* select([])
    yield* WorkbookRestore.recover
    expect((yield* selection)?.experimental?.qa).toBeUndefined()
    expect(fs.readFileSync(path.join(project.canonical, file), "utf8")).toBe("approved")
  }),
)
