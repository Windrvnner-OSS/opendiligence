// Drives the real session loop, subagent tool and Q&A tools with a scripted model, in its own process, started by
// qa-save.test.ts with a stand-in workbook engine.
import { expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { ChatCompletions } from "@opencode/ai/apis"
import { AI, AIError } from "@opencode/ai/effect"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/core/automation"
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
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { Goal } from "@opencode/schema/goal"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { and, eq } from "drizzle-orm"
import { Context, Deferred, Effect, Exit, Latch, Layer, Schedule, Schema, Scope, Stream } from "effect"
import { languageModel } from "../../../ai/test/lib/model"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)
const refused = "Only an active lead responding to a fresh banker request can change the log."

const nodes = LayerNode.group([
  Automation.node,
  Database.node,
  KV.node,
  Project.node,
  Session.node,
  SessionRestart.node,
  LocationServiceMap.node,
])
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

// Stands in for a share that doesn't answer until `answered` opens.
const silent = { folder: "", looks: 0, answered: Latch.makeUnsafe() }
const shares = Layer.effect(
  FSUtil.Service,
  Effect.map(FSUtil.Service, (files) =>
    FSUtil.Service.of({
      ...files,
      realPath: (target) =>
        Effect.suspend(() => {
          if (target !== silent.folder) return files.realPath(target)
          silent.looks++
          return silent.answered.await.pipe(Effect.andThen(files.realPath(target)))
        }),
    }),
  ),
).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))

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
  const database = yield* Layer.buildWithScope(
    Database.layer().pipe(Layer.provide(Layer.succeedContext(global))),
    scope,
  )
  // Everything of the app but the database and the model ends with `server`.
  const boot = (server: Scope.Scope) =>
    Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Layer.succeedContext(database)),
        Global.node.replace(Layer.succeedContext(global)),
        FSUtil.node.replace(shares),
        offlineModels,
        LayerNodePlatform.aiClient.replace(Layer.succeedContext(ai as Context.Context<AI.Service>)),
        SessionRunnerModel.node.replace(models),
      ]),
      server,
    )
  const first = yield* Scope.fork(scope)
  const app = yield* boot(first)
  const sessions = Context.get(app, Session.Service)
  const projects = Context.get(app, Project.Service)
  const { db } = Context.get(app, Database.Service)
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const local = yield* Layer.buildWithScope(Context.get(app, LocationServiceMap.Service).get(location), first)
  yield* Context.get(local, Plugin.Service).awaitActivation
  const project = yield* projects.resolve(location.directory)
  const select = (files: string[], web?: boolean) =>
    projects.update({
      projectID: project.id,
      selection: {
        files,
        folders: ["Deal"],
        experimental: { qa: [{ file: "Deal/Log.xlsx", sheet: "Requests", create: false }], web },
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
  const banker = { reply: "once" as "once" | "reject" | "wait" }
  yield* permission
    .forSession(sessionID)
    .pipe(
      Effect.flatMap(
        Effect.forEach((request) =>
          banker.reply === "wait"
            ? Effect.void
            : permission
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
    automations: Context.get(app, Automation.Service),
    // The approval card that waits for the banker.
    card: until(permission.forSession(sessionID), (requests) => requests.length > 0).pipe(
      Effect.map((requests) => requests[0]!),
    ),
    // Starts the app again on the same database, after closing it or, as a crash does, leaving everything as it was.
    restart: Effect.fnUntraced(function* (crashed: boolean) {
      if (!crashed) yield* Scope.close(first, Exit.void)
      const next = yield* boot(scope)
      const restart = Context.get(next, SessionRestart.Service)
      yield* restart.finishReviewStops
      yield* restart.resumeSuspendedSessions
      const reopened = Context.get(next, Session.Service)
      yield* reopened.wait(sessionID)
      return reopened
    }),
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

const hourly = { type: "every", every: "1 hour" } as const
const schedule = (room: Room) =>
  room.automations.create({
    sessionID: room.sessionID,
    name: "Update the log",
    trigger: hourly,
    action: { type: "prompt", prompt: "Update the log." },
  })

it.live("a scheduled run drafts log changes and its save waits for the banker", () =>
  Effect.gen(function* () {
    const room = yield* deal
    room.banker.reply = "wait"
    const automation = yield* schedule(room)
    yield* room.then(room.inspect, room.propose, room.write)
    yield* room.automations.runNow(automation.id)
    const card = yield* room.card
    expect(card.action).toBe("qa_write")
    // As in any chat, Auto Accept may answer this card.
    expect(card.metadata?.required).toBeUndefined()
    expect(yield* room.answer).toBeUndefined()
    room.banker.reply = "once"
    yield* room.settled(1)
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual(["qa_inspect", "qa_propose", "qa_write"])
    expect(yield* room.answer).toBe("Attached.")
  }),
)

it.live("a scheduled run that arrives while the lead works is a new request", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const automation = yield* schedule(room)
    yield* room.ask(
      "Update the log.",
      room.inspect,
      room.propose,
      room.automations.runNow(automation.id).pipe(Effect.orDie, Effect.andThen(room.inspect)),
      room.inspect,
      room.propose,
      room.write,
    )
    yield* room.settled(1)
    expect((yield* room.calls).map((call) => call.error ?? call.name)).toEqual([
      "qa_inspect",
      "qa_propose",
      "qa_inspect",
      "qa_inspect",
      "qa_propose",
      "qa_write",
    ])
    expect(yield* room.answer).toBe("Attached.")
  }),
)

it.live("/automation names the tools that the chat has", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.sessions.command({ sessionID: room.sessionID, command: "automation", text: "Every day" })
    yield* room.settled(1)
    const request = (yield* room.requests).find((request) => request.model.id === "build")!
    expect(request.tools.map((tool) => tool.name)).toContain("automation_create")
    expect(JSON.stringify(request.messages)).toContain("`automation_create`")
    expect(JSON.stringify(request.messages)).not.toContain("tools.automation")
  }),
)

it.live("a scheduled run follows the project's web access", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const automation = yield* schedule(room)
    const offered: boolean[] = []
    for (const [index, web] of [undefined, true, false].entries()) {
      yield* room.select(["Notes.txt"], web)
      yield* room.automations.runNow(automation.id)
      yield* room.settled(index + 1)
      const request = (yield* room.requests).findLast((request) => request.model.id === "build")
      const tools = request?.tools.map((tool) => tool.name) ?? []
      expect(tools).toContain("automation_create")
      offered.push(tools.includes("webfetch"))
    }
    expect(offered).toEqual([false, true, false])
  }),
)

