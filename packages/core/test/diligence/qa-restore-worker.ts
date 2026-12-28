import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Session } from "@opencode/schema/session"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { Diligence } from "@opencode/core/diligence/scope"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { Installation } from "@opencode/core/diligence/installation"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionTable } from "@opencode/core/session/sql"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { restoreWorkbook } from "./qa-file-steps"
import { WorkbookRestore } from "@opencode/core/diligence/qa/restore"
import { Template } from "@opencode/core/diligence/qa/template"

const [phase, scenario, root] = process.argv.slice(2)
assert(root && (phase === "interrupt" || phase === "restart"))
const data = path.join(root, "data")
const projectRoot = AbsolutePath.make(path.join(root, "project"))
const file = "Working.xlsx"
// The second save adds a Status heading.
const columns = { ...Template.columns, status: null }
const firstSave = path.join(root, "first-save")
const receiptFile = path.join(root, "installation.json")
const installation = JSON.stringify({
  id: "00000000-0000-4000-8000-000000000001",
  state: "locked",
  connection: {
    providerID: "openai",
    method: "key",
    baseURL: "https://api.openai.com/v1",
    credentialID: "crd_qa_restore",
    identity: "synthetic-workbook-test",
  },
})
if (phase === "interrupt") {
  fs.mkdirSync(data, { mode: 0o700 })
  fs.writeFileSync(receiptFile, installation, { mode: 0o600 })
}
assert.equal(
  (
    await Installation.protect(receiptFile, {
      read: async () => Hash.sha256(installation),
      save: async () => assert.fail("The workbook operation must not change the installation"),
    })
  )?.state,
  "locked",
)

const layer = AppNodeBuilder.build(
  LayerNode.group([
    Global.node,
    Database.node,
    Bus.node,
    SessionProjector.node,
    SessionStore.node,
    KV.node,
    Project.node,
    Agent.node,
    FileAccess.node,
    FileMutation.node,
    Permission.node,
  ]),
  [
    Global.node.replace(Global.layerWith({ data })),
    Database.node.replace(Database.configured({ path: "workbook-restart.db" })),
    Location.node.replace(Location.boundNode({ directory: projectRoot })),
  ],
)

