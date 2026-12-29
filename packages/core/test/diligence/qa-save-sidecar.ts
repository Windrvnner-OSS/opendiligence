// Drives the real qa_write tool in its own process, started by qa-save.test.ts with a stand-in workbook engine.
import { afterAll, expect, spyOn } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Cause, Deferred, Effect, Exit, Fiber, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Installation } from "@opencode/core/diligence/installation"
import { WorkbookEngine } from "@opencode/core/diligence/qa/engine"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { Template } from "@opencode/core/diligence/qa/template"
import { WorkbookRestore } from "@opencode/core/diligence/qa/restore"
import { Diligence } from "@opencode/core/diligence/scope"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { Form } from "@opencode/core/form"
import { KV } from "@opencode/core/kv"
import { KVTable } from "@opencode/core/kv/sql"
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
import { SessionStore } from "@opencode/core/session/store"
import { Model } from "@opencode/schema/model"
import type { Columns } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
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
      AppProcess.node,
      SessionInbox.node,
      Bus.node,
      Database.node,
      KV.node,
      Global.node,
      Permission.node,
      FileAccess.node,
      FileMutation.node,
      Form.node,
      Project.node,
      Session.node,
      SessionStore.node,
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
      Database.node.replace(Database.configured({ path: "qa-save.db" })),
      offlineModels,
    ],
  ),
)

const book = (rows: Record<string, string | number>, change = {}) =>
  JSON.stringify([
    {
      name: "Requests",
      visibility: "visible",
      editable: true,
      internal: false,
      hidden: {},
      hiddenRows: [],
      hiddenColumns: [],
      tables: [],
      merged: [],
      formulas: [],
      reads: [],
      cells: { A1: "Number", B1: "Question", C1: "Answer", D1: "Status", ...rows },
      ...change,
    },
  ])

// A deal with one open request for each save a test makes, in a chat where the banker just asked for a save.
const dealWith = Effect.fnUntraced(function* (log: string | Uint8Array, room = "Deal", sheet = "Requests") {
  const projects = yield* Project.Service
  const sessions = yield* Session.Service
  const context = yield* SessionContext.Service
  const location = yield* Location.Service
  const kv = yield* KV.Service
  const { db } = yield* Database.Service
  const bus = yield* Bus.Service
  const permission = yield* Permission.Service
  const forms = yield* Form.Service
  const global = yield* Global.Service
  yield* Plugin.awaitActivation
  const project = yield* projects.resolve(location.directory)
  const folder = path.join(project.canonical, room)
  const files = room ? ["Notes.txt"] : ["Log.xlsx", "Notes.txt"]
  const folders = room ? [room] : []
  const backups = path.join(global.data, "qa-backups")
  const workbook = path.join(folder, "Log.xlsx")
  yield* Effect.sync(() => {
    for (const dir of [path.join(project.canonical, "Deal"), path.join(project.canonical, "Archive"), backups])
      fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(workbook, log)
    fs.writeFileSync(path.join(project.canonical, "Notes.txt"), "notes")
  })
  const qa = { file: path.posix.join(room, "Log.xlsx"), sheet, create: false }
  // Changing the selection pauses this chat instead of ending it, so Restore can be tried afterwards.
  const select = (files: string[], folders: string[]) =>
    projects.update({ projectID: project.id, selection: { files, folders } })
  yield* select([], [])
  yield* select(files, folders)
  // The log is confirmed from a folder that is already selected. Later selections keep it.
  yield* projects.update({
    projectID: project.id,
    selection: { files, folders, experimental: { qa: [qa] } },
  })
  const { id: sessionID } = yield* sessions.create({
    location,
    permissions: [{ action: "qa_write", resource: "*", effect: "allow" }],
  })
  let messageID = SessionMessage.ID.create()
  const selected = yield* context.select(sessionID)
  // Another chat that is open while this one saves.
  const { id: otherID } = yield* sessions.create({ location })
  const other = yield* context.select(otherID)
  // The banker's next message, and the start of the reply to it.
  const ask = Effect.fnUntraced(function* (text: string) {
    const inboxID = SessionMessage.ID.create()
    messageID = SessionMessage.ID.create()
    yield* sessions.prompt({ id: inboxID, sessionID, text, resume: false })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })
    yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID: messageID,
      agent: Agent.defaultID,
      model: { id: Model.ID.make("fixture"), providerID: Provider.ID.make("fixture") },
      started: 0,
    })
  })
  yield* ask("Save it.")
  const call = (name: string, input: unknown) =>
    selected.tools
      .execute({ ...toolIdentity, messageID, sessionID, call: { type: "tool-call", name, id: name, input } })
      .pipe(
        Effect.map((result) => {
          const [part] = result.content ?? []
          return {
            data: JSON.parse(part?.type === "text" ? part.text : "null"),
            restore: result.metadata?.restore as { id: string } | undefined,
            warning: result.metadata?.warning,
          }
        }),
      )
  const pending = permission.forSession(sessionID).pipe(
    Effect.filterOrFail((requests) => requests.length > 0),
    Effect.retry(Schedule.spaced("5 millis")),
  )
  const approve = pending.pipe(
    Effect.flatMap(([request]) =>
      permission.reply({ requestID: request!.id, reply: "once" }).pipe(Effect.as(request!)),
    ),
  )
  // Waits for the next question to the banker and answers it, or dismisses it.
  const respond = (answer?: Form.Answer) =>
    forms.list({ sessionID }).pipe(
      Effect.filterOrFail((pending) => pending.length > 0),
      Effect.retry(Schedule.spaced("5 millis")),
      Effect.flatMap(([form]) =>
        (answer ? forms.reply({ id: form!.id, answer }) : forms.cancel(form!.id)).pipe(Effect.as(form!.fields)),
      ),
    )
  const draft = Effect.fnUntraced(function* (input: object, roles = {}) {
    const { inspection } = (yield* call("qa_inspect", roles)).data
    return (yield* call("qa_propose", { inspection, ...input })).data
  })
  const propose = Effect.fnUntraced(function* (input: object, roles = {}) {
    const { proposal, notes } = yield* draft(input, roles)
    return { ...(yield* write(proposal)), notes }
  })
  const write = Effect.fnUntraced(function* (proposal: string) {
    const prompt = yield* Effect.forkScoped(approve)
    const saved = yield* call("qa_write", { proposal })
    const { resources, metadata } = yield* Fiber.join(prompt)
    // Auto Accept leaves a required one to the banker.
    return { ...saved, prompt: resources, manual: metadata?.required === true }
  })
  return {
    select,
    pending,
    approve,
    reject: pending.pipe(Effect.flatMap(([request]) => permission.reply({ requestID: request!.id, reply: "reject" }))),
    submit: (proposal: string) => call("qa_write", { proposal }),
    respond,
    draft,
    propose,
    // Approves the save after `change`, while the prompt is open.
    writeAfter: Effect.fnUntraced(function* (proposal: string, change: Effect.Effect<void>) {
      yield* Effect.forkScoped(pending.pipe(Effect.andThen(change), Effect.andThen(approve)))
      return yield* call("qa_write", { proposal })
    }),
    write,
    set: (log: Partial<typeof qa & { columns: Columns }>) =>
      projects.update({
        projectID: project.id,
        selection: { files, folders, experimental: { qa: [{ ...qa, ...log }] } },
      }),
    read: (path: string) =>
      other.tools
        .execute({
          ...toolIdentity,
          sessionID: otherID,
          call: { type: "tool-call", name: "read", id: "read", input: { path } },
        })
        .pipe(Effect.map((result) => ({ ...result, text: JSON.stringify(result.content) }))),
    ask,
    inspected: (roles: object) => call("qa_inspect", roles),
    inspect: (roles: object) => Effect.map(call("qa_inspect", roles), (result) => result.data),
    prepare: (input: object) => Effect.map(call("qa_propose", input), (result) => result.data),
    selected: db
      .select({ at: KVTable.time_updated })
      .from(KVTable)
      .where(eq(KVTable.key, Diligence.selectionKey(project.id, project.canonical)))
      .get(),
    selection: Effect.map(projects.list(), (list) => list.find((item) => item.id === project.id)!.selection!),
    save: (cell: string, value: string) => propose({ edits: [{ cell, value }] }),
    message: sessions.prompt({ sessionID, text: "Thanks.", resume: false }),
    restore: (id: string) => Effect.flatMap(WorkbookRestore.make, (restore) => restore(sessionID, id)),
    // Everything a save leaves behind.
    left: Effect.gen(function* () {
      const record = yield* kv.get(JSON.stringify(["qa.lastSave", project.id, project.canonical, qa.file]))
      const list = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])
      return {
        folder: list(folder),
        archived: list(path.join(folder, "Archive")).length,
        answers: ["C2", "C3"].map((cell) => JSON.parse(fs.readFileSync(workbook, "utf8"))[0].cells[cell]),
        record: record && typeof record === "object" && "id" in record && !("before" in record) ? record.id : record,
      }
    }),
    workbook,
    folder,
    backups,
  }
})
const requests = book({ A2: 1, B2: "Provide the schedule.", D2: "Open", A3: 2, B3: "Provide the ledger.", D3: "Open" })
const deal = dealWith(requests)