it.live("automations refuse scripts and say why", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const automation = yield* schedule(room)
    for (const action of [
      { type: "shell", command: "ls" },
      { type: "code", code: "return" },
    ] as const) {
      const input = { sessionID: room.sessionID, name: "script", trigger: hourly, action }
      for (const attempt of [room.automations.create(input), room.automations.update({ id: automation.id, action })])
        expect((yield* attempt.pipe(Effect.flip)).message).toBe(
          "OpenDiligence has no command line, so an automation can't run a script. Use a prompt instead.",
        )
    }
  }),
)

const lost = "The app closed before this Q&A draft was saved, so the draft is lost. Ask for it again."
for (const crashed of [false, true])
  it.live(`a ${crashed ? "crash" : "restart"} that loses a draft waiting for approval says so in the chat`, () =>
    Effect.gen(function* () {
      const room = yield* deal
      room.banker.reply = "wait"
      yield* room.ask("Update the log.", room.inspect, room.propose, room.write)
      yield* room.card
      const messages = yield* (yield* room.restart(crashed)).messages({ sessionID: room.sessionID, order: "asc" })
      expect(messages.findLast((message) => message.type === "assistant")).toMatchObject({
        // The window doesn't draw the error of a tool or of the whole run, so the chat says it in words.
        content: [
          { type: "tool", name: "qa_write", state: { status: "error" } },
          { type: "text", text: lost },
        ],
      })
      // No model continues without the draft.
      expect(messages.at(-1)).toMatchObject({ type: "idle", outcome: "failed", error: { message: lost } })
      expect(yield* room.answer).toBeUndefined()
    }),
  )

it.live("a crash after a declined draft doesn't call it lost", () =>
  Effect.gen(function* () {
    const room = yield* deal
    room.banker.reply = "reject"
    yield* room.ask("Update the log.", room.inspect, room.propose, room.write)
    yield* room.settled(1)
    const reached = yield* Deferred.make<void>()
    yield* room.ask("Go on.", Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)))
    yield* Deferred.await(reached)
    const messages = yield* (yield* room.restart(true)).messages({ sessionID: room.sessionID, order: "asc" })
    expect(messages).toContainEqual(expect.objectContaining({ metadata: { notice: "restart" } }))
    expect(JSON.stringify(messages)).not.toContain(lost)
  }),
)

it.live("a save asked for after a restart says the draft is gone", () =>
  Effect.gen(function* () {
    const room = yield* deal
    yield* room.ask("Update the log.", room.inspect, room.propose, room.say("Shall I save it?"))
    yield* room.settled(1)
    const sessions = yield* room.restart(false)
    yield* room.then(room.write)
    yield* sessions.prompt({ sessionID: room.sessionID, text: "Save it." })
    yield* sessions.wait(room.sessionID)
    expect((yield* room.calls).at(-1)).toEqual({
      name: "qa_write",
      error:
        "The app no longer holds this draft, for example because it restarted. Tell the banker, then inspect the workbooks again.",
    })
  }),
)

it.live("a scheduled run whose reply fails shows as failed until the next run", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const automation = yield* schedule(room)
    yield* room.then(Effect.die(new Error("The provider failed.")))
    yield* room.automations.runNow(automation.id)
    yield* room.settled(1)
    const failed = {
      status: "active",
      lastOutcome: "failed",
      lastOutput: expect.stringContaining("The provider failed."),
    }
    expect(yield* room.automations.get(automation.id)).toMatchObject(failed)
    expect(yield* room.automations.list()).toMatchObject([failed])
    yield* room.automations.runNow(automation.id)
    yield* room.settled(2)
    expect(yield* room.automations.get(automation.id)).toMatchObject({ status: "active", lastOutcome: "fired" })
  }),
)

