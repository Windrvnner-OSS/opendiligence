// Drives the real qa_write tool in its own process, started by qa-save.test.ts with a stand-in workbook engine.
import { afterAll, expect, spyOn } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Exit, Fiber, Schedule } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { WorkbookRestore } from "@opencode/core/diligence/qa/restore"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { offlineModels } from "../fixture/models"
import { promptLocationNode } from "../fixture/prompt-location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { toolIdentity } from "../lib/tool"

const room = await tmpdir()
afterAll(() => room[Symbol.asyncDispose]())

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Agent.node,
      SessionInbox.node,
      Bus.node,
      Database.node,
      KV.node,
      Global.node,
      Permission.node,
      FileAccess.node,
      FileMutation.node,
      Project.node,
      Session.node,
      SessionContext.node,
      PluginSupervisor.node,
      Plugin.node,
      Location.node,
    ]),
    [
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make(room.path) })),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Bus.node.replace(Bus.configured({ persist: true })),
      Config.node.replace(Config.testLayer([])),
      offlineModels,
    ],
  ),
)

const book = (rows: Record<string, string | number>) =>
  JSON.stringify([
    {
      name: "Requests",
      visibility: "visible",
      editable: true,
      internal: false,
      lastHidden: 0,
      merged: [],
      formulas: [],
      cells: { A1: "Number", B1: "Question", C1: "Answer", D1: "Status", ...rows },
    },
  ])

// A deal with one open request for each save a test makes, in a chat where the banker just asked for a save.
const dealWith = Effect.fnUntraced(function* (log: string | Uint8Array) {
  const projects = yield* Project.Service
  const sessions = yield* Session.Service
  const context = yield* SessionContext.Service
  const location = yield* Location.Service
  const kv = yield* KV.Service
  const bus = yield* Bus.Service
  const permission = yield* Permission.Service
  const global = yield* Global.Service
  yield* Plugin.awaitActivation
  const project = yield* projects.resolve(location.directory)
  const folder = path.join(project.canonical, "Deal")
  const backups = path.join(global.data, "qa-backups")
  const workbook = path.join(folder, "Log.xlsx")
  yield* Effect.sync(() => {
    for (const dir of [folder, backups]) fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(folder)
    fs.writeFileSync(workbook, log)
    fs.writeFileSync(path.join(project.canonical, "Notes.txt"), "notes")
  })
  const qa = { file: "Deal/Log.xlsx", sheet: "Requests", create: false }
  // Changing the selection pauses this chat instead of ending it, so Restore can be tried afterwards.
  const select = (files: string[], folders: string[]) =>
    projects.update({ projectID: project.id, selection: { files, folders } }, { liveAccessExpansion: true })
  yield* select([], [])
  yield* select(["Notes.txt"], ["Deal"])
  // The log is confirmed from a folder that is already selected. Later selections keep it.
  yield* projects.update({
    projectID: project.id,
    selection: { files: ["Notes.txt"], folders: ["Deal"], experimental: { qa } },
  })
  const { id: sessionID } = yield* sessions.create({ location })
  const messageID = SessionMessage.ID.create()
  const selected = yield* context.select(sessionID)
  const inboxID = SessionMessage.ID.create()
  yield* sessions.prompt({ id: inboxID, sessionID, text: "Save it.", resume: false })
  yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })
  yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
  yield* bus.publish(SessionEvent.Step.Started, {
    sessionID,
    assistantMessageID: messageID,
    agent: Agent.defaultID,
    model: { id: Model.ID.make("fixture"), providerID: Provider.ID.make("fixture") },
    started: 0,
  })
  const call = (name: string, input: unknown) =>
    selected.tools
      .execute({ ...toolIdentity, messageID, sessionID, call: { type: "tool-call", name, id: name, input } })
      .pipe(
        Effect.map((result) => {
          const [part] = result.content ?? []
          return {
            data: JSON.parse(part?.type === "text" ? part.text : "null"),
            restore: result.metadata?.restore as { id: string } | undefined,
          }
        }),
      )
  const approve = permission.forSession(sessionID).pipe(
    Effect.filterOrFail((requests) => requests.length > 0),
    Effect.retry(Schedule.spaced("5 millis")),
    Effect.flatMap(([request]) => permission.reply({ requestID: request!.id, reply: "once" })),
  )
  const save = Effect.fnUntraced(function* (cell: string, value: string) {
    const { inspection } = (yield* call("qa_inspect", {})).data
    const { proposal } = (yield* call("qa_propose", { inspection, edits: [{ cell, value }] })).data
    yield* Effect.forkScoped(approve)
    return yield* call("qa_write", { proposal })
  })
  return {
    select,
    save,
    message: sessions.prompt({ sessionID, text: "Thanks.", resume: false }),
    restore: (id: string) => Effect.flatMap(WorkbookRestore.make, (restore) => restore(sessionID, id)),
    // Everything a save leaves behind.
    left: Effect.gen(function* () {
      const record = yield* kv.get(JSON.stringify(["qa.lastSave", project.id, project.canonical]))
      const list = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])
      return {
        folder: list(folder),
        archived: list(path.join(folder, "Archive")).length,
        backups: list(backups).length,
        answers: ["C2", "C3"].map((cell) => JSON.parse(fs.readFileSync(workbook, "utf8"))[0].cells[cell]),
        record: record && typeof record === "object" && "id" in record && !("before" in record) ? record.id : record,
      }
    }),
    workbook,
    folder,
    backups,
  }
})
const deal = dealWith(
  book({
    A2: 1,
    B2: "Provide the schedule.",
    D2: "Open",
    A3: 2,
    B3: "Provide the ledger.",
    D3: "Open",
  }),
)