const old = "older versions"

it.live("an open chat can list and read the Archive that a save creates beside a log at the top level", () =>
  Effect.gen(function* () {
    const room = yield* dealWith(requests, "")
    const before = yield* room.selection
    const selected = yield* room.selected
    yield* room.save("C2", "First")
    expect(yield* room.selection).toEqual({ ...before, folders: ["Archive"] })
    expect(yield* room.selected).toEqual(selected)
    expect((yield* room.read(".")).output).toMatchObject({ entries: ["Archive" + path.sep, "Log.xlsx", "Notes.txt"] })
    const listing = yield* room.read("Archive")
    expect(listing.text).toContain(old)
    const [name] = fs.readdirSync(path.join(room.folder, "Archive"))
    expect(listing.output).toMatchObject({ entries: [name] })
    const copy = yield* room.read("Archive/" + name)
    expect(copy.text).toContain(old)
    expect(copy.text).toContain("Provide the schedule.")
    expect(copy.text).not.toContain("First")
    expect((yield* room.read("Log.xlsx")).text).not.toContain(old)
    // The chat that saved can compare the log with the copy, but not use the copy as evidence.
    const compared = yield* room.inspect({ returned: "Archive/" + name })
    expect(compared.working.rows[0][4]).toBe("First")
    expect(compared.returned.rows[0][4]).toBeFalsy()
    expect([compared.working.old, compared.returned.old]).toEqual([undefined, true])
    expect(yield* room.inspect({ candidate: "Archive/" + name })).toMatchObject({ old: true })
    const evidence = yield* Effect.exit(room.inspect({ returned: "Archive/" + name, evidence: "schedule" }))
    expect(Exit.isFailure(evidence)).toBe(true)
  }),
)

it.live("older multiple bindings wait for an explicit choice and preserve the chosen log’s Restore", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const room = yield* deal
    const { restore } = yield* room.save("C2", "First")
    const { experimental, ...selection } = yield* room.selection
    const log = experimental!.qa![0]!
    const [saved] = yield* KV.scanAll(kv, '["qa.lastSave",')
    const key = JSON.stringify(JSON.parse(saved!.key).slice(0, 3)).replace("qa.lastSave", "selection")
    const logs = [{ ...log, sheet: "Tax", revision: "other" }, log]
    yield* kv.set(key, { ...selection, logs })
    for (const roles of [{}, { create: "Deal/New.xlsx" }])
      expect(yield* room.inspect(roles).pipe(Effect.flip)).toMatchObject({ message: Diligence.chooseLog })
    expect(yield* room.restore(restore!.id)).toBe("stale")
    expect((yield* room.selection).experimental?.qa).toEqual(logs)
    expect(yield* room.inspect({ candidate: log.file })).toMatchObject({ sheets: [{ sheet: log.sheet }] })
    yield* room.set({ file: log.file, sheet: log.sheet })
    expect((yield* room.selection).experimental?.qa).toEqual([log])
    expect((yield* room.inspect({})).working.rows[0][4]).toBe("First")
    expect(yield* room.restore(restore!.id)).toBe("restored")
    expect((yield* room.inspect({})).working.rows[0][4]).toBe("")
  }),
)

it.live("a log and its last save from an earlier version of the app still work", () =>
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const room = yield* deal
    const { restore } = yield* room.save("C2", "First")
    const [saved] = yield* KV.scanAll(kv, '["qa.lastSave",')
    const key = JSON.stringify(JSON.parse(saved!.key).slice(0, 3))
    const { experimental, ...selection } = yield* room.selection
    const [qa] = experimental!.qa!
    yield* kv.set(key.replace("qa.lastSave", "selection"), { ...selection, qa })
    yield* kv.set(key, saved!.value)
    yield* kv.remove(saved!.key)
    yield* WorkbookRestore.recover
    expect(yield* kv.get(key)).toBeUndefined()
    expect(yield* room.selection).toEqual({ ...selection, experimental })
    expect(yield* room.restore(restore!.id)).toBe("restored")
  }),
)

it.live("a save doesn't select an Archive that was already there", () =>
  Effect.gen(function* () {
    const room = yield* dealWith(requests, "")
    const before = yield* room.selection
    fs.mkdirSync(path.join(room.folder, "Archive"))
    yield* room.save("C2", "First")
    expect(fs.readdirSync(path.join(room.folder, "Archive"))).toHaveLength(1)
    expect(yield* room.selection).toEqual(before)
    expect(Exit.isFailure(yield* Effect.exit(room.read("Archive")))).toBe(true)
  }),
)

it.live("an open chat can list and read the Archive beside a log in a selected folder", () =>
  Effect.gen(function* () {
    const room = yield* dealWith(requests)
    const before = yield* room.selection
    yield* room.save("C2", "First")
    expect(yield* room.selection).toEqual(before)
    const [name] = fs.readdirSync(path.join(room.folder, "Archive"))
    expect((yield* room.read("Deal")).output).toMatchObject({ entries: ["Archive" + path.sep, "Log.xlsx"] })
    expect((yield* room.read("Deal/Archive")).output).toMatchObject({ entries: [name] })
    expect((yield* room.read("Deal/Archive/" + name)).text).toContain("Provide the schedule.")
  }),
)