await Effect.runPromise(
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const kv = yield* KV.Service
    const projects = yield* Project.Service
    const store = yield* SessionStore.Service
    const bus = yield* Bus.Service
    const project = yield* projects.resolve(projectRoot)
    const session = Session.ID.make("ses_qa_restore")
    const behavior = { behavior: "immediate" } as const
    if (phase === "interrupt") {
      const info = (yield* projects.list()).find((entry) => entry.id === project.id)
      assert(info)
      // Seed the accepted selection. These tests exercise persistence and byte replacement after workbook validation.
      yield* Diligence.update(kv, info, {
        files: [file],
        folders: [],
        experimental: { qa: [{ file, sheet: "Questions", create: false, columns }] },
      })
      yield* db.insert(SessionTable).values({
        id: session,
        project_id: project.id,
        directory: projectRoot,
        slug: "workbook-restart",
        version: "test",
      })
      yield* Diligence.bind(db, session)
    }

    const scope = yield* Diligence.scopeFor(db, session)
    assert(scope?.logs.length)
    const key = WorkbookFiles.backupKey(scope, file)
    if (phase === "interrupt") {
      const save = Effect.fnUntraced(function* (name: "approved" | "pending") {
        const pins = [(yield* Effect.promise(() => WorkbookFiles.read(scope, file))).pin]
        const staged = yield* Effect.promise(() =>
          WorkbookFiles.prepare(scope, pins, fs.readFileSync(path.join(root, name))),
        )
        const call = { sessionID: session, messageID: SessionMessage.ID.make("msg_" + name), id: "call_" + name }
        // Simulate the pending record left by an older version that could add headings.
        const pending = yield* db.transaction(
          () =>
            Effect.gen(function* () {
              const current = yield* WorkbookRestore.begin(kv, scope, call, staged, scope.logs[0])
              if (name !== "pending") return current
              const legacy = { ...current, headings: ["status" as const] }
              yield* kv.set(key, legacy)
              return legacy
            }),
          behavior,
        )
        if (name === "pending" && scenario === "before-replace") process.exit(42)
        const lock = yield* Effect.promise(async () => {
          const original = await WorkbookFiles.verifyPin(scope, pins[0]!)
          if (name === "pending" && scenario === "copying") {
            const open = fs.promises.open
            fs.promises.open = async (file, flags, mode) => {
              const handle = await open(file, flags, mode)
              if (flags !== "wx") return handle
              fs.writeFileSync(file, original.subarray(0, 2))
              process.exit(42)
            }
          }
          await WorkbookFiles.archive(scope, pins[0]!, staged, original)
          if (name === "pending" && scenario === "archived") process.exit(42)
          return WorkbookFiles.settle(scope, pins, staged)
        })
        const saved = yield* db.transaction(
          () =>
            Effect.gen(function* () {
              yield* Effect.promise(() => WorkbookFiles.commit(scope, pins, staged))
              if (name === "pending" && scenario !== "before-commit" && scenario !== "after-commit") process.exit(42)
              const finished = yield* WorkbookRestore.finish(kv, scope, pending)
              if (name === "pending" && scenario === "before-commit") process.exit(42)
              return finished
            }),
          behavior,
        )
        if (name === "pending" && scenario === "after-commit") process.exit(42)
        yield* Effect.promise(async () => lock?.close())
        yield* WorkbookRestore.retire(data, saved.previous)
        return saved.id
      })

      fs.writeFileSync(firstSave, yield* save("approved"))
      yield* store.claim(session)
      yield* bus.publish(SessionEvent.Execution.Started, { sessionID: session })
      const assistantMessageID = SessionMessage.ID.make("msg_pending")
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID: session,
        assistantMessageID,
        agent: Agent.defaultID,
        model: { id: Model.ID.make("fixture"), providerID: Provider.ID.make("fixture") },
        started: 0,
      })
      const call = { sessionID: session, assistantMessageID, id: "call_pending" }
      yield* bus.publish(SessionEvent.Tool.Input.Started, { ...call, name: "qa_write" })
      yield* bus.publish(SessionEvent.Tool.Called, { ...call, input: { proposal: "fixture" }, executed: false })

      yield* save("pending")
      assert.fail("The workbook save missed its interruption point")
    }

    const previous = fs.readFileSync(firstSave, "utf8")
    const record = yield* kv.get(key)
    assert(record && typeof record === "object" && "id" in record)
    assert(typeof record.id === "string")
    assert.notEqual(record.id, previous)
    if (scenario !== "after-commit") {
      assert("previous" in record && record.previous && typeof record.previous === "object" && "id" in record.previous)
      assert.equal(record.previous.id, previous)
    }
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.defaultID, (agent) => {
        agent.permissions = [
          { action: "read", resource: file, effect: "allow" },
          { action: "qa_write", resource: file, effect: "ask" },
        ]
      }),
    )
    const restore = yield* WorkbookRestore.make
    const saved = Diligence.scopeFor(db, session).pipe(Effect.map((scope) => scope?.logs[0]?.columns))
    if (scenario === "revoked") {
      yield* projects.update({ projectID: project.id, selection: { files: [], folders: [] } })
      assert(!(yield* Diligence.scopeFor(db, session))?.logs.length)
      assert.equal(yield* kv.get(key), undefined)
      assert.equal(yield* restore(session, previous), "stale")
      return
    }

    assert.deepEqual(yield* store.listSuspended(), [session])
    yield* WorkbookRestore.recover
    assert.deepEqual(yield* store.listSuspended(), [])
    const messages = yield* store.messages({ sessionID: session })
    assert.equal(messages.filter((message) => message.type === "assistant").length, 1)
    assert(!messages.some((message) => message.type === "synthetic"))
    const assistant = messages.find((message) => message.type === "assistant")
    const part = assistant?.content.find((part) => part.type === "tool")
    const idle = messages.find((message) => message.type === "idle")
    yield* WorkbookRestore.recover
    assert.deepEqual(yield* store.messages({ sessionID: session }), messages)
    const untouched = scenario === "before-replace" || scenario === "copying" || scenario === "archived"
    if (scenario === "external-edit" || untouched) {
      assert.equal(part?.state.status, "error")
      assert.deepEqual(yield* saved, columns)
      assert(idle?.outcome === "failed")
      if (untouched) {
        assert.match(idle.error?.message ?? "", /original workbook is unchanged/)
        assert.equal(yield* restore(session, previous), "restored")
      } else {
        assert.match(idle.error?.message ?? "", /Could not confirm/)
        assert.notEqual(yield* restore(session, previous), "restored")
        assert.notEqual(yield* restore(session, record.id), "restored")
      }
      return
    }
    assert.equal(idle?.outcome, "interrupted")
    assert(part?.state.status === "completed")
    assert.deepEqual(part.state.metadata?.restore, { id: record.id, file })
    assert(assistant?.content.some((part) => part.type === "text" && part.text.includes("workbook was saved")))
    assert.equal(yield* restore(session, previous), "stale")
    assert.deepEqual(yield* saved, Template.columns)
    const latest = yield* Diligence.scopeFor(db, session)
    assert(latest?.logs[0])
    // The banker chose a column in Settings after the save, and the added heading for another field.
    const chosen = { ...columns, status: "State", priority: "Status" }
    if (scenario === "after-commit") yield* Diligence.saveLog(kv, latest, { ...latest.logs[0], columns: chosen })
    if (scenario === "before-commit") {
      // Restore stopped after it put the file back.
      const backup = (yield* kv.get(key)) as WorkbookFiles.Prepared
      assert.equal(yield* Effect.promise(() => restoreWorkbook(latest, backup, data)), "restored")
      yield* WorkbookRestore.recover
    } else assert.equal(yield* restore(session, record.id), "restored")
    assert.deepEqual(yield* saved, scenario === "after-commit" ? { ...chosen, priority: null } : columns)
    assert.equal(yield* restore(session, record.id), "stale")
  }).pipe(Effect.scoped, Effect.provide(layer)),
)