// Stops the save at one of its file operations until the test continues it, the way a slow share would.
const holdAt = (matches: (file: string, flags: unknown) => boolean) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const reached = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      const created: string[] = []
      const open = fs.promises.open
      const spy = spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
        const handle = await open(file, flags, mode)
        if (flags === "wx+") created.push(path.dirname(String(file)))
        if (!matches(String(file), flags)) return handle
        reached.resolve()
        await released.promise
        return handle
      })
      return {
        // Where files were created after the hold began.
        created,
        reached: Effect.promise(() => reached.promise).pipe(Effect.andThen(Effect.sync(() => (created.length = 0)))),
        release: Effect.sync(() => released.resolve()),
        restore: () => {
          released.resolve()
          spy.mockRestore()
        },
      }
    }),
    (held) => Effect.sync(held.restore),
  )

// The share has replaced the workbook, but its reply is still on the way.
const holdRename = Effect.acquireRelease(
  Effect.sync(() => {
    const reached = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const rename = fs.promises.rename
    const spy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      await rename(from, to)
      reached.resolve()
      await released.promise
    })
    return {
      reached: Effect.promise(() => reached.promise),
      release: Effect.sync(() => released.resolve()),
      restore: () => {
        released.resolve()
        spy.mockRestore()
      },
    }
  }),
  (held) => Effect.sync(held.restore),
)

const staging = (file: string) => path.basename(file).startsWith(".qa-")
// What the save does with the original once it is recorded: read it again, then write each copy.
const steps = {
  "reading the original": (file: string, flags: unknown) =>
    path.basename(file) === "Log.xlsx" && flags !== "r+" && fs.readdirSync(path.dirname(file)).some(staging),
  "writing the private backup": (file: string, flags: unknown) =>
    flags === "wx+" && path.basename(path.dirname(file)) === "qa-backups",
  "writing the Archive copy": (file: string, flags: unknown) =>
    flags === "wx+" && path.basename(path.dirname(file)) === "Archive",
}
type Room = Effect.Success<typeof deal>

// Saves once, then changes something while a second save is at `step`.
const interfere = Effect.fnUntraced(function* (
  room: Room,
  step: keyof typeof steps,
  change: Effect.Effect<unknown, unknown>,
) {
  const first = yield* room.save("C2", "First")
  const held = yield* holdAt(steps[step])
  const saving = yield* Effect.forkScoped(room.save("C3", "Second"))
  yield* held.reached
  yield* change
  yield* held.release
  return { first: first.restore!.id, second: yield* Fiber.await(saving), created: held.created }
})

it.live("Stop while the copy is staged leaves nothing behind and saves nothing", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const held = yield* holdAt((file, flags) => staging(file) && flags === "wx+")
    const saving = yield* Effect.forkScoped(room.save("C2", "First"))
    yield* held.reached
    const stopping = yield* Effect.forkScoped(Fiber.interrupt(saving), { startImmediately: true })
    yield* held.release
    yield* Fiber.join(stopping)
    expect(yield* room.left).toEqual({
      folder: ["Log.xlsx"],
      archived: 0,
      backups: 0,
      answers: [undefined, undefined],
      record: undefined,
    })
  }),
)

