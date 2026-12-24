// Drives the real session loop, subagent tool and Q&A tools with a scripted model, in its own process, started by
// qa-save.test.ts with a stand-in workbook engine.
import { expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { ChatCompletions } from "@opencode/ai/apis"
import { AI } from "@opencode/ai/effect"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { PluginHost } from "@opencode/core/plugin/host"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Goal } from "@opencode/schema/goal"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { and, eq } from "drizzle-orm"
import { Context, Deferred, Effect, Layer, Schedule, Schema, Stream } from "effect"
import { languageModel } from "../../../ai/test/lib/model"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)
const refused = "Only an active lead responding to a fresh banker request can change the log."

const nodes = LayerNode.group([Database.node, KV.node, Project.node, Session.node, LocationServiceMap.node])
// Every request goes to the scripted model, which tells lead and reviewer apart by the model ID.
const models = Layer.succeed(
  SessionRunnerModel.Service,
  SessionRunnerModel.Service.of({
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: (_session, _available, request) =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: request.agent,
            provider: "test",
            api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
          }),
          {
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: [],
            limit: { context: 200_000, output: 32_000 },
          },
        ),
      ),
  }),
)

type Step = Effect.Effect<TestLLM.Response>

// A deal with a Q&A log, and a chat whose lead follows `script`. Reviewers answer once `report` lets them.
const deal = Effect.gen(function* () {
  const dir = yield* tmpdirScoped()
  const workbook = path.join(dir.path, "Deal", "Log.xlsx")
  yield* Effect.promise(async () => {
    await Bun.write(path.join(dir.path, "Notes.txt"), "notes")
    await Bun.write(
      workbook,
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
          cells: { A1: "Number", B1: "Question", C1: "Answer", D1: "Status", A2: 1, B2: "Provide the schedule." },
        },
      ]),
    )
  })
  const scope = yield* Effect.scope
  const global = yield* Layer.buildWithScope(tempGlobalLayer, scope)
  const ai = yield* Layer.buildWithScope(TestLLM.layer(), scope)
  const app = yield* Layer.buildWithScope(
    AppNodeBuilder.build(nodes, [
      Database.node.replace(Database.configured({ path: ":memory:" })),
      Global.node.replace(Layer.succeedContext(global)),
      offlineModels,
      LayerNodePlatform.aiClient.replace(Layer.succeedContext(ai as Context.Context<AI.Service>)),
      SessionRunnerModel.node.replace(models),
    ]),
    scope,
  )
  const sessions = Context.get(app, Session.Service)
  const projects = Context.get(app, Project.Service)
  const { db } = Context.get(app, Database.Service)
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const local = yield* Layer.buildWithScope(Context.get(app, LocationServiceMap.Service).get(location), scope)
  yield* Context.get(local, Plugin.Service).awaitActivation
  const project = yield* projects.resolve(location.directory)
  const select = (files: string[]) =>
    projects.update({
      projectID: project.id,
      selection: {
        files,
        folders: ["Deal"],
        experimental: { qa: [{ file: "Deal/Log.xlsx", sheet: "Requests", create: false }] },
      },
    })
  yield* projects.update({ projectID: project.id, selection: { files: ["Notes.txt"], folders: ["Deal"] } })
  yield* select(["Notes.txt"])
  const { id: sessionID } = yield* sessions.create({
    location,
    model: Model.Ref.make({ id: Model.ID.make("lead"), providerID: Provider.ID.make("test") }),
  })
  const reports = yield* Deferred.make<void>()
  const reviewers: Step[] = []
  const script: Step[] = []
  yield* Context.get(ai, TestLLM.Test).serve((request) => {
    if (request.model.id === "build")
      return Stream.unwrap((script.shift() ?? Effect.succeed(TestLLM.text("Done.", "done"))).pipe(Effect.map(toStream)))
    if (request.model.id !== "general") return TestLLM.text("Title", "title")
    const answer = reviewers.shift() ?? Effect.succeed(TestLLM.text("Nothing found.", "report"))
    return Stream.unwrap(Deferred.await(reports).pipe(Effect.andThen(answer), Effect.map(toStream)))
  })
  const rows = db
    .select({ type: SessionMessageTable.type })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.session_id, sessionID))
    .orderBy(SessionMessageTable.seq)
    .all()
    .pipe(Effect.orDie)
  // What each Q&A call returned, in order.
  const calls = sessions.messages({ sessionID, order: "asc" }).pipe(
    Effect.orDie,
    Effect.map((messages) =>
      messages
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .flatMap((part) => (part.type === "tool" && part.name.startsWith("qa_") ? [part] : []))
        .map((part) => {
          if (part.state.status === "error") return { name: part.name, error: part.state.error.message }
          const content = part.state.status === "completed" ? part.state.content[0] : undefined
          return { name: part.name, data: JSON.parse(content?.type === "text" ? content.text : "null") }
        }),
    ),
  )
  const last = calls.pipe(Effect.map((all) => all.at(-1)?.data ?? {}))
  const until = <A>(value: Effect.Effect<A>, ready: (value: A) => boolean) =>
    value.pipe(Effect.repeat({ until: ready, schedule: Schedule.spaced("5 millis") }), Effect.timeout("15 seconds"))
  const permission = Context.get(local, Permission.Service)
  // The banker answers every save with `reply`, and `approved` keeps what they were asked.
  const approved: string[] = []
  const banker = { reply: "once" as "once" | "reject" }
  yield* permission
    .forSession(sessionID)
    .pipe(
      Effect.flatMap(
        Effect.forEach((request) =>
          permission
            .reply({ requestID: request.id, reply: banker.reply })
            .pipe(Effect.tap(() => Effect.sync(() => approved.push(request.action)))),
        ),
      ),
      Effect.repeat(Schedule.spaced("5 millis")),
      Effect.forkScoped,
    )
  const id = () => crypto.randomUUID()
  const call = (name: string, input: unknown) => TestLLM.toolCall(id(), name, input)
  const propose = (edit: { cell: string; value: string }) =>
    last.pipe(Effect.map(({ inspection }) => call("qa_propose", { inspection, edits: [edit] })))
  return {
    db,
    kv: Context.get(app, KV.Service),
    agents: Context.get(local, Agent.Service),
    requests: Context.get(ai, TestLLM.Test).requests(),
    sessions,
    sessionID,
    select,
    workbook,
    calls,
    approved,
    banker,
    reviewers,
    call,
    types: rows.pipe(Effect.map((all) => all.map((row) => row.type))),
    // Lets the reviewers finish.
    report: Deferred.succeed(reports, undefined),
    // Waits until a report is in the lead's inbox, so its next step starts with it.
    reported: until(
      db
        .select({ id: SessionInboxTable.id })
        .from(SessionInboxTable)
        .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.type, "synthetic")))
        .all()
        .pipe(Effect.orDie),
      (pending) => pending.length > 0,
    ).pipe(Effect.orDie),
    settled: (count: number) =>
      until(rows, (all) => all.filter((row) => row.type === "idle").length >= count).pipe(
        Effect.andThen(sessions.wait(sessionID)),
      ),
    ask: (text: string, ...steps: Step[]) =>
      Effect.suspend(() => {
        script.push(...steps)
        return sessions.prompt({ sessionID, text })
      }),
    then: (...steps: Step[]) => Effect.sync(() => void script.push(...steps)),
    say: (text: string): Step => Effect.succeed(TestLLM.text(text, id())),
    launch: Effect.sync(() => call("subagent", { agent: "general", description: "review", prompt: "Review it." })),
    inspect: Effect.sync(() => call("qa_inspect", {})),
    propose: propose({ cell: "C2", value: "Attached." }),
    close: propose({ cell: "D2", value: "Closed" }),
    write: last.pipe(Effect.map(({ proposal }) => call("qa_write", { proposal }))),
    answer: Effect.sync(() => JSON.parse(fs.readFileSync(workbook, "utf8"))[0].cells.C2),
  }
})