it.live("a workbook with too much content is refused with what to do about it", () =>
  Effect.gen(function* () {
    // The stand-in writes these numbers out in full, which takes over 20 MB.
    const log = requests.replace("{", `{"numbers":[${"1e20,".repeat(1_000_000)}0],`)
    const error = yield* Effect.flip(dealWith(log))
    expect(error).toMatchObject({
      message: expect.stringContaining("This workbook is too large for the app. In Excel"),
    })
  }),
)

// Each of these goes over the network when the deal is on a share.
it.live("a save reads the log twice and each copy it writes once, and saves no private copy", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const { proposal } = yield* room.draft({ edits: [{ cell: "C2", value: "First" }] })
    const reads: string[] = []
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const open = fs.promises.open
        return spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
          const handle = await open(file, flags, mode)
          const { readFile, read } = handle
          const name = path.basename(String(file))
          const kind = inArchive(String(file)) ? "copy" : staging(name) ? "staged" : name
          return Object.assign(handle, {
            readFile: () => (reads.push(kind), readFile.call(handle)),
            read: (...args: Parameters<typeof read>) => (reads.push(kind), read.apply(handle, args)),
          })
        })
      }),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    yield* room.write(proposal)
    expect(reads).toEqual(["Log.xlsx", "copy", "staged", "Log.xlsx"])
    expect(fs.existsSync(room.backups)).toBe(false)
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
        if (flags === "wx") created.push(path.dirname(String(file)))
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

const replacesLog = (to: fs.PathLike) => path.basename(String(to)) === "Log.xlsx"

// The share has replaced the workbook, but its reply is still on the way.
const holdRename = Effect.acquireRelease(
  Effect.sync(() => {
    const reached = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const rename = fs.promises.rename
    const spy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      await rename(from, to)
      if (!replacesLog(to)) return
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

// The share loses the reply to the rename of the log, after or before it was carried out.
const loseReply = (rename: (from: fs.PathLike, to: fs.PathLike) => Promise<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const original = fs.promises.rename
      return spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
        if (!replacesLog(to)) return original(from, to)
        await rename(from, to)
        throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" })
      })
    }),
    (spy) => Effect.sync(() => spy.mockRestore()),
  )

const inArchive = (file: string) => path.basename(path.dirname(file)) === "Archive"
const staging = (file: string) => path.basename(file).startsWith(".qa-")
// What the save does with the original once it is recorded: read it again, then write the Archive copy.
const steps = {
  "reading the original": (file: string, flags: unknown) =>
    path.basename(file) === "Log.xlsx" && flags !== "r+" && fs.readdirSync(path.dirname(file)).some(staging),
  "writing the Archive copy": (file: string, flags: unknown) => flags === "wx" && inArchive(file),
  // The staged copy is read once the second Archive copy is complete. The log comes last.
  "reading everything again": (file: string, flags: unknown) =>
    staging(file) &&
    flags !== "wx" &&
    !inArchive(file) &&
    fs.readdirSync(path.join(path.dirname(file), "Archive")).length > 1,
}
type Room = Effect.Success<typeof deal>

// The disk or a permission stops the creation of a file at one step.
const refuseAt = (matches: (file: string, flags: unknown) => boolean, code: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const open = fs.promises.open
      return spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
        if (matches(String(file), flags)) throw Object.assign(new Error(`${code}: open`), { code })
        return open(file, flags, mode)
      })
    }),
    (spy) => Effect.sync(() => spy.mockRestore()),
  )
const stagingCopy = (file: string, flags: unknown) => staging(file) && flags === "wx"

// Saves once, then changes something while a second save is at `step`.
const interfere = Effect.fnUntraced(function* (
  room: Room,
  step: keyof typeof steps,
  change: Effect.Effect<unknown, unknown>,
  between: Effect.Effect<unknown> = Effect.void,
) {
  const first = yield* room.save("C2", "First")
  yield* between
  const held = yield* holdAt(steps[step])
  const saving = yield* Effect.forkScoped(room.save("C3", "Second"))
  yield* held.reached
  yield* change
  yield* held.release
  return { first: first.restore!.id, second: yield* Fiber.await(saving), created: held.created }
})

// With the installed component these logs are real files with the same cells.
const source = (file: string, sheet: object) =>
  process.env.INSTALLED ? fs.readFileSync(path.join(import.meta.dir, file)) : book({}, sheet)

it.live("real log: adds questions below a filter, with sections, its own numbers and no Status", () =>
  Effect.gen(function* () {
    const cells = {
      ...{ A1: "Project Alder", A3: "ID", B3: "Request", C3: "Response", D3: "Days open" },
      ...{ A4: "Corporate", A5: "Q01", B5: "Provide the articles.", D5: 21 },
      ...{ A7: "Tax", A8: "Q08", B8: "Provide the 2025 tax return.", D8: 21, D10: "" },
    }
    // The filter hides the answered requests. The formula for the days is filled down.
    const hidden = { A6: "Q02", B6: "Provide the board minutes.", C6: "VDR 1.2", A9: "Q09", B9: "Any audits?" }
    const formulas = [["D5", "D6", "D8", "D9", "D10"]]
    const hiddenRows = [6, 9, 12].map((row) => [row, row])
    const room = yield* dealWith(source("filtered.xlsx", { cells, hidden, hiddenRows, formulas }))
    const append = ["Provide the 2025 tax return.", "Confirm the tax residence.", "Any audits?"]
    const { prompt } = yield* room.propose({ append: append.map((question) => ({ question })) })
    expect(prompt.slice(2)).toEqual([
      "Hidden in this sheet: rows 6 and 9",
      "New question in hidden row 12",
      'Requests!A10  "" → "Q10"',
      'Requests!B10  "" → "Provide the 2025 tax return."  ·  Same question as row 8',
      'Requests!A11  "" → "Q11"',
      'Requests!B11  "" → "Confirm the tax residence."',
      'Requests!A12  "" → "Q12"',
      'Requests!B12  "" → "Any audits?"  ·  Same question as hidden row 9',
    ])
  }),
)

const continued = () => {
  const headings = { A1: "Number", B1: "Question", C1: "Answer", D1: "Status", E1: "Date of Question" }
  const cells = {
    ...{ ...headings, F1: "Days Open", A2: 1, B2: "Provide the schedule.", D2: "Open", E2: "2026-12-04", F2: 18 },
    ...{ A3: 2, B3: "Provide the ledger.", D3: "Open", E3: "2026-12-14", F3: 8 },
    ...{ A4: 3, B4: "Provide the leases.", C4: "VDR 2.1", D4: "Closed", E4: "2026-12-15", F4: 7 },
  }
  const formulas = [["A2", "A3", "A4"], ["D4"], ["F2", "F3", "F4"]]
  return dealWith(source("continued.xlsx", { cells, formulas }))
}

