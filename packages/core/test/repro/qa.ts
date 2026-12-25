// Drives the real workbook tools in their own process, started by workbook-launch.ts.
import { afterAll } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Fiber, Schedule } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { Form } from "@opencode/core/form"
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
      Form.node,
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

const COLS = { number: "Number", question: "Question", category: null, priority: null, reference: "Reference", raised: null, party: null, answer: "Answer", date: "Response Date", status: "Status" }
const FX = path.join(import.meta.dir, "workbook") + "/"
const out: string[] = []
const log = (title: string, value: unknown) => {
  out.push(`\n=== ${title}\n${typeof value === "string" ? value : JSON.stringify(value, null, 1)}`)
  fs.writeFileSync(process.env.REPRO_OUT!, out.join("\n"))
}
// A chat with one real qa log bound, like dealWith in qa-save-sidecar.ts.
const chat = Effect.fnUntraced(function* (file: string | undefined, others: string[] = [], sheet = "Requests") {
  const projects = yield* Project.Service
  const sessions = yield* Session.Service
  const context = yield* SessionContext.Service
  const location = yield* Location.Service
  const bus = yield* Bus.Service
  const permission = yield* Permission.Service
  yield* Plugin.awaitActivation
  const project = yield* projects.resolve(location.directory)
  const folder = path.join(project.canonical, "Deal")
  yield* Effect.sync(() => {
    fs.rmSync(folder, { recursive: true, force: true })
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, "Notes.txt"), "Pension deficit notes. Nothing else.")
    if (file) fs.copyFileSync(FX + file, path.join(folder, "Log.xlsx"))
    for (const f of others) fs.copyFileSync(FX + f, path.join(folder, f))
  })
  yield* projects.update({ projectID: project.id, selection: { files: [], folders: [] } })
  yield* projects.update({ projectID: project.id, selection: { files: [], folders: ["Deal"] } })
  if (file)
    yield* projects.update({
      projectID: project.id,
      selection: {
        files: [],
        folders: ["Deal"],
        experimental: { qa: [{ file: "Deal/Log.xlsx", sheet, create: false, columns: COLS }] },
      },
    })
  const { id: sessionID } = yield* sessions.create({ location })
  const messageID = SessionMessage.ID.create()
  const selected = yield* context.select(sessionID)
  const inboxID = SessionMessage.ID.create()
  yield* sessions.prompt({ id: inboxID, sessionID, text: "Go.", resume: false })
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
        Effect.map((r) => (r.content ?? []).map((p) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n")),
        Effect.catch((e) => Effect.succeed("TOOL ERROR: " + (e as { message: string }).message)),
      )
  const approve = permission.forSession(sessionID).pipe(
    Effect.filterOrFail((r) => r.length > 0),
    Effect.retry(Schedule.spaced("5 millis")),
    Effect.tap(([r]) => Effect.sync(() => log("REQUEST metadata", JSON.stringify((r as any).metadata ?? null)))),
    Effect.flatMap(([r]) => permission.reply({ requestID: r!.id, reply: "once" }).pipe(Effect.as(r!.resources))),
  )
  return { selected, call, approve, sessionID, messageID }
})

const say = (
  c: { call: (n: string, i: unknown) => Effect.Effect<string, never, any> },
  title: string,
  name: string,
  input: unknown,
) =>
  c.call(name, input).pipe(Effect.tap((t) => Effect.sync(() => log(`${title}  ${name} ${JSON.stringify(input)}`, t))))