const toStream = (response: TestLLM.Response) => {
  if (Stream.isStream(response)) return response
  if (Array.isArray(response)) return Stream.fromIterable(response)
  return Stream.die("Unexpected response")
}

it.live("a report that arrives while the lead works keeps the request open until the save", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.ask(
      "Review the documents and update the log.",
      room.launch,
      // This step ends after the report is in, so the next one starts with it.
      room.report.pipe(Effect.andThen(room.reported), Effect.andThen(room.inspect)),
      room.inspect,
      room.propose,
      room.write,
    )
    yield* room.settled(1)
    expect((yield* room.types).filter((type) => type !== "assistant")).toEqual(["user", "synthetic", "idle"])
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual([
      "qa_inspect",
      "qa_inspect",
      "qa_propose",
      "qa_write",
    ])
    expect(room.approved).toEqual(["qa_write"])
    expect(yield* room.answer).toBe("Attached.")
  }),
)

it.live("a report that wakes the lead after it ended its reply keeps the request open", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.ask("Review the documents and update the log.", room.launch, room.say("Reviewing."))
    yield* room.settled(1)
    yield* room.then(room.inspect, room.propose, room.write)
    yield* room.report
    yield* room.settled(2)
    expect((yield* room.types).filter((type) => type !== "assistant")).toEqual(["user", "idle", "synthetic", "idle"])
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual(["qa_inspect", "qa_propose", "qa_write"])
    expect(room.approved).toEqual(["qa_write"])
    expect(yield* room.answer).toBe("Attached.")
  }),
)