it.live("real log: new questions use values and leave earlier formulas alone", () =>
  Effect.gen(function* () {
    const room = yield* continued()
    const save = Effect.fnUntraced(function* (row: number, question: string) {
      const append = [{ question, raised: "2026-12-21" }]
      const { prompt } = yield* room.propose({ append })
      expect(prompt.slice(2)).toEqual([
        `Requests!A${row}  "" → ${row - 1}`,
        `Requests!D${row}  "" → "Open"`,
        `Requests!B${row}  "" → "${question}"`,
        `Requests!E${row}  "" → "2026-12-21"`,
      ])
    })
    yield* save(5, "Provide the 2025 tax return.")
    yield* save(6, "Confirm the tax residence.")
  }),
)

const rows = {
  ...{ A1: "Number", B1: "Question", C1: "Answer", D1: "Status" },
  ...{ A2: 1, B2: "Provide the schedule.", D2: "Open", A3: 2, B3: "Provide the ledger." },
}
for (const { name, file, sheet, first, second } of [
  {
    name: "new questions go into the prepared rows and keep their numbers",
    file: "prepared.xlsx",
    sheet: { cells: { ...rows, D3: "Open", A5: 3, D5: "New", A6: 5 } },
    first: ['Requests!B5  "" → "Provide the 2025 tax return."  ·  keeps No. 3 · keeps status New'],
    second: ['Requests!D6  "" → "Open"', 'Requests!B6  "" → "Confirm the tax residence."  ·  keeps No. 5'],
  },
  {
    name: "new questions go into a table's spare rows, below formulas that were typed over",
    file: "typed.xlsx",
    sheet: {
      cells: {
        ...{ ...rows, E1: "Days Open", E2: 18, D3: "On hold", E3: 7 },
        ...{ D4: "Open", E4: 0, D5: "Open", E5: 0 },
      },
      formulas: [
        ["D2", "D4", "D5"],
        ["E2", "E4", "E5"],
      ],
    },
    first: ['Requests!A4  "" → 3', 'Requests!B4  "" → "Provide the 2025 tax return."  ·  keeps status Open'],
    second: ['Requests!A5  "" → 4', 'Requests!B5  "" → "Confirm the tax residence."  ·  keeps status Open'],
  },
])
  it.live(`real log: ${name}`, () =>
    Effect.gen(function* () {
      const room = yield* dealWith(source(file, sheet))
      const save = (question: string) => room.propose({ append: [{ question }] })
      expect((yield* save("Provide the 2025 tax return.")).prompt.slice(2)).toEqual(first)
      expect((yield* save("Confirm the tax residence.")).prompt.slice(2)).toEqual(second)
    }),
  )

it.live("a question the banker dictates needs no search, also in a long log and with a later message", () =>
  Effect.gen(function* () {
    const long = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [
        [`A${i + 2}`, i + 1],
        [`B${i + 2}`, `Provide document ${i + 1}.`],
      ]).flat(),
    )
    const room = yield* dealWith(book(long))
    const { inspection, working, evidence } = yield* room.inspect({})
    expect(working.more).toBe(true)
    expect(evidence).toBeUndefined()
    yield* room.ask("Add: is there a parent guarantee?")
    const { changes } = yield* room.prepare({ inspection, append: [{ question: "Is there a parent guarantee?" }] })
    expect(changes).toMatchObject([
      { cell: "A42", value: 41 },
      { cell: "D42", value: "Open" },
      { cell: "B42", value: "Is there a parent guarantee?" },
    ])
  }),
)

it.live("real log: every save needs the banker's approval, including blanks, statuses and new rows", () =>
  Effect.gen(function* () {
    const room = yield* continued()
    const change = (cell: string, value: string) =>
      Effect.map(room.save(cell, value), ({ prompt, manual }) => ({ line: prompt.at(-1), manual }))
    expect(yield* change("C2", "Frist")).toEqual({ line: 'Requests!C2  "" → "Frist"', manual: true })
    expect(yield* change("C2", "First")).toEqual({ line: 'Requests!C2  "Frist" → "First"', manual: true })
    expect(yield* change("B2", "Provide the signed schedule.")).toEqual({
      line: 'Requests!B2  "Provide the schedule." → "Provide the signed schedule."',
      manual: true,
    })
    expect(yield* change("E2", "2026-12-03")).toEqual({
      line: 'Requests!E2  "2026-12-04" → "2026-12-03"',
      manual: true,
    })
    expect(yield* change("D2", "Answered")).toEqual({ line: 'Requests!D2  "Open" → "Answered"', manual: true })
    const mixed = yield* room.propose({
      edits: [
        { cell: "C3", value: "Second" },
        { cell: "C2", value: "Third" },
      ],
    })
    expect(mixed.manual).toBe(true)
    expect(yield* change("C2", "")).toEqual({ line: 'Requests!C2  "Third" → ""', manual: true })
    expect((yield* room.inspect({})).working.rows[0][4]).toBe("")
    expect((yield* room.propose({ append: [{ question: "Any audits?" }] })).manual).toBe(true)
  }),
)

it.live("a search with many matches or an unreadable file is reported, and a question can still be added", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* Effect.sync(() => {
      fs.writeFileSync(path.join(room.folder, "minutes.txt"), "The lease is under review.\n".repeat(30))
      fs.writeFileSync(path.join(room.folder, "terms.txt"), "The lease ends in 2029.\n")
      fs.writeFileSync(path.join(room.folder, "scan.pdf"), "not a PDF")
    })
    const { data, warning } = yield* room.inspected({ evidence: "lease" })
    const { inspection, evidence } = data
    // The user sees it on the row, not only the assistant.
    expect(warning).toMatchObject({
      summary: "1 file not searched",
      details: [expect.stringContaining("Unreviewed Deal/scan.pdf")],
    })
    expect(evidence).toContain("Unreviewed Deal/scan.pdf")
    expect(evidence).toContain("Showing 12 of 31 matches.")
    expect(evidence).toContain("Line 1: The lease ends in 2029.")
    expect(evidence).toContain("More matches in Deal/minutes.txt.")
    const { changes } = yield* room.prepare({ inspection, append: [{ question: "When does the lease end?" }] })
    expect(changes).toContainEqual(expect.objectContaining({ cell: "B4", value: "When does the lease end?" }))
  }),
)

it.live("tells the banker both what the log and what the search left out", () =>
  Effect.gen(function* () {
    const room = yield* dealWith(book({ A2: 1, B2: "Provide the lease.", A3: 2, B3: 42 }))
    yield* Effect.sync(() => fs.writeFileSync(path.join(room.folder, "scan.pdf"), "not a PDF"))
    const { warning } = yield* room.inspected({ evidence: "lease" })
    expect(warning).toMatchObject({
      summary: "Some rows of the Q&A log have no text question, 1 file not searched",
      details: [
        "Deal/Log.xlsx: Questions that are only a number or date: B3",
        expect.stringContaining("Unreviewed Deal/scan.pdf"),
      ],
    })
    expect(warning).not.toHaveProperty("minor")
  }),
)

