import { expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Layer, Stream } from "effect"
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
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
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
const finishes = (qa: { file: string; sheet: string; create: boolean } | null) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const kv = yield* KV.Service
    const projects = yield* Project.Service
    const store = yield* SessionStore.Service
    const global = yield* Global.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    fs.mkdirSync(path.join(project.canonical, "room"))
    yield* projects.update({
      projectID: project.id,
      selection: { files: [], folders: ["room"], experimental: { qa } },
    })
    const sessionID = Session.ID.make("ses_workbook_created")
    yield* db.insert(SessionTable).values({
      id: sessionID,
      project_id: project.id,
      directory: project.canonical,
      slug: "create",
      version: "test",
    })
    yield* Diligence.bind(db, sessionID, project.id, project.canonical)
    const scope = yield* Diligence.check(db, sessionID)
    const pins = [WorkbookFiles.read(scope, file, true).pin]
    const staged = WorkbookFiles.prepare(scope, pins, Buffer.from("approved"))
    const call = { sessionID, messageID: SessionMessage.ID.create(), id: "call_create" }
    const pending = yield* db.transaction(() => WorkbookRestore.begin(kv, scope, call, staged))
    const updates: Project.Info[] = []
    const bus = yield* Bus.Service
    yield* bus.subscribe(ProjectSchema.Event.Updated).pipe(
      Stream.runForEach((event) => Effect.sync(() => updates.push(event.data))),
      Effect.forkScoped({ startImmediately: true }),
    )
    const rollback = yield* db
      .transaction(() =>
        Effect.gen(function* () {
          WorkbookFiles.commit(scope, pins, staged, global.data)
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
    expect(current.qa).toMatchObject({ file, sheet: "Q&A", create: false, columns: Template.columns })
    yield* Effect.yieldNow
    expect(updates.map((info) => info.selection?.experimental?.qa)).toEqual([current.qa])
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