it.live("a reviewer that failed keeps the request open too", () =>
  Effect.gen(function* () {
    const room = yield* deal
    room.reviewers.push(Effect.die(new Error("The reviewer failed.")))
    yield* room.ask("Review the documents.", room.launch, room.say("Reviewing."))
    yield* room.settled(1)
    yield* room.then(room.inspect)
    yield* room.report
    yield* room.settled(2)
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual(["qa_inspect"])
  }),
)

type Room = Effect.Success<typeof deal>

// Each happens while the lead works, beside a report that alone would keep the request open.
const meanwhile: Record<string, (room: Room) => Effect.Effect<unknown, unknown>> = {
  "an unrelated notice": (room) => room.sessions.synthetic({ sessionID: room.sessionID, text: "A command ended." }),
  "an automation's task": (room) =>
    room.sessions.synthetic({
      sessionID: room.sessionID,
      text: "Update the log.",
      metadata: { source: "automation" },
    }),
  "a report from a reviewer the lead did not start": (room) =>
    Effect.gen(function* () {
      const other = yield* room.sessions.create({ parentID: room.sessionID, agent: Agent.ID.make("general") })
      yield* room.sessions.synthetic({
        sessionID: room.sessionID,
        text: "Update the log.",
        metadata: { source: "subagent", childID: other.id, agent: "general", state: "completed" },
      })
    }),
  "a banker message that is still waiting": (room) =>
    room.sessions.prompt({ sessionID: room.sessionID, text: "Wait.", delivery: "queue" }),
  "a resumed attempt": (room) =>
    room.db.update(SessionTable).set({ resume_attempts: 1 }).where(eq(SessionTable.id, room.sessionID)).run(),
  "a restart since the request": (room) =>
    room.db
      .update(SessionMessageTable)
      .set({ time_created: 1 })
      .where(and(eq(SessionMessageTable.session_id, room.sessionID), eq(SessionMessageTable.type, "user")))
      .run(),
}
for (const [name, change] of Object.entries(meanwhile))
  it.live(`${name} ends the request despite a report`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      yield* room.ask(
        "Review the documents and update the log.",
        room.launch,
        room.report.pipe(Effect.andThen(room.reported), Effect.andThen(room.inspect)),
        // The report is in now, and doesn't end the request.
        room.inspect,
        change(room).pipe(Effect.orDie, Effect.as(room.call("glob", { pattern: "*" }))),
        room.inspect,
      )
      yield* room.settled(1)
      expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual(["qa_inspect", "qa_inspect", refused])
    }),
  )

it.live("removing another file from the deal leaves the lead working", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.ask(
      "Review the documents and update the log.",
      room.launch,
      room.report.pipe(Effect.andThen(room.reported), Effect.andThen(room.inspect)),
      room.inspect,
      room.propose,
      room.select([]).pipe(Effect.orDie, Effect.andThen(room.write)),
    )
    yield* room.settled(1)
    expect((yield* room.calls).map((call) => call.error ?? call.name).at(-1)).toBe("qa_write")
    expect(room.approved).toEqual(["qa_write"])
    expect(yield* room.answer).toBe("Attached.")
  }),
)

