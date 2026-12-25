import { afterAll, expect, spyOn, test } from "bun:test"
import type { PathLike } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { Cause, Clock, Effect, Layer, Scope, Stream } from "effect"
import { sql } from "drizzle-orm"
import { Model } from "@opencode/schema/model"
import type { Columns } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { AppProcess } from "@opencode/util/process"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { WorkbookRestore } from "@opencode/core/diligence/qa/restore"
import { Template } from "@opencode/core/diligence/qa/template"
import { Diligence } from "@opencode/core/diligence/scope"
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
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { installation, runInstalled } from "../fixture/installed"
import { offlineModels } from "../fixture/models"
import { promptLocationNode } from "../fixture/prompt-location"
import { tmpdir, tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { toolIdentity } from "../lib/tool"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Project.node, KV.node])))

it.live("a worksheet binding survives added sources but cannot return with a revoked source", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const update = (selection: NonNullable<Project.UpdateInput["selection"]>) =>
      projects.update({ projectID: project.id, selection }).pipe(Effect.map((p) => p.selection))
    const first = { files: ["Ledger.xlsx"], folders: [] }
    const initial = yield* update(first)
    const qa = { file: "Ledger.xlsx", sheet: "Requests", create: false }
    const bound = yield* update({ ...first, experimental: { qa } })
    expect(bound?.experimental?.qa).toMatchObject(qa)
    expect(bound?.revision).toBe(initial?.revision)
    const added = yield* update({ ...first, folders: ["Extra"] })
    expect(added?.experimental?.qa).toEqual(bound?.experimental?.qa)
    const cleared = yield* update({ files: [], folders: ["Extra"] })
    expect(cleared?.experimental).toBeUndefined()
    expect((yield* update(first))?.experimental).toBeUndefined()
    const wrong = yield* update({ ...first, experimental: { qa: { ...qa, file: "Other.xlsx", create: true } } })
    expect(wrong?.experimental).toBeUndefined()
    const folder = { files: [], folders: ["Room"] }
    const create = { file: "Room/QA.xlsx", sheet: "Q&A", create: true }
    expect((yield* update({ ...folder, experimental: { qa: create } }))?.experimental?.qa).toMatchObject(create)
    expect((yield* update({ ...folder, experimental: { qa: null } }))?.experimental).toBeUndefined()
  }),
)

it.live("projects retain existing stored workbook bindings and grant revisions", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const kv = yield* KV.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const key = JSON.stringify(["selection", project.id, project.canonical])
    const access = { files: ["Ledger.xlsx"], folders: [], revision: "existing-access" }
    const qa = { file: "Ledger.xlsx", sheet: "Requests", create: false, revision: "existing-workbook" }
    yield* kv.set(key, { ...access, qa })

    const listed = (yield* projects.list()).find((entry) => entry.id === project.id)
    expect(listed?.selection).toEqual({ ...access, experimental: { qa } })
    const updated = yield* projects.update({
      projectID: project.id,
      selection: { files: access.files, folders: ["VDR"] },
    })
    expect(updated.selection).toEqual({ ...access, folders: ["VDR"], experimental: { qa } })
    expect(yield* kv.get(key)).toEqual({ ...access, folders: ["VDR"], qa })
  }),
)

const columns = {
  number: "Q #",
  raised: null,
  party: null,
  category: null,
  status: "Status",
  priority: null,
  question: "Questions",
  date: null,
  answer: "Response",
  reference: null,
}

it.live("a column change is saved and keeps the log's revision", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const kv = yield* KV.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const log = { file: "Ledger.xlsx", sheet: "Requests", create: false }
    const save = (qa: typeof log & { columns?: typeof columns }) =>
      projects
        .update({ projectID: project.id, selection: { files: [log.file], folders: [], experimental: { qa } } })
        .pipe(
          Effect.andThen(projects.list()),
          Effect.map((list) => list.find((entry) => entry.id === project.id)?.selection?.experimental?.qa),
        )
    const first = yield* save(log)
    // Restore finds its backup by the revision.
    const backup = WorkbookFiles.backupKey({ projectId: project.id, root: project.canonical })
    yield* kv.set(backup, "backup")
    const changed = { ...log, columns: { ...columns, status: "State" } }
    for (const qa of [{ ...log, columns }, changed])
      expect(yield* save(qa)).toEqual({ ...qa, revision: first!.revision })
    // Leaving the map out keeps the saved one.
    expect(yield* save(log)).toEqual({ ...changed, revision: first!.revision })
    expect(yield* kv.get(backup)).toBe("backup")
    expect((yield* save({ ...log, sheet: "Other", columns }))?.revision).not.toBe(first!.revision)
    expect(yield* kv.get(backup)).toBeUndefined()
  }),
)