for (const step of ["reading the original", "writing the private backup", "writing the Archive copy"] as const)
  it.live(`withdrawing the log while ${step} stops the save and leaves no copy of it`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      const { second, created } = yield* interfere(room, step, room.select(["Notes.txt"], []))
      expect(Exit.isFailure(second)).toBe(true)
      expect(created).toEqual([])
      // The Archive keeps the copy from the first save.
      expect(yield* room.left).toEqual({
        folder: ["Archive", "Log.xlsx"],
        archived: 1,
        backups: 0,
        answers: ["First", undefined],
        record: undefined,
      })
    }),
  )

it.live("withdrawing another file stops the save and keeps Restore for the save before it", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const { first, second } = yield* interfere(room, "writing the Archive copy", room.select([], ["Deal"]))
    expect(Exit.isFailure(second)).toBe(true)
    const left = { folder: ["Archive", "Log.xlsx"], archived: 1, backups: 1, answers: ["First", undefined] }
    expect(yield* room.left).toEqual({ ...left, record: first })
    expect(yield* room.restore(first)).toBe("restored")
    expect(yield* room.left).toEqual({ ...left, backups: 0, answers: [undefined, undefined], record: undefined })
  }),
)

it.live("a colleague's edit while the original is copied stops the save and stays", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const edit = Effect.sync(() =>
      fs.writeFileSync(room.workbook, book({ A2: 1, B2: "Provide the schedule.", C2: "Colleague" })),
    )
    const { first, second } = yield* interfere(room, "writing the Archive copy", edit)
    expect(Exit.isFailure(second)).toBe(true)
    expect(yield* room.left).toEqual({
      folder: ["Archive", "Log.xlsx"],
      archived: 1,
      backups: 1,
      answers: ["Colleague", undefined],
      record: first,
    })
  }),
)

for (const step of ["reading the original", "writing the Archive copy"] as const)
  it.live(`a new message while ${step} does not refuse the approved save`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      const { second } = yield* interfere(room, step, room.message)
      if (Exit.isFailure(second)) return yield* second
      const id = second.value.restore!.id
      const left = { folder: ["Archive", "Log.xlsx"], archived: 2, backups: 1, answers: ["First", "Second"] }
      expect(yield* room.left).toEqual({ ...left, record: id })
      expect(yield* room.restore(id)).toBe("restored")
      expect(yield* room.left).toEqual({ ...left, backups: 0, answers: ["First", undefined], record: undefined })
    }),
  )

// The desktop app gives up on a slow Restore by closing the request, which interrupts it on the server.
for (const held of ["staging", "replacing"] as const)
  it.live(`a Restore request cut off while ${held} the earlier version still finishes`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      const first = yield* room.save("C2", "First")
      const slow = yield* held === "staging" ? holdAt((file, flags) => staging(file) && flags === "wx+") : holdRename
      const restoring = yield* Effect.forkScoped(room.restore(first.restore!.id))
      yield* slow.reached
      const stopping = yield* Effect.forkScoped(Fiber.interrupt(restoring), { startImmediately: true })
      yield* slow.release
      yield* Fiber.join(stopping)
      expect(yield* room.left).toEqual({
        folder: ["Archive", "Log.xlsx"],
        archived: 1,
        backups: 0,
        answers: [undefined, undefined],
        record: undefined,
      })
    }),
  )

const installed = process.env.FORMULAS ? it.live : it.live.skip
installed("a save keeps every formula as it is and has Excel calculate them", () =>
  Effect.gen(function* () {
    const source = path.join(import.meta.dir, "formulas.xlsx")
    const read = (file: string) =>
      Effect.promise(async () => ({
        formulas: (await Bun.$`unzip -p ${file} xl/worksheets/sheet1.xml`.text()).match(/<c [^>]*><f>.*?<\/c>/g),
        settings: (await Bun.$`unzip -p ${file} xl/workbook.xml`.text()).match(/<calcPr.*?>/)?.[0],
      }))
    const { formulas } = yield* read(source)
    expect(formulas).toHaveLength(5)
    const room = yield* dealWith(fs.readFileSync(source))
    for (const cell of ["C2", "C3"]) {
      yield* room.save(cell, "Included.")
      expect(yield* read(room.workbook)).toEqual({ formulas, settings: '<calcPr calcId="124519" fullCalcOnLoad="1"/>' })
    }
  }),
)