it.live("real log: imports replies with edits and new questions under one approval", () =>
  Effect.gen(function* () {
    const headings = { A1: "Number", B1: "Question", C1: "Answer", D1: "Status", E1: "Replied", F1: "Folder" }
    const cells = {
      ...{ A2: 1, B2: "Provide the schedule.", F2: "VDR 1", A3: 2, B3: "Provide the ledger.", F3: "VDR 2", D3: "Open" },
      ...{ A4: 3, B4: "Provide the leases.", F4: "VDR 3" },
    }
    const replies = {
      ...{ A1: "Question", B1: "Answer", C1: "Replied" },
      ...{ A2: "Provide the ledger.", B2: "Uploaded.", C2: "2026-12-18" },
      ...{ A3: "Provide the schedule.", B3: "See VDR 1.4.", C3: "18.12." },
      ...{ A4: "Provide all leases.", B4: "To follow." },
    }
    const room = yield* dealWith(source("log.xlsx", { cells: { ...headings, ...cells } }))
    const hidden = { A5: "Provide the insurance policies.", B5: "Attached." }
    const returned = source("return.xlsx", { name: "Replies", cells: replies, hidden, hiddenRows: [[5, 5]] })
    yield* Effect.sync(() => fs.writeFileSync(path.join(room.folder, "Return.xlsx"), returned))
    const none = { raised: null, party: null, category: null, priority: null }
    const own = { number: "Number", question: "Question", answer: "Answer", status: "Status" }
    yield* room.set({ columns: { ...none, ...own, date: "Replied", reference: "Folder" } })
    const edits = [
      { cell: "C3", value: "Uploaded." },
      { cell: "D3", value: "Closed" },
      { cell: "C4", value: "No change." },
      { cell: "E4", value: "2026-12-20" },
    ]
    const append = [{ question: "Provide the annex." }]
    const { notes, prompt, manual } = yield* room.propose(
      { edits, append, importReplies: true },
      { returned: "Deal/Return.xlsx" },
    )
    expect(manual).toBe(true)
    expect(notes).toEqual([
      "4 replies in the returned copy: 2 matched, 2 with no row in the log",
      "Deal not checked: the log or the returned copy doesn't name it",
      "Hidden cells in the returned copy were compared too: row 5",
      'Not copied: Replies!B4 · Provide all leases. · "To follow." · the log has no question with these words',
      'Not copied: Replies!B5 (hidden row 5) · [hidden row 5] Provide the insurance policies. · "Attached." · the log has no question with these words',
    ])
    expect(prompt.slice(2)).toEqual([
      "Deal/Return.xlsx",
      ...notes,
      'Requests!C3  "" → "Uploaded."  ·  Replies!B2 · No. 2 · Provide the ledger. · VDR 2',
      'Requests!E3  "" → "2026-12-18"  ·  Replies!C2 · No. 2 · Provide the ledger. · VDR 2',
      'Requests!C2  "" → "See VDR 1.4."  ·  Replies!B3 · No. 1 · Provide the schedule. · VDR 1 · date "18.12." left out',
      'Requests!D3  "Open" → "Closed"  ·  Direct edit',
      'Requests!C4  "" → "No change."  ·  Direct edit',
      'Requests!E4  "" → "2026-12-20"  ·  Direct edit',
      'Requests!A5  "" → 4',
      'Requests!D5  "" → "Open"',
      'Requests!B5  "" → "Provide the annex."',
    ])
    const { working } = yield* room.inspect({})
    expect(working.rows[1].slice(4)).toEqual(["Uploaded.", "2026-12-18", "Closed"])
    expect(working.rows[2].slice(4, 6)).toEqual(["No change.", "2026-12-20"])
    expect(working.rows[3][2]).toBe("Provide the annex.")
    expect(fs.readdirSync(path.join(room.folder, "Archive"))).toHaveLength(1)
    expect(fs.readFileSync(path.join(room.folder, "Return.xlsx"))).toEqual(Buffer.from(returned))
  }),
)

it.live("a continuation keeps each workbook's headings and comparison alone imports nothing", () =>
  Effect.gen(function* () {
    const rows = (column: string, count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [column + (i + 2), `Request ${i}`]))
    const room = yield* dealWith(book(rows("B", 71)))
    const roles = { returned: "Deal/Buyer.xlsx", sent: "Deal/Sent.xlsx" }
    const buyer = path.join(room.folder, "Buyer.xlsx")
    fs.writeFileSync(buyer, book({ B1: "Reply", C1: "Request", B2: "Yes.", ...rows("C", 39) }))
    fs.writeFileSync(path.join(room.folder, "Sent.xlsx"), book({ C1: "Response", ...rows("B", 36) }))
    const first = yield* room.inspect(roles)
    expect(first.continuation).toBeDefined()
    const second = yield* room.inspect({ continuation: first.continuation })
    const last = yield* room.inspect({ continuation: second.continuation })
    for (const page of [first, second, last]) {
      expect(page.working).toMatchObject({ headings: { B: "Question" }, columns: { question: "B" } })
      expect(page.returned).toMatchObject({ headings: { B: "Reply" }, columns: { answer: "B", question: "C" } })
      expect(page.sent).toMatchObject({ headings: { C: "Response" }, columns: { answer: "C" } })
    }
    expect(second.returned.rows).toHaveLength(4)
    expect(second.sent.rows).toHaveLength(1)
    expect(last.working.rows[0][0]).toBe(72)
    expect(last.continuation).toBeUndefined()
    const edits = [{ cell: "D2", value: "Open" }]
    expect(String(yield* Effect.flip(room.prepare({ inspection: first.inspection, edits })))).toContain(
      "no longer current",
    )
    const draft = yield* room.prepare({ inspection: last.inspection, edits })
    expect(draft.changes.map(({ cell }: { cell: string }) => cell)).toEqual(["D2"])
    expect(String(yield* Effect.flip(room.draft({ importReplies: true })))).toContain("returned")
    const { continuation } = yield* room.inspect(roles)
    fs.writeFileSync(buyer, book({}))
    expect(String(yield* Effect.flip(room.inspect({ continuation })))).toContain("changed")
  }),
)

it.live("hidden text is marked where a log is looked for and in a returned copy", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const secret = "Seller expects 4x EBITDA."
    const hide = { hidden: { C2: secret }, hiddenRows: [[2, 2]] }
    yield* Effect.sync(() => fs.writeFileSync(path.join(room.folder, "Return.xlsx"), book({}, hide)))
    const { returned } = yield* room.inspect({ returned: "Deal/Return.xlsx" })
    expect(returned.rows[0]).toContain(`[hidden row 2] ${secret}`)
    const { sheets } = yield* room.inspect({ candidate: "Deal/Return.xlsx" })
    expect(sheets[0].firstCells).toContainEqual(["C2", `[hidden row 2] ${secret}`])
  }),
)