const checked = "a log checked against the workbook"
if (Diligence.desktop) {
  process.execPath = path.join(path.dirname(process.env.OPENDILIGENCE_INSTALLATION!), "bun")
  let during: Effect.Effect<unknown, unknown> = Effect.void
  const helper = AppProcess.node.replace(
    Layer.effect(
      AppProcess.Service,
      Effect.gen(function* () {
        const processes = yield* AppProcess.Service
        return AppProcess.Service.of({
          ...processes,
          // Stands in for the workbook component. The test's workbook holds its sheets as JSON, and edits do nothing.
          run: (command, options) =>
            options?.stdin instanceof Buffer
              ? Effect.suspend(() => {
                  const change = during
                  during = Effect.void
                  return change
                }).pipe(
                  Effect.orDie,
                  Effect.as({
                    command: "opencode-workbook",
                    exitCode: 0,
                    stdout: options.stdin.subarray(options.stdin.indexOf("\n") + 1),
                    stderr: Buffer.alloc(0),
                    stdoutTruncated: false,
                    stderrTruncated: false,
                  }),
                )
              : processes.run(command, options),
        })
      }),
    ).pipe(Layer.provide(LayerNode.compile(AppProcess.node))),
  )
  const it = testEffect(AppNodeBuilder.build(LayerNode.group([Project.node, KV.node]), [helper]))
  const headings = { A1: "Q #", B1: "Questions", C1: "Response", D1: "Status", A2: 1, B2: "Provide the lease." }
  const sheet = {
    name: "Requests",
    visibility: "visible" as const,
    editable: true,
    internal: false,
    hidden: {},
    hiddenRows: [],
    hiddenColumns: [],
    tables: [],
    merged: [],
    formulas: [],
    reads: [],
    cells: headings,
  }
  const known = { A1: "Number", B1: "Question", A3: "Number", B3: "Question" }
  const sheets = [
    sheet,
    { ...sheet, name: "Locked", editable: false },
    { ...sheet, name: "Twice", cells: known },
    { ...sheet, name: "Requests\nStatus" },
    { ...sheet, name: "Lists", visibility: "hidden" as const, editable: false, cells: {} },
  ]
  const unnamed = "The name of this sheet isn't allowed in Excel. Rename the sheet."
  const log = { file: "Room/Ledger.xlsx", sheet: "Requests", create: false }
  // Runs something just before a file is opened for the nth time from now, as a slow share would allow.
  const interrupt = <E, R>(file: string, nth: number, change: Effect.Effect<unknown, E, R>) =>
    Effect.gen(function* () {
      const run = Effect.runPromiseWith(yield* Effect.context<R>())
      const open = fs.open
      let count = 0
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
            // A Mac also opens it for writing, only to get its current state.
            const reading = target === file && !(Number(flags) & fs.constants.O_RDWR)
            if (reading && ++count === nth) await run(change)
            return open(target, flags, mode)
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      )
    })
  const setup = Effect.gen(function* () {
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    yield* Effect.promise(() => Bun.write(path.join(dir.path, log.file), JSON.stringify(sheets)))
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const save = (qa?: (typeof log & { columns?: Columns }) | null, folders = ["Room"]) =>
      projects
        .update({ projectID: project.id, selection: { files: [], folders, experimental: { qa } } })
        .pipe(Effect.map((saved) => saved.selection?.experimental?.qa))
    yield* save()
    return { projects, project, save, file: path.join(project.canonical, log.file) }
  })

  it.live(`${checked} is refused with the reason`, () =>
    Effect.gen(function* () {
      const { projects, project, save, file } = yield* setup
      expect(yield* projects.workbookSheets(project.id, log.file)).toEqual({ sheets: sheets.map(Workbook.describe) })
      const missing =
        'The "Reply" heading is missing. Add or restore it in Excel, or check the Q&A log columns in Project Settings.'
      const refused = [
        [{ ...log, sheet: "Other", columns }, 'The workbook has no sheet named "Other". Choose the workbook again.'],
        [
          { ...log, sheet: "Locked", columns },
          "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel.",
        ],
        [{ ...log, sheet: "Requests\nStatus", columns }, unnamed],
        [log, "No Question column was found. Choose the heading row and columns."],
        [{ ...log, sheet: "Twice" }, "Rows 1 and 3 have the same headings. Remove one in Excel."],
        [{ ...log, columns: { ...columns, question: null } }, "Choose the Question column."],
        [{ ...log, columns: { ...columns, answer: "Reply" } }, missing],
        [
          { ...log, file: "Room/New.xlsx", create: true, columns },
          "A new log takes its columns from the standard template.",
        ],
      ] as const
      for (const [qa, message] of refused) expect(yield* save(qa).pipe(Effect.flip)).toMatchObject({ message })
      const saved = yield* save({ ...log, columns })
      expect(saved).toMatchObject({ ...log, columns })
      for (const same of [log, { ...log, columns }]) expect(yield* save(same)).toEqual(saved)
      // A new map for the saved log is checked too.
      expect(yield* save({ ...log, columns: { ...columns, answer: "Reply" } }).pipe(Effect.flip)).toMatchObject({
        message: missing,
      })
      expect(yield* save()).toEqual(saved)
      // The same choice is refused once the log can't be read. A change to the folders isn't.
      yield* Effect.promise(() => fs.writeFile(file, JSON.stringify([{ ...sheet, editable: false }])))
      expect(yield* save({ ...log, columns }).pipe(Effect.flip)).toMatchObject({
        message: "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel.",
      })
      expect(yield* save(undefined, ["Room", "Notes"])).toEqual(saved)
    }),
  )

  it.live(`${checked} is refused with what is wrong with the file`, () =>
    Effect.gen(function* () {
      const { projects, project, file } = yield* setup
      const fixture = (name: string) => fs.copyFile(path.join(import.meta.dir, "../fixtures/office", name), file)
      const faults: [() => Promise<unknown>, string][] = [
        [
          () => fixture("locked.xlsx"),
          "The workbook is password protected. Remove the password in Excel, then try again.",
        ],
        [
          () => fixture("model.xls"),
          "The workbook is in the old .xls format. In Excel, save it as an .xlsx file, then choose that file.",
        ],
        [() => fs.truncate(file, 0), "The workbook file is empty. Choose another workbook."],
        [() => fs.truncate(file, (20 << 20) + 1), "The workbook is over 20 MB. Use a smaller workbook."],
        [() => fs.link(file, file + ".link"), "The workbook is a link to another file. Choose the original file."],
        [() => fs.unlink(file), "The workbook is no longer there. Choose another workbook."],
      ]
      for (const [change, message] of faults) {
        yield* Effect.promise(() => fs.rm(file + ".link", { force: true }))
        yield* Effect.promise(change)
        expect(yield* projects.workbookSheets(project.id, log.file).pipe(Effect.flip)).toMatchObject({ message })
      }
    }),
  )

  it.live(`${checked} cannot replace a newer choice`, () =>
    Effect.gen(function* () {
      const { projects, project, save } = yield* setup
      const first = { ...log, columns }
      const next = { ...log, columns: { ...columns, status: null } }
      const both = ["Room", "Notes"]
      const newer = [
        { qa: null, folders: both },
        { qa: first, folders: ["Room"] },
        { qa: first, folders: [...both, "Fees"] },
      ]
      for (const { qa, folders } of newer) {
        yield* save(first, both)
        during = save(qa, folders)
        const error = yield* save(next, both).pipe(Effect.flip)
        expect(error).toMatchObject({
          message: "The selected files or the Q&A log changed. Choose the workbook again.",
        })
        const current = (yield* projects.list()).find((entry) => entry.id === project.id)?.selection
        expect(current?.folders).toEqual(folders)
        expect(current?.experimental?.qa).toEqual(qa ? { ...qa, revision: expect.any(String) } : undefined)
      }
      // The same choice sent twice is saved, in any folder order.
      yield* save(first, both)
      during = save(next, both.toReversed())
      expect(yield* save(next, both)).toMatchObject(next)
    }),
  )

  it.live(`${checked} is refused if it changes or loses access before the save`, () =>
    Effect.gen(function* () {
      const { save, file } = yield* setup
      const next = { ...log, columns: { ...columns, status: null } }
      yield* save({ ...log, columns })
      // Access that no longer includes the log.
      expect(yield* save(next, ["Notes"]).pipe(Effect.flip)).toMatchObject({
        message: "Choose an .xlsx workbook from the files the agent can use. Links to other files can't be used.",
      })
      for (const [change, message] of [
        [save(null), "The selected files or the Q&A log changed. Choose the workbook again."],
        [Effect.promise(() => fs.writeFile(file, "Changed")), "The workbook changed. Choose the workbook again."],
      ] as const) {
        during = change
        expect(yield* save(next).pipe(Effect.flip)).toMatchObject({ message })
      }
      expect(yield* save()).toBeUndefined()
    }),
  )

  const room = await tmpdir()
  afterAll(() => room[Symbol.asyncDispose]())
  const chat = testEffect(
    AppNodeBuilder.build(
      LayerNode.group([
        Bus.node,
        Database.node,
        Global.node,
        KV.node,
        Location.node,
        Permission.node,
        Plugin.node,
        PluginSupervisor.node,
        Project.node,
        Session.node,
        SessionContext.node,
        SessionStore.node,
      ]),
      [
        helper,
        offlineModels,
        Bus.node.replace(Bus.configured({ persist: true })),
        Config.node.replace(Config.testLayer()),
        Location.node.replace(Location.boundNode({ directory: AbsolutePath.make(room.path) })),
        LocationServiceMap.node.replace(promptLocationNode),
        SessionExecution.node.replace(SessionExecution.noopLayer),
      ],
    ),
  )
  chat.live(`${checked} is chosen or created in the chat only as approved`, () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const permissions = yield* Permission.Service
      const projects = yield* Project.Service
      const sessions = yield* Session.Service
      const context = yield* SessionContext.Service
      const location = yield* Location.Service
      yield* Plugin.awaitActivation
      const project = yield* projects.resolve(location.directory)
      yield* Effect.promise(() => Bun.write(path.join(room.path, log.file), JSON.stringify(sheets)))
      const both = ["Room", "Notes"]
      type Mapped = typeof log & { columns: Columns }
      const save = (qa: Mapped | typeof log | null, folders: string[]) =>
        projects.update({ projectID: project.id, selection: { files: [], folders, experimental: { qa } } })
      const selection = projects
        .list()
        .pipe(Effect.map((list) => list.find((entry) => entry.id === project.id)?.selection))

      const open = Effect.gen(function* () {
        const { id: sessionID } = yield* sessions.create({ location })
        const { tools } = yield* context.select(sessionID)
        const inboxID = SessionMessage.ID.create()
        const identity = { ...toolIdentity, sessionID, messageID: SessionMessage.ID.create() }
        yield* sessions.prompt({ id: inboxID, sessionID, text: "Set up the Q&A log.", resume: false })
        yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })
        yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID: identity.messageID,
          agent: Agent.defaultID,
          model: { id: Model.ID.make("fixture"), providerID: Provider.ID.make("fixture") },
          started: 0,
        })
        return (name: string, input: unknown) =>
          tools.execute({ ...identity, call: { type: "tool-call", name, id: name, input } }).pipe(
            Effect.map(({ content }) => {
              const part = content?.[0]
              return part?.type === "text" ? JSON.parse(part.text) : undefined
            }),
          )
      })
      const prompts: unknown[][] = []
      let reply: "once" | "reject" = "once"
      let waiting: Effect.Effect<unknown, unknown> = Effect.void
      yield* bus.subscribe(Permission.Event.Asked).pipe(
        Stream.runForEach(({ data }) =>
          Effect.gen(function* () {
            prompts.push([data.action, data.metadata?.required, ...data.resources])
            yield* waiting
            yield* permissions.reply({ requestID: data.id, reply })
          }).pipe(Effect.orDie),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      const root = path.basename(room.path)
      const newer = { ...log, columns: { ...columns, status: null } }
      const choose = {
        saved: { ...log, columns },
        changed: "The workbook or selection changed.",
        prompt: [
          "qa_write",
          true,
          log.file,
          `${root} · Requests · Use as the Q&A log`,
          "Number → Q #",
          "Date of Question → Not in this sheet",
          "Asking Party / Firm → Not in this sheet",
          "Category → Not in this sheet",
          "Status → Status",
          "Priority → Not in this sheet",
          "Question / Request → Questions",
          "Response Date → Not in this sheet",
          "Answer → Response",
          "VDR Reference Folder / referenced file → Not in this sheet",
        ],
      }
      const create = {
        saved: { file: "Room/New.xlsx", sheet: "Q&A", create: false, columns: Template.columns },
        changed: "A file with this name already exists. Choose a new name.",
        prompt: [
          "qa_write",
          true,
          "Room/New.xlsx",
          `${root} · Q&A · Create from the standard template · Use as the Q&A log`,
          'Q&A!E3  "Project []" → "Project Alder"',
        ],
      }
      const stale = "This comparison is no longer current."
      const all = [...both, "Fees"]
      const ledger = { file: log.file, sheet: log.sheet, columns }
      const setUp = Effect.fnUntraced(function* (call: Effect.Success<typeof open>, file: string) {
        // The sheet's own heading text is shown and saved, not this spelling.
        if (file === log.file)
          return yield* call("qa_select", { ...ledger, columns: { ...columns, question: " questions" } })
        const { inspection, ...inspected } = yield* call("qa_inspect", { create: file })
        expect(inspected.new).toBe(true)
        const { proposal } = yield* call("qa_propose", { inspection, project: "Alder" })
        return yield* call("qa_write", { proposal })
      })
      for (const { saved, changed, prompt } of [choose, create]) {
        yield* save(null, both)
        const setup = setUp(yield* open, saved.file)
        const file = path.join(room.path, saved.file)
        const text = Effect.promise(() => fs.readFile(file, "utf8").catch(() => undefined))
        const before = yield* text
        const reset = Effect.promise(() => (before === undefined ? fs.rm(file) : fs.writeFile(file, before)))
        const refused = Effect.fnUntraced(function* (message: string, qa?: Mapped, folders = both) {
          expect(Cause.pretty(yield* setup.pipe(Effect.sandbox, Effect.flip))).toContain(message)
          waiting = Effect.void
          const current = yield* selection
          expect(current?.folders).toEqual(folders)
          expect(current?.experimental?.qa).toEqual(qa && { ...qa, revision: expect.any(String) })
        })

        reply = "reject"
        yield* refused("Permission.DeclinedError")
        expect(yield* text).toBe(before)
        reply = "once"
        waiting = Effect.promise(() => fs.writeFile(file, "Changed"))
        yield* refused(changed)
        expect(yield* text).toBe("Changed")
        yield* reset

        // A newer choice of log is kept, and nothing is saved in a folder that was removed from the deal.
        waiting = save(newer, both)
        yield* refused(stale, newer)
        yield* save(null, both)
        waiting = save(null, ["Notes"])
        yield* refused(`${saved.file}: ${Diligence.removed}`, undefined, ["Notes"])
        expect(yield* text).toBe(before)
        // Other folders can be added or removed meanwhile.
        for (const folders of [all, ["Room"]]) {
          yield* save(null, both)
          waiting = save(null, folders)
          yield* setup
          waiting = Effect.void
          const current = yield* selection
          expect(current?.folders).toEqual(folders)
          expect(current?.experimental?.qa).toEqual({ ...saved, revision: expect.any(String) })
          expect((yield* text) === before).toBe(before !== undefined)
          yield* refused("already has a Q&A log", saved, folders)
          yield* save(null, both)
          yield* reset
        }
        expect(prompts.splice(0)).toEqual(Array(6).fill(prompt))
      }

      yield* save(null, both)
      const blocked = yield* open
      const missing = " is missing or not selected."
      const choice = missing + " Choose a workbook in the current selection."
      const archived = "Files in an Archive folder are old. Use a current workbook as the Q&A log."
      const naming = "The name of a new log must end in .xlsx and can't contain : or \\."
      for (const [name, input, message] of [
        [
          "qa_select",
          { ...ledger, columns: { ...columns, answer: "Reply" } },
          'The "Reply" heading is missing. Use the exact text from qa_inspect with candidate.',
        ],
        ["qa_select", { ...ledger, sheet: "Requests\nStatus" }, unnamed],
        ["qa_select", { ...ledger, file: "Room/Gone.xlsx" }, "Room/Gone.xlsx" + choice],
        ["qa_select", { ...ledger, file: "Fees/Log.xlsx" }, "Fees/Log.xlsx" + choice],
        ["qa_select", { ...ledger, file: "Room/Archive/Ledger.xlsx" }, archived],
        ["qa_inspect", { create: "Room/Archive/New.xlsx" }, archived],
        ["qa_inspect", { create: "Room/New" }, naming],
        ["qa_inspect", { create: "Room/Q:A.xlsx" }, naming],
        ["qa_inspect", { create: "Room/\\A.xlsx" }, naming],
        ["qa_inspect", { create: log.file }, create.changed],
      ] as const)
        expect(yield* blocked(name, input).pipe(Effect.flip)).toMatchObject({ message })
      expect(prompts).toEqual([])
      const candidates = yield* blocked("qa_inspect", { candidate: log.file })
      expect(candidates.sheets).toMatchObject(sheets.map(({ name, visibility }) => ({ sheet: name, visibility })))

      // The model can't replace a log that is set, so the advice is for the banker.
      const later = { ...log, file: "Room/Later/New.xlsx", create: true }
      const first = path.join(room.path, later.file)
      const moved = path.join(room.path, log.file)
      yield* Effect.promise(() => fs.mkdir(path.dirname(first)))
      for (const [qa, change, reason] of [
        [later, () => fs.writeFile(first, ""), "A file with this name already exists."],
        [later, () => fs.rm(path.dirname(first), { recursive: true }), `The folder for ${later.file}${missing}`],
        [choose.saved, () => fs.rename(moved, moved + ".old"), log.file + missing],
      ] as const) {
        yield* save(qa, both)
        yield* Effect.promise(change)
        const message = `${reason} The banker can change the Q&A log in Project Settings.`
        expect(yield* blocked("qa_inspect", {}).pipe(Effect.flip)).toMatchObject({ message })
      }
      yield* Effect.promise(() => fs.rename(moved + ".old", moved))
      yield* save(null, both)

      // The file is saved, but the database refuses the setting until the next start.
      const { db } = yield* Database.Service
      const refuse = db.run(
        sql`CREATE TRIGGER refuse BEFORE UPDATE ON kv WHEN NEW.key LIKE '["selection"%' BEGIN SELECT RAISE(ABORT, 'full'); END`,
      )
      const restart = db.run(sql`DROP TRIGGER refuse`).pipe(Effect.andThen(WorkbookRestore.recover))
      waiting = refuse
      const { recovery } = yield* setUp(yield* open, create.saved.file)
      expect(recovery).toBe(
        "The file was created, but it isn't set as the Q&A log until the app restarts. Tell the banker.",
      )
      expect((yield* selection)?.experimental).toBeUndefined()
      yield* restart
      expect((yield* selection)?.experimental?.qa).toMatchObject(create.saved)
      expect(prompts.splice(0)).toEqual([create.prompt])

      // Auto-accept may still answer for a save to the log that is set.
      // An approved heading joins the saved columns, even if the banker had marked it "Not in this sheet".
      const added = { ...columns, raised: "Date of Question" }
      const addHeading = Effect.fnUntraced(function* (call: Effect.Success<typeof open>) {
        const { inspection } = yield* call("qa_inspect", {})
        const { proposal } = yield* call("qa_propose", { inspection, headings: ["raised"] })
        return yield* call("qa_write", { proposal })
      })
      const undo =
        "Restore previous version below this reply can undo only the latest save. Later workbook edits are protected."
      for (const [approving, recovery, saved] of [
        [Effect.void, undo, added],
        [refuse, `${undo} The app won't use the new columns until it restarts. Tell the banker.`, columns],
      ] as const) {
        yield* save(choose.saved, both)
        waiting = approving
        expect(yield* addHeading(yield* open)).toMatchObject({ recovery })
        expect(prompts.splice(0)).toEqual([
          ["qa_write", undefined, log.file, `${root} · Requests`, 'Requests!E1  "" → "Date of Question"'],
        ])
        expect((yield* selection)?.experimental?.qa?.columns).toEqual(saved)
      }
      yield* restart
      expect((yield* selection)?.experimental?.qa?.columns).toEqual(added)
      waiting = Effect.void

      // The date follows the banker's computer, here half an hour before midnight.
      yield* save(choose.saved, both)
      const answering = yield* open
      const { inspection } = yield* answering("qa_inspect", {})
      const now = new Date(2026, 11, 21, 23, 30).getTime()
      const clock: Clock.Clock = Object.assign(Object.create(Clock.Clock.defaultValue()), {
        currentTimeMillisUnsafe: () => now,
        currentTimeMillis: Effect.succeed(now),
      })
      const edits = [{ cell: "C2", value: "Uploaded." }]
      const proposed = yield* answering("qa_propose", { inspection, headings: ["date"], edits }).pipe(
        Effect.provideService(Clock.Clock, clock),
      )
      expect(proposed.changes).toMatchObject([{ value: "Response Date" }, edits[0], { value: { date: "2026-12-21" } }])

      // The chosen file is read again after the approval, without holding the database, and checked once more in the end.
      const ledgerFile = path.join(room.path, log.file)
      const text = yield* Effect.promise(() => fs.readFile(ledgerFile, "utf8"))
      const edit = Effect.promise(() => fs.writeFile(ledgerFile, "Changed"))
      for (const [nth, change, message] of [
        [1, save(null, ["Notes"]), Diligence.removed],
        [2, edit, choose.changed],
      ] as const) {
        yield* save(null, both)
        const error = yield* Effect.scopedWith((scope) => {
          waiting = interrupt(ledgerFile, nth, change).pipe(Scope.provide(scope))
          return open.pipe(
            Effect.flatMap((call) => setUp(call, log.file)),
            Effect.flip,
          )
        })
        expect(error).toMatchObject({ message: expect.stringContaining(message) })
        expect((yield* selection)?.experimental).toBeUndefined()
      }
      yield* Effect.promise(() => fs.writeFile(ledgerFile, text))
      waiting = Effect.void

      // A workbook that is removed from the deal while it is inspected is not shown.
      yield* save(null, both)
      const removedMeanwhile = yield* Effect.scopedWith((scope) =>
        interrupt(ledgerFile, 1, save(null, ["Notes"])).pipe(
          Scope.provide(scope),
          Effect.andThen(open),
          Effect.flatMap((call) => call("qa_inspect", { candidate: log.file })),
          Effect.flip,
        ),
      )
      expect(removedMeanwhile).toMatchObject({ message: `${log.file}: ${Diligence.removed}` })

      // A share can carry out the save and lose its reply. The file then tells, also for a log that isn't set yet.
      const dropped = () => Promise.reject(Object.assign(new Error("dropped"), { code: "EIO" }))
      yield* Effect.promise(() => fs.rm(path.join(room.path, create.saved.file)))
      const createLog = (call: Effect.Success<typeof open>) => setUp(call, create.saved.file)
      for (const [step, qa, act, saved] of [
        ["link", null, createLog, create.saved],
        ["rename", choose.saved, addHeading, { ...log, columns: added }],
      ] as const) {
        yield* save(qa, both)
        const real = fs[step]
        const spy = spyOn(fs, step).mockImplementation((from: PathLike, to: PathLike) => real(from, to).then(dropped))
        const result = yield* act(yield* open).pipe(Effect.ensuring(Effect.sync(() => spy.mockRestore())))
        expect(result).toMatchObject({ file: saved.file, recovery: expect.not.stringContaining("restarts") })
        expect((yield* selection)?.experimental?.qa).toEqual({ ...saved, revision: expect.any(String) })
      }
      // A share that dropped doesn't make the log a missing one.
      const lost = yield* open
      const spy = spyOn(fs, "lstat").mockImplementation(dropped)
      const error = yield* lost("qa_inspect", {}).pipe(
        Effect.flip,
        Effect.ensuring(Effect.sync(() => spy.mockRestore())),
      )
      expect(error).toMatchObject({ message: "The file is locked or the network share is unavailable. Retry." })
    }),
  )
} else
  test(`${checked} is saved only when it can be read`, async () => {
    await using dir = await installation({ credentialID: "crd_qa_check" })
    const office = path.join(dir.path, "engines", "office")
    await Promise.all([
      Bun.write(path.join(dir.path, "bun"), "stand-in"),
      Bun.write(path.join(office, "OpenCode Office Engine", "opencode-workbook"), "stand-in"),
      Bun.write(path.join(office, "OpenCode Office Engine", "opencode-workbook.exe"), "stand-in"),
      Bun.write(path.join(office, "OpenCode Office Engine.app/Contents/MacOS", "opencode-workbook"), "stand-in"),
    ])
    await runInstalled(dir.file, [
      "--define",
      `OPENDILIGENCE_WORKBOOK_SHA256:${JSON.stringify(Hash.sha256("stand-in"))}`,
      "-t",
      checked,
      import.meta.path,
    ])
  })