const keep = (name: string) => Effect.sync(() => fs.copyFileSync(path.join(room.path, "Deal/Log.xlsx"), process.env.KEEP + "/" + name))
const round = Effect.fnUntraced(function* (title: string, file: string, input: any, opts: { others?: string[]; returned?: string; sheet?: string; save?: string; list?: number } = {}) {
  const c = yield* chat(file, opts.others ?? [], opts.sheet)
  const i = yield* say(c, title, "qa_inspect", { ...(opts.returned ? { returned: opts.returned } : {}), ...(opts.list ? { list: opts.list } : {}) })
  if (!i.startsWith("{")) return
  const p = yield* say(c, title, "qa_propose", { inspection: JSON.parse(i).inspection, ...input }).pipe(
    Effect.timeoutOrElse({ duration: "8 seconds", orElse: () => Effect.succeed("TIMEOUT (asks the banker)") }))
  if (!p.startsWith("{")) return log(title + " PROPOSAL", p)
  const { proposal } = JSON.parse(p)
  if (!proposal || !opts.save) return
  const asked = yield* Effect.forkScoped(c.approve)
  yield* say(c, title, "qa_write", { proposal })
  log(title + " APPROVAL", yield* Fiber.join(asked))
  yield* keep(opts.save)
  yield* say(c, title + " after", "qa_inspect", {})
  yield* say(c, title + " after", "read", { path: "Deal/Log.xlsx" })
})

it.live("zz all", () => Effect.gen(function* () {
  const add = { append: [{ question: "Provide the board minutes." }] }
  yield* round("A ERRORS APPEND", "LogOdd.xlsx", add, { save: "odd.xlsx" })
  yield* round("B ERROR CELL", "Fix.xlsx", { edits: [{ cell: "D7", value: "See VDR 6." }] })
  yield* round("C RETURNED", "Fix.xlsx", {}, { others: ["FixReturned.xlsx"], returned: "Deal/FixReturned.xlsx", save: "ret.xlsx" })
  yield* round("F FORMULA", "Fix.xlsx", { edits: [{ cell: "D5", value: "3.6x" }] })
  yield* round("H SEQ", "Seq.xlsx", add, { save: "seq.xlsx" })
  yield* round("K MERGED EMPTY", "MergeAnswer.xlsx", { edits: [{ cell: "D2", value: "See VDR 1." }] }, { save: "m1.xlsx" })
  yield* round("K MERGED FILLED", "MergeAnswer.xlsx", { edits: [{ cell: "D3", value: "See VDR 9." }] }, { save: "m2.xlsx" })
  yield* round("K MERGED DOWN", "MergeDown.xlsx", { edits: [{ cell: "D3", value: "See VDR 9." }] })
  yield* round("K MIDDLE", "Middle.xlsx", add, { save: "mid.xlsx" })
  yield* round("J1 TWO LISTS", "Two.xlsx", add, { list: 2, save: "two1.xlsx" })
  yield* round("J2 TWO LISTS", "Two.xlsx", add, { list: 7, save: "two2.xlsx" })
  yield* round("J0 TWO LISTS unnamed", "Two.xlsx", add)
  yield* round("J3 TWO LISTS", "TwoGap.xlsx", add, { list: 2, save: "two3.xlsx" })
  yield* round("J4 TWO LISTS", "Fine.xlsx", add, { list: 2, save: "two4.xlsx" })
  for (const [f, input] of [["LogOdd.xlsx", {}], ["Middle.xlsx", {}], ["LogBase.xlsx", {}], ["Seq.xlsx", {}], ["MergeAnswer.xlsx", {}], ["Two.xlsx", { list: 2 }], ["Two.xlsx", { list: 7 }], ["Fix.xlsx", { returned: "Deal/FixReturned.xlsx" }]] as const) {
    const c = yield* chat(f, ["FixReturned.xlsx"])
    const r = yield* c.selected.tools.execute({ ...toolIdentity, sessionID: c.sessionID, messageID: c.messageID, call: { type: "tool-call", name: "qa_inspect", id: "m" + f, input } }).pipe(Effect.result)
    log("USER SEES qa_inspect " + f + JSON.stringify(input), r._tag === "Failure" ? "FAILED " + (r.failure as any).message : JSON.stringify(r.success.metadata ?? null))
  }
}), 300_000)