it.live("a report from a reviewer started for an earlier request keeps the current one open", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.ask("Review the documents.", room.launch, room.say("Reviewing."))
    yield* room.settled(1)
    yield* room.ask(
      "Update the log.",
      // This step ends after the report is in, so the next one starts with it.
      room.report.pipe(Effect.andThen(room.reported), Effect.andThen(room.inspect)),
      room.inspect,
      room.propose,
      room.write,
    )
    yield* room.settled(2)
    expect((yield* room.types).filter((type) => type !== "assistant")).toEqual([
      "user",
      "idle",
      "user",
      "synthetic",
      "idle",
    ])
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual([
      "qa_inspect",
      "qa_inspect",
      "qa_propose",
      "qa_write",
    ])
    expect(room.approved).toEqual(["qa_write"])
    expect(yield* room.answer).toBe("Attached.")
  }),
)

it.live("a report for an earlier request that wakes the lead after a later reply keeps that request open", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.ask("Review the documents.", room.launch, room.say("Reviewing."))
    yield* room.settled(1)
    yield* room.ask("Update the log.", room.say("Waiting for the review."))
    yield* room.settled(2)
    yield* room.then(room.inspect, room.propose, room.write)
    yield* room.report
    yield* room.settled(3)
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual(["qa_inspect", "qa_propose", "qa_write"])
    expect(room.approved).toEqual(["qa_write"])
  }),
)

it.live("a cancelled reviewer from an earlier request ends the current one", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.ask("Review the documents.", room.launch, room.say("Reviewing."))
    yield* room.settled(1)
    const { data } = yield* room.sessions.list({ parentID: room.sessionID })
    yield* room.ask(
      "Update the log.",
      room.sessions
        .interrupt(data[0]!.id)
        .pipe(Effect.orDie, Effect.andThen(room.reported), Effect.andThen(room.inspect)),
      room.inspect,
    )
    yield* room.settled(2)
    expect(yield* room.types).toContain("synthetic")
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual(["qa_inspect", refused])
  }),
)

it.live("a wakeup without a report cannot continue a finished reply", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.ask("Review the documents and update the log.", room.launch, room.say("Reviewing."))
    yield* room.settled(1)
    yield* room.then(room.inspect)
    yield* room.sessions.resume(room.sessionID)
    yield* room.settled(2)
    expect((yield* room.calls).map((call) => call.error)).toEqual([refused])
  }),
)

for (const working of [true, false])
  it.live(`Stop ends the request while the lead ${working ? "works" : "waits for a report"}`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      const reached = yield* Deferred.make<void>()
      const hold = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
      yield* room.ask("Review the documents.", room.launch, working ? hold : room.say("Reviewing."))
      yield* working ? Deferred.await(reached) : room.settled(1)
      yield* room.sessions.interrupt(room.sessionID)
      yield* room.settled(1)
      yield* room.then(room.inspect)
      yield* room.sessions.resume(room.sessionID)
      yield* room.settled(2)
      expect(yield* room.types).toContain("synthetic")
      expect((yield* room.calls).map((call) => call.error)).toEqual([refused])
    }),
  )

const verdict = (verdict: string, reason: string) => JSON.stringify({ verdict, reason })
const goalOf = (room: Room) =>
  PluginHost.storage(room.kv, GoalPlugin.Plugin.id)
    .get(`session:${room.sessionID}`)
    .pipe(Effect.map(Schema.decodeUnknownSync(Goal.State)))

it.live("a goal saves to the log in its first and later rounds, and asks the banker each time", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.then(
      room.inspect,
      room.propose,
      room.write,
      room.say("Saved."),
      room.say(verdict("continue", "The question is still open.")),
      room.inspect,
      room.close,
      room.write,
      room.say("Saved."),
      room.say(verdict("done", "The log has every answer.")),
    )
    yield* room.sessions.command({ sessionID: room.sessionID, command: "goal", text: "Answer the open questions" })
    yield* room.settled(1)
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual([
      "qa_inspect",
      "qa_propose",
      "qa_write",
      "qa_inspect",
      "qa_propose",
      "qa_write",
    ])
    expect(room.approved).toEqual(["qa_write", "qa_write"])
    expect(yield* room.answer).toBe("Attached.")
    expect(yield* goalOf(room)).toMatchObject({ status: "complete", reason: "The log has every answer." })
    // The installed app has no shell, tests or credentials to ask for.
    const notices = JSON.stringify((yield* room.requests).map((request) => request.messages))
    expect(notices).toContain("Answer the open questions")
    expect(notices).not.toMatch(/command output|test results|shell|credentials/)
  }),
)