it.live("asks the banker about the replies that the files leave open, before one approval", () =>
  Effect.gen(function* () {
    const lease = "Provide the lease."
    const firms = {
      A2: 1,
      B2: lease,
      E2: "Stone Peak",
      A3: 2,
      B3: lease,
      E3: "Apollo",
      A4: 3,
      B4: "Any audits?",
      C4: " ",
    }
    const room = yield* dealWith(book({ E1: "Asking Party / Firm", ...firms }))
    const save = (rows: Record<string, string>) =>
      fs.writeFileSync(path.join(room.folder, "Return.xlsx"), book({ A1: "", ...rows }))
    const roles = { returned: "Deal/Return.xlsx" }
    yield* Effect.sync(() => save({ B2: lease, C2: "Uploaded.", B3: "Any audits?", C3: "None." }))
    const picking = yield* Effect.forkScoped(room.respond({ "row 2": "3" }))
    const { prompt } = yield* room.propose({ importReplies: true }, roles)
    expect(yield* Fiber.join(picking)).toMatchObject([
      {
        key: "row 2",
        description: expect.stringMatching(
          /^2 replies in the returned copy: 1 matched, 1 to pick\n\n[^]*Reply: Uploaded\./,
        ),
        ...{ required: true, custom: false },
        options: [
          { label: "Row 2 · No. 1 · Stone Peak" },
          { label: "Row 3 · No. 2 · Apollo" },
          { label: "None of these" },
        ],
      },
    ])
    expect(prompt.slice(3)).toEqual([
      "2 replies in the returned copy: 2 matched",
      "Deal not checked: the log or the returned copy doesn't name it",
      "The returned copy has no clear column with the firms, so they weren't compared",
      `Requests!C3  "" → "Uploaded."  ·  Requests!C2 · No. 2 · Apollo · ${lease}`,
      'Requests!C4  " " → "None."  ·  Requests!C3 · No. 3 · Any audits?',
    ])
    // Dismissing the question ends the step, as it does for the model's own questions.
    yield* Effect.sync(() => save({ B2: lease, C2: "Signed." }))
    yield* Effect.forkScoped(room.respond())
    expect(Exit.isFailure(yield* Effect.exit(room.draft({ importReplies: true }, roles)))).toBe(true)
    // The banker picks none of the rows. Without a change there is no approval, so the list is a question.
    yield* Effect.sync(() => save({ B2: lease, C2: "Signed.", B3: "Any audits?", C3: "None." }))
    const reading = yield* Effect.forkScoped(
      room.respond({ "row 2": "none" }).pipe(Effect.andThen(room.respond({ left: "ok" }))),
    )
    const { changes, notes } = yield* room.draft({ importReplies: true }, roles)
    expect(changes).toEqual([])
    expect(yield* Fiber.join(reading)).toMatchObject([
      {
        description: `${notes[0]}\n\n${notes
          .slice(1)
          .map((note: string) => `- ${note}`)
          .join("\n")}`,
        options: [{ label: "OK" }],
      },
    ])
    expect(notes[0]).toBe("2 replies in the returned copy: 1 already in the log, 1 with no row in the log")
    // The direct edit is distinct from the skipped reply even if the words are the same.
    yield* Effect.forkScoped(room.respond({ "row 2": "none" }))
    const mixed = yield* room.propose({ importReplies: true, edits: [{ cell: "C2", value: "Signed." }] }, roles)
    expect(mixed.prompt.slice(3)).toEqual([...notes, 'Requests!C2  "" → "Signed."  ·  Direct edit'])
  }),
)

it.live("a no-op, declined proposal or edit during approval leaves the previous save and archive intact", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const saved = yield* room.save("C2", "First")
    const before = yield* room.left
    expect(before).toMatchObject({ archived: 1, record: saved.restore!.id })
    const original = fs.readFileSync(room.workbook)
    const archive = path.join(room.folder, "Archive")
    const copies = () => fs.readdirSync(archive).map((file) => fs.readFileSync(path.join(archive, file), "utf8"))
    const next = { edits: [{ cell: "C3", value: "Second" }] }
    const unchanged = yield* room.draft({ edits: [{ cell: "C2", value: "First" }] })
    expect(unchanged.changes).toEqual([])
    expect(unchanged.proposal).toBeUndefined()
    const draft = yield* room.draft(next)
    const writing = yield* Effect.forkScoped(Effect.exit(room.submit(draft.proposal)))
    yield* room.reject
    expect(Exit.isFailure(yield* Fiber.join(writing))).toBe(true)
    expect(Exit.isFailure(yield* Effect.exit(room.submit(draft.proposal)))).toBe(true)
    expect(yield* room.left).toEqual(before)
    expect(fs.readFileSync(room.workbook)).toEqual(original)
    expect(copies()).toEqual([requests])

    const { proposal } = yield* room.draft(next)
    const edited = book({ A2: 1, B2: "Provide the schedule.", C2: "Colleague" })
    const change = Effect.sync(() => fs.writeFileSync(room.workbook, edited))
    expect(String(yield* Effect.flip(room.writeAfter(proposal, change)))).toContain("changed")
    expect(fs.readFileSync(room.workbook, "utf8")).toBe(edited)
    expect(yield* room.left).toEqual({ ...before, answers: ["Colleague", undefined] })
    expect(copies()).toEqual([requests])
  }),
)

it.live("a disconnected share during lock lookup leaves Save and Restore unavailable", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const saved = yield* room.save("C2", "First")
    const before = yield* room.left
    const { proposal } = yield* room.draft({ edits: [{ cell: "C3", value: "Second" }] })
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(FSUtil, "resolveAsync").mockRejectedValue(Object.assign(new Error("offline"), { code: "EIO" })),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    expect(String(yield* Effect.flip(room.submit(proposal)))).toContain("network share is unavailable")
    expect(yield* room.restore(saved.restore!.id)).toBe("unavailable")
    expect(yield* room.left).toEqual(before)
  }),
)

it.live("Stop while the copy is staged leaves nothing behind and saves nothing", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const held = yield* holdAt((file, flags) => staging(file) && flags === "wx")
    const saving = yield* Effect.forkScoped(room.save("C2", "First"))
    yield* held.reached
    const stopping = yield* Effect.forkScoped(Fiber.interrupt(saving), { startImmediately: true })
    yield* held.release
    yield* Fiber.join(stopping)
    expect(yield* room.left).toEqual({
      folder: ["Log.xlsx"],
      archived: 0,
      answers: [undefined, undefined],
      record: undefined,
    })
  }),
)

for (const { fault, matches, code, reasons } of [
  { fault: "a read-only folder", matches: stagingCopy, code: "EACCES", reasons: ["read-only"] },
  { fault: "a full disk", matches: stagingCopy, code: "ENOSPC", reasons: ["The disk is full."] },
  {
    fault: "no room for the Archive copy",
    matches: steps["writing the Archive copy"],
    code: "ENOSPC",
    reasons: ["Archive copy", "The disk is full."],
  },
])
  it.live(`a save stopped by ${fault} says why and changes nothing`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      const first = yield* room.save("C2", "First")
      const before = yield* room.left
      yield* refuseAt(matches, code)
      const error = String(yield* Effect.flip(room.save("C3", "Second")))
      for (const reason of reasons) expect(error).toContain(reason)
      expect(error).not.toContain("no longer current")
      expect(yield* room.left).toEqual({ ...before, record: first.restore!.id })
    }),
  )

