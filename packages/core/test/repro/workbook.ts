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

const FX = path.join(import.meta.dir, "workbook") + "/"
const out: string[] = []
const log = (title: string, value: unknown) => {
  out.push(`\n=== ${title}\n${typeof value === "string" ? value : JSON.stringify(value, null, 1)}`)
  fs.writeFileSync(process.env.REPRO_OUT!, out.join("\n"))
}
// A chat with one real qa log bound, like dealWith in qa-save-sidecar.ts.
const chat = Effect.fnUntraced(function* (file: string | undefined, others: string[] = []) {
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
        experimental: { qa: [{ file: "Deal/Log.xlsx", sheet: "Requests", create: false }] },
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
    Effect.flatMap(([r]) => permission.reply({ requestID: r!.id, reply: "once" }).pipe(Effect.as(r!.resources))),
  )
  return { selected, call, approve }
})

const say = (
  c: { call: (n: string, i: unknown) => Effect.Effect<string, never, any> },
  title: string,
  name: string,
  input: unknown,
) =>
  c.call(name, input).pipe(Effect.tap((t) => Effect.sync(() => log(`${title}  ${name} ${JSON.stringify(input)}`, t))))

it.live(
  "zz all",
  () =>
    Effect.gen(function* () {
      // 2
      const c = yield* chat(undefined, ["Summary.xlsx", "Model.xlsx", "ModelStale.xlsx"])
      for (const t of c.selected.tools.definitions)
        if (["read", "grep", "financial_model"].includes(t.name)) log(`DESCRIPTION ${t.name}`, t.description)
      yield* say(c, "2", "read", { path: "Deal/Summary.xlsx" })
      yield* say(c, "2", "grep", { pattern: "Revenue|Total|1\\.[0-9]", path: "Deal/Summary.xlsx" })
      for (const p of ["1234567", "1,234,567", "12.46", "3.54", "1733"])
        yield* say(c, "2", "grep", { pattern: p, path: "Deal/Summary.xlsx", literal: true })
      yield* say(c, "2", "financial_model", { source: "Deal/Summary.xlsx", code: "return input" })
      // 14
      yield* say(c, "14", "read", { path: "Deal/Model.xlsx" })
      // Hardcodes the price uplift (Assumptions!B2) as 1, i.e. leaves the link out.
      const script = `const v = Object.fromEntries(input.split("\\n").map(l => [l.split(": ")[0], parseFloat(l.split(": ")[1])]));
const revenue = v["Model!B1"] * (1 + v["Assumptions!B1"]);
const ebitda = revenue * (1 - v["Assumptions!B3"]);
return { revenue, ebitda, enterpriseValue: ebitda * v["Assumptions!B4"] }`
      yield* say(c, "14 missing link", "financial_model", { source: "Deal/Model.xlsx", code: script })
      yield* say(c, "14 hardcoded price 1.02, sensitivity to 1.10 ignored", "financial_model", {
        source: "Deal/Model.xlsx",
        code: script.replace("return {", "const price = 1.02; return { priceUplift: v['Assumptions!B2'], "),
      })
      const scenarios = [[{ cell: "Assumptions!B2", value: 1.1 }]]
      for (const source of ["Deal/Model.xlsx", "Deal/ModelStale.xlsx"])
        yield* say(c, "14", "recalculate_workbook", { source, outputs: ["Model!B2:B4"], scenarios })
      yield* say(c, "14 stale", "financial_model", { source: "Deal/ModelStale.xlsx", code: "return input" })
      // 3
      const o = yield* chat("LogOdd.xlsx")
      for (const t of o.selected.tools.definitions)
        if (["qa_inspect"].includes(t.name)) log(`DESCRIPTION ${t.name}`, t.description)
      yield* say(o, "3 bound", "qa_inspect", {})
      yield* say(o, "3 candidate", "qa_inspect", { candidate: "Deal/Log.xlsx" })
      yield* say(o, "3", "read", { path: "Deal/Log.xlsx" })
      const odd = JSON.parse(yield* say(o, "3 evidence", "qa_inspect", { evidence: "pension" }))
      yield* say(o, "3 propose answer on error cell", "qa_propose", {
        inspection: odd.inspection,
        edits: [{ cell: "D3", value: "Net debt is 10." }],
      })
      const odd2 = JSON.parse(yield* say(o, "3 evidence again", "qa_inspect", { evidence: "pension" }))
      yield* say(o, "3 append", "qa_propose", {
        inspection: odd2.inspection,
        append: [{ question: "Provide the board minutes." }],
      })
      // Repeats of the question in the number row's neighbour: nothing about rows 5 and 6 is expected.
      // 15
      for (const file of ["LogDup.xlsx", "LogDupLast.xlsx", "LogCounts.xlsx"]) {
        const d = yield* chat(file)
        const first = JSON.parse(yield* say(d, `15 ${file}`, "qa_inspect", { evidence: "pension" }))
        const p = JSON.parse(
          yield* say(d, `15 ${file}`, "qa_propose", {
            inspection: first.inspection,
            append: [{ question: "Provide the insurance policies." }],
          }),
        )
        const asked = yield* Effect.forkScoped(d.approve)
        yield* say(d, `15 ${file}`, "qa_write", { proposal: p.proposal })
        log(`15 ${file} APPROVAL PROMPT the banker sees`, yield* Fiber.join(asked))
        const after = JSON.parse(yield* say(d, `15 ${file} after save`, "qa_inspect", {}))
        if (file === "LogDup.xlsx")
          yield* say(d, "15 edit one of the two No. 2", "qa_propose", {
            inspection: after.inspection,
            edits: [{ cell: "D4", value: "See VDR 4." }],
          })
      }
    }),
  120_000,
)