it.live("a run whose folder or chat went away says so, and works again once the folder is back", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const automation = yield* schedule(room)
    const folder = path.dirname(path.dirname(room.workbook))
    yield* Effect.promise(() => fs.promises.rename(folder, folder + "-away"))
    // The folder's services are still loaded.
    yield* room.automations.runNow(automation.id)
    expect(yield* room.automations.list()).toMatchObject([
      {
        status: "active",
        problem: "folder-unavailable",
        runCount: 0,
        lastOutcome: "failed",
        lastOutput: `This folder can't be found: ${folder}`,
      },
    ])
    // A share that dropped can fail with other errors too, here a link that leads to itself.
    yield* Effect.promise(() => fs.promises.symlink(folder, folder))
    yield* room.automations.runNow(automation.id)
    expect(yield* room.automations.list()).toMatchObject([
      { status: "active", problem: "folder-unavailable", lastOutput: `This folder can't be opened: ${folder}` },
    ])
    yield* Effect.promise(() => fs.promises.unlink(folder))
    // Or never answer. Looking again must not add to the looks that already wait.
    silent.folder = folder
    yield* room.automations.runNow(automation.id)
    expect(yield* room.automations.list().pipe(Effect.timeout("10 seconds"))).toMatchObject([
      { status: "active", problem: "folder-unavailable", lastOutput: `This folder can't be opened: ${folder}` },
    ])
    expect(silent.looks).toBe(1)
    yield* Effect.promise(() => fs.promises.rename(folder + "-away", folder))
    yield* silent.answered.open
    expect(yield* room.automations.list()).toMatchObject([
      { lastOutcome: "skipped", lastOutput: "The folder is available again. The next run goes ahead as planned." },
    ])
    yield* room.automations.runNow(automation.id)
    yield* room.settled(1)
    expect(yield* room.automations.get(automation.id)).toMatchObject({ runCount: 1, lastOutcome: "fired" })
    expect((yield* room.automations.get(automation.id)).problem).toBeUndefined()
    yield* room.sessions.remove(room.sessionID)
    expect(yield* room.automations.get(automation.id)).toMatchObject({ status: "active", problem: "chat-deleted" })
  }),
)

it.live("a run says when it ran and that it still waits for the provider", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const automation = yield* schedule(room)
    yield* room.then(
      Effect.succeed(
        Stream.fail(
          new AIError({
            reason: new AIError.Network({
              message: "Unable to connect",
              transport: "http",
              operation: "request",
              code: "ECONNREFUSED",
            }),
          }),
        ),
      ),
    )
    yield* room.automations.runNow(automation.id)
    const automations = room.automations.list().pipe(Effect.map((all) => all.map((item) => item.problem)))
    yield* automations.pipe(
      Effect.repeat({ until: ([problem]) => problem === "provider-retrying", schedule: Schedule.spaced("5 millis") }),
      Effect.timeout("10 seconds"),
    )
    expect(yield* room.automations.get(automation.id)).toMatchObject({
      replying: { sessionID: room.sessionID, run: 1 },
    })
    // The next run waits behind it, for the same reason.
    yield* room.automations.runNow(automation.id)
    expect(yield* automations).toEqual(["provider-retrying"])
    expect(yield* room.automations.get(automation.id)).toMatchObject({
      replying: { sessionID: room.sessionID, run: 1 },
    })
    // Another automation that waits in the same chat isn't being answered.
    const other = yield* schedule(room)
    yield* room.automations.runNow(other.id)
    const queued = yield* room.automations.get(other.id)
    expect(queued.replying).toBeUndefined()
    expect(queued.problem).toBeUndefined()
    yield* room.automations.remove(other.id)
    yield* room.settled(1)
    expect(yield* automations).toEqual([undefined])
    expect((yield* room.automations.get(automation.id)).replying).toBeUndefined()
    const [run] = yield* room.sessions.messages({ sessionID: room.sessionID, order: "asc" })
    expect(run).toMatchObject({
      type: "synthetic",
      description: expect.stringMatching(/^Automation "Update the log" · [A-Z][a-z]+ \d+, \d+:\d\d\s[AP]M$/),
    })
  }),
)

it.live("a scheduled run that finds its last message still waiting is skipped and says why", () =>
  Effect.gen(function* () {
    const room = yield* deal
    const automation = yield* schedule(room)
    const reached = yield* Deferred.make<void>()
    yield* room.ask("Go on.", Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)))
    yield* Deferred.await(reached)
    yield* room.automations.runNow(automation.id)
    expect(yield* room.automations.runNow(automation.id)).toMatchObject({
      lastOutcome: "skipped",
      lastOutput:
        "The chat hasn't got to the last run's message yet. If it is waiting for your approval, answer it there.",
    })
  }),
)