it.live("a log that was moved is named as the reason before, during and after the approval", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const moved = path.join(room.folder, "Moved.xlsx")
    const move = Effect.sync(() => fs.renameSync(room.workbook, moved))
    const back = Effect.sync(() => fs.renameSync(moved, room.workbook))
    const edits = [{ cell: "C3", value: "Second" }]
    const { inspection } = yield* room.inspect({})
    yield* move
    expect(String(yield* Effect.flip(room.prepare({ inspection, edits })))).toContain("moved or deleted")
    yield* back
    const { proposal } = yield* room.draft({ edits })
    expect(String(yield* Effect.flip(room.writeAfter(proposal, move)))).toContain("moved or deleted")
    yield* back
    const { second } = yield* interfere(room, "writing the Archive copy", move)
    expect(String(second)).toContain("moved or deleted")
  }),
)

it.live("a read-only log is named as the reason before the approval", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        spyOn(fs.promises, "access").mockRejectedValue(Object.assign(new Error("EACCES: access"), { code: "EACCES" })),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    const error = yield* Effect.flip(room.draft({ edits: [{ cell: "C2", value: "First" }] }))
    expect(String(error)).toContain("read-only")
  }),
)

for (const { fault, status, cause } of [
  { fault: "a read-only folder", status: "readonly", cause: () => refuseAt(stagingCopy, "EACCES") },
  { fault: "a full disk", status: "full", cause: () => refuseAt(stagingCopy, "ENOSPC") },
  {
    fault: "a log that was moved",
    status: "missing",
    cause: (room: Room) => Effect.sync(() => fs.renameSync(room.workbook, path.join(room.folder, "Moved.xlsx"))),
  },
  {
    fault: "an Archive copy that is gone",
    status: "archive-missing",
    cause: (room: Room) => Effect.sync(() => fs.rmSync(path.join(room.folder, "Archive"), { recursive: true })),
  },
] as const)
  it.live(`a Restore stopped by ${fault} says why`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      const { restore } = yield* room.save("C2", "First")
      yield* cause(room)
      expect(yield* room.restore(restore!.id)).toBe(status)
    }),
  )

for (const step of ["reading the original", "writing the Archive copy"] as const)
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
        answers: ["First", undefined],
        record: undefined,
      })
    }),
  )

it.live("removing another file from the deal does not refuse the approved save", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const { second } = yield* interfere(room, "writing the Archive copy", room.select([], ["Deal"]))
    if (Exit.isFailure(second)) return yield* second
    expect(yield* room.left).toMatchObject({ archived: 2, answers: ["First", "Second"] })
  }),
)

it.live("removing the log from the deal stops the save, and says why", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const { second } = yield* interfere(room, "writing the Archive copy", room.select(["Notes.txt"], []))
    expect(Exit.isFailure(second) && Cause.pretty(second.cause)).toContain(Diligence.removed)
    expect((yield* room.left).answers).toEqual(["First", undefined])
  }),
)

it.live("the record of a save is on the disk before the log is replaced", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const { data } = yield* Global.Service
    const file = path.join(data, `opendiligence-${Installation.current()!.id}.db`)
    // SQLite may still hold the write-ahead log in memory. A power cut then leaves only the database file.
    const cut = path.join(data, "cut")
    const cutPower = Effect.sync(() => fs.copyFileSync(file, cut))
    const { second } = yield* interfere(room, "reading everything again", cutPower)
    expect(Exit.isSuccess(second)).toBe(true)
    const { Database } = yield* Effect.promise(() => import("bun:sqlite"))
    using db = new Database(cut)
    const records = db.query<{ value: string }, []>(`SELECT value FROM kv WHERE key LIKE '["qa.lastSave"%'`).all()
    expect(records.map(({ value }) => JSON.parse(value))).toMatchObject([
      { id: Exit.isSuccess(second) && second.value.restore!.id, before: expect.any(String) },
    ])
  }),
)

const newest = (room: Room, first: string[]) =>
  path.join(
    room.folder,
    "Archive",
    fs.readdirSync(path.join(room.folder, "Archive")).find((name) => !first.includes(name))!,
  )

for (const { fault, change, archived } of [
  { fault: "deleted", change: (copy: string) => fs.unlinkSync(copy), archived: 1 },
  { fault: "edited", change: (copy: string) => fs.writeFileSync(copy, "edited"), archived: 2 },
])
  it.live(`a save stops when its Archive copy was ${fault} before the log is replaced`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      const copies: string[] = []
      const { first, second } = yield* interfere(
        room,
        "reading everything again",
        Effect.sync(() => change(newest(room, copies))),
        Effect.sync(() => copies.push(...fs.readdirSync(path.join(room.folder, "Archive")))),
      )
      expect(Exit.isFailure(second) && Cause.pretty(second.cause)).toContain(
        "The copy in the Archive folder is gone or was changed",
      )
      expect(yield* room.left).toEqual({
        folder: ["Archive", "Log.xlsx"],
        archived,
        answers: ["First", undefined],
        record: first,
      })
    }),
  )

for (const { fault, change } of [
  { fault: "deleted", change: (log: string) => fs.unlinkSync(log) },
  { fault: "emptied", change: (log: string) => fs.truncateSync(log) },
])
  it.live(`a save keeps its Archive copy when the log is ${fault} meanwhile`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      const { second } = yield* interfere(
        room,
        "reading everything again",
        Effect.sync(() => change(room.workbook)),
      )
      expect(Exit.isFailure(second)).toBe(true)
      const archive = path.join(room.folder, "Archive")
      const copies = fs
        .readdirSync(archive)
        .map((name) => JSON.parse(fs.readFileSync(path.join(archive, name), "utf8")))
      expect(copies.map(([sheet]) => sheet.cells.C2).sort()).toEqual(["First", undefined])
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
      // The copy now holds the only version from before the edit.
      archived: 2,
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
      const left = { folder: ["Archive", "Log.xlsx"], archived: 2, answers: ["First", "Second"] }
      expect(yield* room.left).toEqual({ ...left, record: id })
      expect(yield* room.restore(id)).toBe("restored")
      expect(yield* room.left).toEqual({ ...left, answers: ["First", undefined], record: undefined })
    }),
  )

it.live("a save that worked is reported as saved, with Restore, when the share lost its reply", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.save("C2", "First")
    const lost = yield* loseReply(fs.promises.rename)
    const second = yield* room.save("C3", "Second")
    lost.mockRestore()
    const left = { folder: ["Archive", "Log.xlsx"], archived: 2, answers: ["First", "Second"] }
    expect(yield* room.left).toEqual({ ...left, record: second.restore!.id })
    expect(yield* room.restore(second.restore!.id)).toBe("restored")
    expect(yield* room.left).toEqual({ ...left, answers: ["First", undefined], record: undefined })
  }),
)

it.live("a save that failed at the last step stays failed and keeps Restore for the save before it", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const first = yield* room.save("C2", "First")
    yield* loseReply(async () => {})
    const error = yield* Effect.flip(room.save("C3", "Second"))
    expect(String(error)).not.toContain("Could not confirm")
    expect(yield* room.left).toEqual({
      folder: ["Archive", "Log.xlsx"],
      archived: 1,
      answers: ["First", undefined],
      record: first.restore!.id,
    })
  }),
)