it.live("a save declined during a goal changes nothing and is not asked again", () =>
  Effect.gen(function* () {
    const room = yield* deal
    room.banker.reply = "reject"
    yield* room.then(room.inspect, room.propose, room.write)
    yield* room.sessions.command({ sessionID: room.sessionID, command: "goal", text: "Answer the open questions" })
    yield* room.settled(1)
    expect(room.approved).toEqual(["qa_write"])
    expect(yield* room.answer).toBeUndefined()
    expect(yield* goalOf(room)).toMatchObject({ status: "paused" })
  }),
)

it.live("a goal that was paused no longer keeps the request open", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.then(room.say("I need the schedule."), room.say(verdict("blocked", "The schedule is missing.")))
    yield* room.sessions.command({ sessionID: room.sessionID, command: "goal", text: "Answer the open questions" })
    yield* room.settled(1)
    expect(yield* goalOf(room)).toMatchObject({ status: "paused", reason: "The schedule is missing." })
    yield* room.then(room.inspect)
    yield* room.sessions.resume(room.sessionID)
    yield* room.settled(2)
    expect((yield* room.calls).map((call) => call.error)).toEqual([refused])
  }),
)

it.live("a reviewer cannot use the log tools", () =>
  Effect.gen(function* () {
    const room = yield* deal
    room.reviewers.push(room.inspect)
    yield* room.ask("Review the documents.", room.launch, room.say("Reviewing."))
    yield* room.report
    yield* room.settled(2)
    const { data } = yield* room.sessions.list({ parentID: room.sessionID })
    const messages = yield* room.sessions.messages({ sessionID: data[0]!.id })
    const parts = messages.flatMap((message) => (message.type === "assistant" ? message.content : []))
    expect(parts.filter((part) => part.type === "tool")).toMatchObject([
      { name: "qa_inspect", state: { status: "error" } },
    ])
  }),
)

it.live("after a report, a declined save changes nothing and a replaced proposal is refused", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const stale = "This comparison is no longer current. Inspect the workbooks again."
    room.banker.reply = "reject"
    const proposals: string[] = []
    const keep = room.calls.pipe(Effect.tap((all) => Effect.sync(() => proposals.push(all.at(-1)!.data.proposal))))
    yield* room.ask("Review the documents and update the log.", room.launch, room.say("Reviewing."))
    yield* room.settled(1)
    yield* room.then(
      room.inspect,
      room.propose,
      keep.pipe(Effect.andThen(room.inspect)),
      Effect.suspend(() => Effect.succeed(room.call("qa_write", { proposal: proposals[0] }))),
      room.inspect,
      room.propose,
      room.write,
    )
    yield* room.report
    yield* room.settled(2)
    const calls = yield* room.calls
    expect(calls[3]).toEqual({ name: "qa_write", error: stale })
    expect(calls.at(-1)).toMatchObject({ name: "qa_write", error: expect.any(String) })
    expect(room.approved).toEqual(["qa_write"])
    expect(yield* room.answer).toBeUndefined()
  }),
)

it.live("a lead at its step limit replies without tools and continues when asked", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.agents.transform((editor) => editor.update(Agent.defaultID, (agent) => void (agent.steps = 2)))
    yield* room.ask("Review the documents.", room.inspect, room.say("I reached the step limit."))
    yield* room.settled(1)
    yield* room.ask("Continue.", room.inspect, room.say("Done."))
    yield* room.settled(2)
    const lead = (yield* room.requests).filter((request) => request.model.id === "build")
    expect(lead.map((request) => request.toolChoice)).toEqual([
      undefined,
      { type: "none" },
      undefined,
      { type: "none" },
    ])
    // Current Claude models refuse a request that ends with an assistant message.
    expect(lead.map((request) => request.messages.at(-1)?.role)).toEqual(["user", "user", "user", "user"])
    expect(JSON.stringify(lead[1]!.messages.at(-1))).toContain("step limit")
    expect(JSON.stringify(lead[2]!.messages)).not.toContain("your last step")
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual(["qa_inspect", "qa_inspect"])
  }),
)