it.live("a save that can't be checked afterwards says so instead of asking for a retry", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const rename = fs.promises.rename
    yield* loseReply(async (from, to) => {
      await rename(from, to)
      fs.writeFileSync(to, book({ A2: 1, B2: "Provide the schedule.", C2: "Colleague" }))
    })
    const error = yield* Effect.flip(room.save("C2", "First"))
    expect(String(error)).toContain("Could not confirm whether the workbook was saved.")
    const { folder, answers } = yield* room.left
    expect({ folder, answers }).toEqual({
      folder: ["Archive", "Log.xlsx"],
      answers: ["Colleague", undefined],
    })
  }),
)

it.live("a Restore that worked is reported as restored when the share lost its reply", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const first = yield* room.save("C2", "First")
    yield* loseReply(fs.promises.rename)
    expect(yield* room.restore(first.restore!.id)).toBe("restored")
    expect(yield* room.left).toEqual({
      folder: ["Archive", "Log.xlsx"],
      archived: 1,
      answers: [undefined, undefined],
      record: undefined,
    })
  }),
)

it.live("a Restore that failed at the last step can be tried again", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const first = yield* room.save("C2", "First")
    const lost = yield* loseReply(async () => {})
    expect(yield* room.restore(first.restore!.id)).toBe("unchanged")
    lost.mockRestore()
    expect(yield* room.restore(first.restore!.id)).toBe("restored")
  }),
)

it.live("a Restore that can't be checked afterwards doesn't say that nothing was restored", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const first = yield* room.save("C2", "First")
    const rename = fs.promises.rename
    yield* loseReply(async (from, to) => {
      await rename(from, to)
      fs.writeFileSync(to, book({ A2: 1, B2: "Provide the schedule.", C2: "Colleague" }))
    })
    expect(yield* room.restore(first.restore!.id)).toBe("uncertain")
    expect(yield* room.left).toMatchObject({ record: first.restore!.id })
  }),
)

// The desktop app gives up on a slow Restore by closing the request, which interrupts it on the server.
for (const held of ["staging", "replacing"] as const)
  it.live(`a Restore request cut off while ${held} the earlier version still finishes`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      const first = yield* room.save("C2", "First")
      const slow = yield* held === "staging" ? holdAt((file, flags) => staging(file) && flags === "wx") : holdRename
      const restoring = yield* Effect.forkScoped(room.restore(first.restore!.id))
      yield* slow.reached
      const stopping = yield* Effect.forkScoped(Fiber.interrupt(restoring), { startImmediately: true })
      yield* slow.release
      yield* Fiber.join(stopping)
      expect(yield* room.left).toEqual({
        folder: ["Archive", "Log.xlsx"],
        archived: 1,
        answers: [undefined, undefined],
        record: undefined,
      })
    }),
  )

const installed = process.env.INSTALLED ? it.live : it.live.skip
installed("real log: 15 new questions, 10 answers and 5 status changes share one approval and one archive", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const original = Array.from({ length: 10 }, (_, i) => ({ question: `Provide agreement ${i + 1}.` }))
    const initial = Workbook.prepare(
      { working: Workbook.blank(), create: true },
      { project: "Alder", append: original },
      "2026-01-01",
    )
    const before = Buffer.from(yield* WorkbookEngine.run(proc, Template.bytes(), { ...initial, sheet: Template.sheet }))
    const room = yield* dealWith(before, "Deal", Template.sheet)
    const append = Array.from({ length: 15 }, (_, i) => ({ question: `Provide annex ${i + 1}.` }))
    const answers = original.map((_, i) => ({ cell: `M${i + 6}`, value: `See file ${i + 1}.` }))
    const statuses = Array.from({ length: 5 }, (_, i) => ({ cell: `I${i + 6}`, value: "Closed" }))
    const { proposal, changes } = yield* room.draft({ edits: [...answers, ...statuses], append })
    const archive = path.join(room.folder, "Archive")
    const writing = yield* Effect.forkScoped(room.submit(proposal))
    const pending = yield* room.pending
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ action: "qa_write", metadata: { required: true } })
    expect(writing.pollUnsafe()).toBeUndefined()
    expect(fs.readFileSync(room.workbook)).toEqual(before)
    expect(fs.existsSync(archive)).toBe(false)
    const today = changes[1].value.date
    expect(today).toMatch(/^\d{4}-\d\d-\d\d$/)
    const expected = [
      ...answers.flatMap(({ cell, value }, i) => [`Q&A!${cell}  "" → "${value}"`, `Q&A!L${i + 6}  "" → "${today}"`]),
      ...statuses.map(({ cell }) => `Q&A!${cell}  "Open" → "Closed"`),
      ...append.flatMap(({ question }, i) => [
        `Q&A!E${i + 16}  "" → ${i + 11}`,
        `Q&A!I${i + 16}  "" → "Open"`,
        `Q&A!K${i + 16}  "" → "${question}"`,
        `Q&A!F${i + 16}  "" → "${today}"`,
      ]),
    ]
    expect(changes).toHaveLength(85)
    expect(pending[0]!.resources.slice(3)).toEqual(expected)
    yield* room.approve
    const saved = yield* Fiber.join(writing)
    expect(saved.data.changes).toEqual(expected)
    const files = fs.readdirSync(archive)
    expect(files).toHaveLength(1)
    expect(fs.readFileSync(path.join(archive, files[0]!))).toEqual(before)
    const { working } = yield* room.inspect({})
    expect(working.columns.party).toBe("G")
    expect(working.headings.G).toBe("Asking Party / Firm")
    expect(working.rows).toEqual([
      ...original.map(({ question }, i) => [
        i + 6,
        String(i + 1),
        question,
        "",
        answers[i]!.value,
        today,
        i < 5 ? "Closed" : "Open",
        "",
      ]),
      ...append.map(({ question }, i) => [i + 16, String(i + 11), question, "", "", "", "Open", ""]),
    ])
    expect(yield* room.restore(saved.restore!.id)).toBe("restored")
    expect(fs.readFileSync(room.workbook)).toEqual(before)
    expect(fs.readdirSync(archive)).toEqual(files)
  }),
)

installed("real log: a save keeps every formula as it is and has Excel calculate them", () =>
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

it.live("a workbook helper crash during a proposal leaves the log and archives untouched", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const error = yield* room.draft({ edits: [{ cell: "C2", value: "Crash the workbook helper" }] }).pipe(Effect.flip)
    expect(error.message).toContain("stopped unexpectedly")
    expect(fs.readFileSync(room.workbook, "utf8")).toBe(requests)
    expect((yield* room.left).archived).toBe(0)
  }),
)

testEffect(LayerNode.compile(AppProcess.node)).effect("a slow workbook helper reports a timeout", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const started = yield* Deferred.make<void>()
    const run = () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
    const reading = yield* WorkbookEngine.run({ ...proc, run }, Buffer.from(requests)).pipe(
      Effect.flip,
      Effect.forkChild,
    )
    yield* Deferred.await(started)
    yield* TestClock.adjust("60 seconds")
    const error = yield* Fiber.join(reading)
    expect(error.message).toContain("Reading the workbook took too long")
    expect(error.message).not.toMatch(/missing|delete/i)
  }),
)
