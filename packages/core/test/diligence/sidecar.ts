// Exercise the Core configuration selected at Rune sidecar startup in its own process.
import { SessionRunner } from "@opencode/core/session/runner/index"
import type { LocationServices } from "@opencode/core/location-services"
import type { FileSystem } from "@opencode/core/filesystem"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { afterAll, expect } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import fs from "node:fs/promises"
import { Database } from "@opencode/core/database/database"
import { FSUtil } from "@opencode/util/fs-util"
import { KV } from "@opencode/core/kv"
import { Global } from "@opencode/util/global"
import { Diligence } from "@opencode/core/diligence/scope"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { WorkbookTools } from "@opencode/core/tool/plugin/qa"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { tmpdir, tmpdirScoped } from "../fixture/tmpdir"
import { AbsolutePath } from "@opencode/core/schema"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Permission } from "@opencode/core/permission"
import { Config } from "@opencode/core/config"
import { Document, Info } from "@opencode/schema/config"
import { Effect, Exit, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Plugin } from "@opencode/core/plugin"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionExecution } from "@opencode/core/session/execution"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Agent } from "@opencode/core/agent"
import { Skill } from "@opencode/core/skill"
import { Bus } from "@opencode/core/bus"
import { offlineModels } from "../fixture/models"
import { promptLocationNode } from "../fixture/prompt-location"
import { testEffect } from "../lib/effect"
import { readInitial } from "../lib/instructions"
import { toolIdentity } from "../lib/tool"

const room = await tmpdir()
afterAll(() => room[Symbol.asyncDispose]())

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Agent.node,
      Bus.node,
      Skill.node,
      Database.node,
      KV.node,
      FSUtil.node,
      Global.node,
      Permission.node,
      PermissionSaved.node,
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
      Config.node.replace(
        Config.testLayer([
          new Document({
            type: "document",
            info: new Info({
              permissions: [{ action: "read", resource: "*/denied.txt", effect: "deny" }],
            }),
          }),
        ]),
      ),
      offlineModels,
    ],
  ),
)

it.live("desktop Core limits real tool snapshots, attachments and restored sessions", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const agents = yield* Agent.Service
    const catalog = yield* agents.list()
    expect((yield* agents.select()).id).toBe(Agent.defaultID)
    expect(
      catalog.filter((a) => !a.hidden && a.mode !== "subagent").map((a) => [String(a.id), String(a.name)]),
    ).toEqual([
      ["build", "Analyze"],
      ["plan", "Plan"],
    ])
    expect(catalog.filter((a) => a.mode === "subagent").map((a) => [String(a.id), String(a.name)])).toEqual([
      ["general", "General"],
      ["explore", "Research"],
    ])
    const root = location.directory
    const write = (file: string, text: string) => Effect.promise(() => Bun.write(path.join(root, file), text))
    yield* write("VDR/claim.txt", "Atlas unique phrase")
    yield* write("Private.txt", "Excluded")
    yield* write("Log.txt", "Original file")
    yield* write("AGENTS.md", "Room instruction")
    yield* write("VDR/denied.txt", "Denied")
    yield* Effect.promise(() => fs.symlink(root, path.join(root, "VDR/outside"), "junction"))
    yield* write(".opencode/skills/room/SKILL.md", "---\nname: room\ndescription: room\n---\nRoom instruction")
    const skills = yield* Skill.Service
    expect((yield* skills.list()).map((skill) => String(skill.id))).toEqual(["diligence"])
    const project = yield* projects.resolve(root)
    const lead = yield* sessions.create({ location })
    const names = (id: Session.ID) => context.select(id).pipe(Effect.map((x) => x.tools.definitions.map((t) => t.name)))
    expect(yield* names(lead.id)).toEqual(["question"])
    yield* sessions.prompt({
      sessionID: lead.id,
      text: "Reply",
      metadata: { comments: [{ type: "quote", text: "Earlier reply" }] },
      resume: false,
    })
    const prompt = (id: Session.ID, file: string) =>
      sessions
        .prompt({
          sessionID: id,
          text: "Review",
          files: [{ uri: pathToFileURL(path.resolve(root, file)).href }],
          resume: false,
        })
        .pipe(Effect.result)
    expect((yield* prompt(lead.id, "Private.txt"))._tag).toBe("Failure")
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    expect(yield* names(lead.id)).toContain("read")
    // Rune file_source stores the viewer path in source.subject, not the display label.
    const quote = (sessionID: Session.ID, subject: string, icon = "file") =>
      sessions
        .prompt({
          sessionID,
          text: `From ${subject}:\n> Atlas unique phrase\n\nReview`,
          metadata: {
            comments: [
              {
                type: "quote",
                text: "Atlas unique phrase",
                comment: "Review",
                source: { label: path.basename(subject), icon, subject },
              },
            ],
          },
          resume: false,
        })
        .pipe(Effect.result)
    expect((yield* quote(lead.id, "VDR/claim.txt"))._tag).toBe("Success")
    expect((yield* quote(lead.id, path.join(root, "VDR/claim.txt")))._tag).toBe("Success")
    for (const subject of ["Private.txt", "VDR/outside/Private.txt", "VDR", "../claim.txt"]) {
      expect((yield* quote(lead.id, subject))._tag).toBe("Failure")
    }
    expect((yield* quote(lead.id, "VDR/claim.txt", "browser"))._tag).toBe("Failure")
    const child = yield* sessions.create({ parentID: lead.id, agent: Agent.ID.make("general") })
    const research = yield* sessions.create({ parentID: lead.id, agent: Agent.ID.make("explore") })
    for (const reviewer of [child, research]) {
      const snapshot = yield* context.select(reviewer.id)
      expect(snapshot.tools.definitions.map((t) => t.name)).toEqual(["glob", "grep", "read"])
      const invoke = (name: string, input: unknown) =>
        snapshot.tools.execute({
          ...toolIdentity,
          sessionID: reviewer.id,
          agent: snapshot.agent.id,
          call: { type: "tool-call", name, id: name, input },
        })
      expect(JSON.stringify((yield* invoke("read", { path: "VDR/claim.txt" })).content)).toContain(
        "Atlas unique phrase",
      )
      for (const path of ["Private.txt", "VDR/denied.txt", "VDR/outside/Private.txt"])
        expect((yield* invoke("read", { path }).pipe(Effect.result))._tag).toBe("Failure")
      for (const tool of ["subagent", "webfetch", "write"])
        expect((yield* invoke(tool, {}).pipe(Effect.result))._tag).toBe("Failure")
    }
    expect((yield* prompt(lead.id, "Private.txt"))._tag).toBe("Failure")
    expect((yield* prompt(lead.id, "VDR/claim.txt"))._tag).toBe("Success")
    expect(
      (yield* sessions
        .prompt({
          sessionID: lead.id,
          text: "Review",
          metadata: { attachments: [{ path: "Private.txt" }] },
          resume: false,
        })
        .pipe(Effect.result))._tag,
    ).toBe("Failure")
    for (const choice of ["build", "plan"]) {
      yield* sessions.switchAgent({ sessionID: lead.id, agent: Agent.ID.make(choice) })
      expect(yield* names(lead.id)).toEqual(["glob", "grep", "question", "read", "subagent"])
    }
    const selected = yield* context.select(lead.id)
    const call = (name: string, input: unknown) =>
      selected.tools.execute({
        ...toolIdentity,
        sessionID: lead.id,
        call: { type: "tool-call", name, id: name, input },
      })
    expect((yield* readInitial(selected.instructions)).text).not.toContain("Room instruction")
    expect((yield* readInitial(selected.instructions)).text).toContain("Plan mode")
    expect((yield* readInitial(selected.instructions)).text).not.toContain(".opencode")
    expect(JSON.stringify((yield* call("read", { path: "VDR" })).content)).not.toContain("outside")
    expect((yield* call("read", { path: "VDR/denied.txt" }).pipe(Effect.result))._tag).toBe("Failure")
    expect(JSON.stringify((yield* call("grep", { pattern: "Atlas", include: "VDR/**/*.txt" })).content)).toContain(
      "Atlas unique phrase",
    )
    const listing = yield* call("read", { path: "." })
    expect(JSON.stringify(listing.content)).toContain("VDR")
    expect(JSON.stringify(listing.content)).not.toContain("Private")
    expect(JSON.stringify((yield* call("grep", { pattern: "Atlas" })).content)).toContain("Atlas unique phrase")
    expect((yield* call("read", { path: "Private.txt" }).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* call("write", { path: "Private.txt", content: "changed" }).pipe(Effect.result))._tag).toBe("Failure")
    const db = (yield* Database.Service).db
    // Even a tool snapshot taken before an addition must use the latest grants.
    const checkSource = Effect.fnUntraced(function* (file: string, marker: string) {
      expect(JSON.stringify((yield* call("read", { path: file })).content)).toContain(marker)
      expect(JSON.stringify((yield* call("grep", { pattern: marker })).content)).toContain(marker)
      expect(JSON.stringify((yield* call("glob", { pattern: "**/*.txt" })).content)).toContain(path.basename(file))
      expect((yield* prompt(lead.id, file))._tag).toBe("Success")
      expect((yield* prompt(lead.id, "Private.txt"))._tag).toBe("Failure")
    })
    yield* write("VDR/new.txt", "New arrival")
    yield* checkSource("VDR/new.txt", "New arrival")
    expect((yield* prompt(lead.id, "Log.txt"))._tag).toBe("Failure")
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: ["Log.txt"] } })
    yield* checkSource("Log.txt", "Original file")
    yield* write("Fees/Fee.txt", "Fee marker")
    expect((yield* prompt(lead.id, "Fees/Fee.txt"))._tag).toBe("Failure")
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR", "Fees"], files: ["Log.txt"] } })
    yield* checkSource("Fees/Fee.txt", "Fee marker")
    expect((yield* Diligence.check(db, child.id)).folders).toContain("Fees")
    const scratch = yield* Project.scratch(yield* FSUtil.Service, yield* Global.Service)
    const general = yield* sessions.create({ location: scratch })
    expect(general.projectID.startsWith("scratch-")).toBe(true)
    expect([...Diligence.tools(yield* Diligence.check(db, general.id), false)]).toEqual(["question"])
    expect((yield* quote(general.id, path.join(root, "VDR/claim.txt")))._tag).toBe("Failure")
    expect((yield* prompt(general.id, "VDR/claim.txt"))._tag).toBe("Failure")
    yield* sessions.prompt({ sessionID: general.id, text: "Hello", resume: false })
    const beacon = yield* tmpdirScoped()
    const directory = AbsolutePath.make(beacon.path)
    const other = yield* projects.resolve(directory)
    yield* projects.update({ projectID: other.id, selection: { folders: [], files: ["claim.txt"] } })
    yield* Effect.promise(() => Bun.write(path.join(directory, "claim.txt"), "Beacon unique phrase"))
    const switched = yield* sessions.create({ location: { directory } })
    expect((yield* quote(switched.id, "claim.txt"))._tag).toBe("Success")
    expect((yield* quote(switched.id, path.join(root, "VDR/claim.txt")))._tag).toBe("Failure")
    expect((yield* prompt(switched.id, "VDR/claim.txt"))._tag).toBe("Failure")
    expect((yield* prompt(switched.id, path.join(directory, "claim.txt")))._tag).toBe("Success")
    expect(Exit.isFailure(yield* context.select(switched.id).pipe(Effect.exit))).toBe(true)
    const restored = yield* sessions.create({ id: lead.id, location })
    expect((yield* Diligence.check(db, restored.id)).root).toBe(root)
    const permissions = yield* Permission.Service
    const rules = [{ action: "read", resource: "*", effect: "ask" }] as const
    yield* sessions.setPermissions({ sessionID: lead.id, permissions: rules })
    const pending = Effect.fnUntraced(function* (path: string) {
      const fiber = yield* call("read", { path }).pipe(Effect.forkScoped)
      while (true) {
        const [request] = yield* permissions.list()
        if (request) return { fiber, requestID: request.id }
        yield* Effect.sleep(10)
      }
    })
    // Rune Auto Accept uses the same one-time reply as a manual approval.
    const approved = yield* pending("VDR/claim.txt")
    yield* permissions.reply({ requestID: approved.requestID, reply: "once" })
    expect(JSON.stringify((yield* Fiber.join(approved.fiber)).content)).toContain("Atlas unique phrase")
    const replaced = yield* pending("Log.txt")
    yield* Effect.promise(() => fs.unlink(path.join(root, "Log.txt")))
    yield* write("Log.txt/Excluded.txt", "Outside the file grant")
    yield* permissions.reply({ requestID: replaced.requestID, reply: "once" })
    expect(Exit.isFailure(yield* Fiber.await(replaced.fiber))).toBe(true)
    const revoked = yield* pending("VDR/claim.txt")
    const claim = { action: "read", resources: ["VDR/claim.txt"] }
    const persistent = yield* permissions.ask({ sessionID: lead.id, ...claim, save: ["*"] })
    expect(persistent.effect).toBe("ask")
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: [] } })
    yield* permissions.reply({ requestID: revoked.requestID, reply: "once" })
    expect(Exit.isFailure(yield* Fiber.await(revoked.fiber))).toBe(true)
    expect((yield* quote(lead.id, "VDR/claim.txt"))._tag).toBe("Failure")
    expect((yield* prompt(lead.id, "VDR/claim.txt"))._tag).toBe("Failure")
    expect(Exit.isFailure(yield* call("read", { path: "VDR/claim.txt" }).pipe(Effect.exit))).toBe(true)
    expect(Exit.isFailure(yield* context.select(child.id).pipe(Effect.exit))).toBe(true)
    const late = Session.ID.create()
    expect(Exit.isFailure(yield* sessions.create({ id: late, parentID: lead.id }).pipe(Effect.exit))).toBe(true)
    expect((yield* sessions.get(late).pipe(Effect.result))._tag).toBe("Failure")
    const missing = yield* sessions.create({ location })
    yield* (yield* KV.Service).remove("selection.session." + missing.id)
    for (const session of [missing, lead]) {
      const failure = yield* sessions
        .prompt({ sessionID: session.id, text: "Follow up", resume: false })
        .pipe(Effect.flip)
      expect(failure).toMatchObject({
        _tag: "Session.AttachmentError",
        message: expect.stringContaining("Start a new chat"),
      })
    }
    const current = yield* sessions.create({ location, permissions: rules })
    expect(yield* names(current.id)).toEqual(["question"])
    expect((yield* readInitial((yield* context.select(current.id)).instructions)).text).not.toContain(
      "Atlas unique phrase",
    )
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    expect(yield* names(current.id)).toContain("read")
    expect(Exit.isFailure(yield* context.select(lead.id).pipe(Effect.exit))).toBe(true)
    // "Always" settles matching requests only in chats that still have access.
    const matching = yield* permissions.ask({ sessionID: current.id, ...claim })
    const grant = yield* permissions.ask({ sessionID: current.id, ...claim, save: claim.resources })
    expect(matching.effect).toBe("ask")
    yield* permissions.reply({ requestID: grant.id, reply: "always" })
    expect(yield* permissions.get(matching.id)).toBeUndefined()
    expect(yield* permissions.get(persistent.id)).toBeDefined()
    yield* permissions.reply({ requestID: persistent.id, reply: "always" })
    const saved = yield* PermissionSaved.Service
    expect((yield* saved.list({ projectID: project.id })).map((rule) => rule.resource)).toEqual(claim.resources)
    expect(yield* Effect.promise(() => Bun.file(path.join(root, "Private.txt")).text())).toBe("Excluded")
  }),
)

it.live("discovery omits superseded answers before paging and reads only the requested historical file", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    const bus = yield* Bus.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const write = (file: string, text: string) =>
      Effect.promise(() => Bun.write(path.join(location.directory, file), text))
    const past = "Evidence/Terms/00 - Archives/notice.txt"
    yield* write(past, "Lease expires 2020")
    yield* write(past + ".old", "Lease expires 2019")
    yield* write("Evidence/Terms/99_ARCHIVE/terms.txt", "Lease expires 2018")
    yield* write("Archive/terms.txt", "Lease expires 2017")
    yield* write("Outside/Archive/notice.txt", "Lease expires 2016")
    yield* write("Evidence/Terms/Archive Policy/notice.txt", "Lease expires 2029")
    yield* projects.update({ projectID: project.id, selection: { folders: ["Archive", "Evidence"], files: [] } })
    const lead = yield* sessions.create({ location })
    const selected = yield* context.select(lead.id)
    const call = (name: string, input: unknown) =>
      selected.tools.execute({
        ...toolIdentity,
        sessionID: lead.id,
        call: { type: "tool-call", name, id: name, input },
      })
    const read = (path: string) => call("read", { path })
    const request = Effect.fnUntraced(function* (text: string, metadata?: Record<string, unknown>) {
      const id = SessionMessage.ID.create()
      yield* sessions.prompt({ id, sessionID: lead.id, text, metadata, resume: false })
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID: lead.id, inboxID: id })
    })
    yield* request("Review the current lease.")
    expect((yield* read(".")).output).toMatchObject({ entries: ["Evidence" + path.sep] })
    expect((yield* read("Evidence/Terms")).output).toMatchObject({ entries: ["Archive Policy" + path.sep] })
    const glob = yield* call("glob", { pattern: "**/*.txt", limit: 1 })
    expect(glob.output).toEqual([{ type: "file", path: path.normalize("Evidence/Terms/Archive Policy/notice.txt") }])
    expect(glob.metadata).toMatchObject({ truncated: false })
    const results = yield* call("grep", { pattern: "Lease" })
    expect(results.output).toMatchObject([{ text: expect.stringContaining("2029") }])
    expect((yield* call("grep", { pattern: "Lease", path: past })).output).toEqual([])
    expect((yield* read(past).pipe(Effect.result))._tag).toBe("Failure")
    yield* request("Read " + past + ".old and Outside/Archive/notice.txt.")
    expect((yield* read(past).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* read("Outside/Archive/notice.txt").pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* read("Evidence/Terms/00 - Archives").pipe(Effect.result))._tag).toBe("Failure")
    expect(JSON.stringify((yield* read(past + ".old")).content)).toContain("Lease expires 2019")
    yield* request("Review the current lease again.")
    expect((yield* read(past + ".old").pipe(Effect.result))._tag).toBe("Failure")
    yield* request("Read the attached old notice.", { attachments: [{ path: past }] })
    expect(JSON.stringify((yield* read(past)).content)).toContain("Lease expires 2020")
  }),
)

it.live(
  "question review pairs existing replies with current, newly uploaded, conflicting and unreadable evidence",
  () =>
    Effect.gen(function* () {
      const projects = yield* Project.Service
      const sessions = yield* Session.Service
      const context = yield* SessionContext.Service
      const location = yield* Location.Service
      yield* Plugin.awaitActivation
      const project = yield* projects.resolve(location.directory)
      const write = (file: string, text: string) =>
        Effect.promise(() => Bun.write(path.join(location.directory, file), text))
      yield* write("Orders/contract.txt", "Alpha volume 30 tonnes")
      yield* write("Orders/0. Archive/prior.txt", "Alpha volume 17 tonnes")
      yield* write("Orders/1.2 Archive/prior.txt", "Alpha volume 19 tonnes")
      yield* write("Orders/denied.txt", "Alpha volume 99 tonnes")
      yield* write("Unselected/fees.txt", "Alpha volume 92 tonnes")
      yield* projects.update({ projectID: project.id, selection: { folders: ["Orders"], files: [] } })
      const lead = yield* sessions.create({ location })
      const selected = yield* context.select(lead.id)
      const call = (name: string, input: unknown) =>
        selected.tools.execute({
          ...toolIdentity,
          sessionID: lead.id,
          call: { type: "tool-call", name, id: name, input },
        })
      const log = Workbook.log([
        {
          name: "Requests",
          editable: true,
          internal: false,
          cells: {
            A1: "Question",
            B1: "Answer",
            C1: "Status",
            A2: "Alpha volume?",
            B2: "30 tonnes",
            C2: "Answered",
            A3: "Alpha volume and price?",
            B3: "30 tonnes, price schedule to follow.",
            C3: "Open",
          },
        },
      ])
      const review = () => WorkbookTools.review({ call }, log, "Log.xlsx", 1, "alpha")
      const initial = yield* review()
      expect(initial.working).toMatchObject({
        file: "Log.xlsx",
        sheet: "Requests",
        columns: { answer: "B" },
        rows: [
          [2, "", "Alpha volume?", "", "30 tonnes", "", "Answered"],
          [3, "", "Alpha volume and price?", "", "30 tonnes, price schedule to follow.", "", "Open"],
        ],
      })
      expect(initial.evidence).toContain("Orders/contract.txt")
      expect(initial.evidence).toContain("Line 1: Alpha volume 30 tonnes")
      expect(initial.evidence).not.toMatch(/prior|denied|fees|price schedule/)
      yield* write("Orders/schedule.txt", "Alpha price schedule\nAlpha price USD 40 per tonne")
      expect((yield* review()).evidence).toContain("Line 2: Alpha price USD 40 per tonne")
      yield* write("Orders/return.txt", "Alpha volume 22 tonnes")
      const conflicting = yield* review()
      expect(conflicting.evidence).toContain("Alpha volume 22 tonnes")
      expect(conflicting.evidence).toContain("Alpha volume 30 tonnes")
      expect(conflicting.appendBlocked).toBeUndefined()
      if (!process.env.OPENCODE_FLAGS?.includes("-document_readers")) {
        yield* write("Orders/pricing.xlsm", "Alpha price USD 42 per tonne")
        const incomplete = yield* review()
        expect(incomplete.evidence).toContain("Unreviewed Orders/pricing.xlsm")
        expect(incomplete.evidence).not.toContain("USD 42")
        expect(incomplete.appendBlocked).toBeUndefined()
      }
    }),
)

if (process.env.OPENCODE_FLAGS?.split(",").includes("workbook_editing")) {
  it.live("capped question evidence cannot authorize a workbook append", () =>
    Effect.gen(function* () {
      const projects = yield* Project.Service
      const sessions = yield* Session.Service
      const context = yield* SessionContext.Service
      const location = yield* Location.Service
      const kv = yield* KV.Service
      const bus = yield* Bus.Service
      yield* Plugin.awaitActivation
      const project = yield* projects.resolve(location.directory)
      // Seed an accepted Save As binding so inspection can read a blank log without the installed editor.
      const key = JSON.stringify(["selection", project.id, project.canonical])
      const qa = { file: "Orders/Working.xlsx", sheet: "Requests", create: true, revision: "bound" }
      yield* kv.set(key, { folders: ["Orders"], files: [], qa, revision: "selected" })
      yield* Effect.promise(() =>
        Bun.write(path.join(location.directory, "Orders/notes.txt"), "The secret word is under review.\n".repeat(13)),
      )
      yield* Effect.promise(() =>
        fs.copyFile(
          path.join(import.meta.dir, "../fixtures/pdf/plain.pdf"),
          path.join(location.directory, "Orders/answer.pdf"),
        ),
      )
      const { id: sessionID } = yield* sessions.create({ location })
      const selected = yield* context.select(sessionID)
      const inboxID = SessionMessage.ID.create()
      yield* sessions.prompt({ id: inboxID, sessionID, text: "Check evidence before drafting.", resume: false })
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID })
      yield* bus.publish(SessionEvent.Execution.Started, { sessionID })
      yield* bus.publish(SessionEvent.Step.Started, {
        sessionID,
        assistantMessageID: toolIdentity.messageID,
        agent: Agent.defaultID,
        model: { id: Model.ID.make("fixture"), providerID: Provider.ID.make("fixture") },
        started: 0,
      })
      const call = (name: string, input: unknown) =>
        selected.tools.execute({ ...toolIdentity, sessionID, call: { type: "tool-call", name, id: name, input } })
      const inspect = Effect.fnUntraced(function* (evidenceInclude?: string) {
        const { content } = yield* call("qa_inspect", { evidence: "secret word", evidenceInclude })
        const text = content?.[0]
        if (text?.type !== "text") throw new Error("Expected an inspection")
        return JSON.parse(text.text)
      })
      const review = yield* inspect()
      expect(review.evidence).toContain("Results are truncated")
      expect(review.evidence).not.toContain("PINEAPPLE")
      expect(review.appendBlocked).toContain("Restart qa_inspect")
      const blocked = yield* call("qa_propose", {
        inspection: review.inspection,
        append: [{ question: "What is the secret word?" }],
      }).pipe(Effect.flip)
      expect(blocked.message).toContain(review.appendBlocked)
      const narrowed = yield* inspect("*.pdf")
      expect(narrowed.evidence).toContain("Page 1: The secret word is PINEAPPLE")
      expect(narrowed.appendBlocked).toBeUndefined()
      expect(yield* Effect.promise(() => Bun.file(path.join(location.directory, qa.file)).exists())).toBe(false)
    }),
  )
}

const running = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Session.node, SessionExecution.node, Project.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
    LocationServiceMap.node.replace(
      Layer.effect(
        LocationServiceMap.Service,
        makeLocationServiceMap(
          () =>
            // Only the runner is used during a drain. Leave it running until the real coordinator interrupts it.
            Layer.succeed(SessionRunner.Service, { drain: () => Effect.never }) as unknown as Layer.Layer<
              LocationServices,
              FileSystem.DirectoryNotFoundError
            >,
        ),
      ),
    ),
  ]),
)

running.live("only removing access stops active sessions in the affected project", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const projects = yield* Project.Service
    const execution = yield* SessionExecution.Service
    const root = AbsolutePath.make((yield* tmpdirScoped()).path)
    const other = AbsolutePath.make(path.join(root, "Beacon"))
    yield* Effect.promise(() => fs.mkdir(path.join(root, ".git")))
    yield* Effect.promise(() => fs.mkdir(other))
    const atlas = yield* projects.resolve(root)
    const selection = { folders: ["VDR"], files: [] }
    const initial = yield* projects.update({ projectID: atlas.id, selection })
    const lead = yield* sessions.create({ location: { directory: root } })
    const child = yield* sessions.create({ parentID: lead.id })
    const parallel = yield* sessions.create({ location: { directory: root } })
    const start = (id: Session.ID) =>
      Effect.gen(function* () {
        yield* execution.resume(id).pipe(Effect.forkScoped)
        while (!(yield* execution.isActive(id))) yield* Effect.sleep(10)
      })
    for (const session of [lead, child, parallel]) yield* start(session.id)
    const beacon = yield* projects.update({ projectID: atlas.id, canonical: other })
    expect(beacon.id).not.toBe(atlas.id)
    expect(beacon.selection).toBeUndefined()
    const switched = yield* sessions.create({ location: { directory: other } })
    expect(switched.projectID).toBe(beacon.id)
    expect((yield* sessions.move({ sessionID: lead.id, directory: other }).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* sessions.get(lead.id)).location.directory).toBe(root)
    yield* start(switched.id)
    yield* projects.activate(atlas.id)
    yield* projects.activate(beacon.id)
    yield* projects.update({ projectID: atlas.id, name: "Renamed" })
    const unchanged = yield* projects.update({ projectID: atlas.id, selection })
    expect(unchanged.selection?.revision).toBe(initial.selection?.revision)
    expect((yield* execution.active).size).toBe(4)
    const expanded = { folders: ["VDR", "Fees"], files: [] }
    yield* projects.update({ projectID: atlas.id, selection: expanded })
    const reordered = yield* projects.update({
      projectID: atlas.id,
      selection: { folders: ["Fees", "VDR"], files: [] },
    })
    expect(reordered.selection?.revision).toBe(initial.selection?.revision)
    expect((yield* execution.active).size).toBe(4)
    // Adding a file while dropping a folder is a revocation.
    yield* projects.update({ projectID: atlas.id, selection: { folders: ["VDR"], files: ["Log.txt"] } })
    for (const session of [lead, child, parallel]) yield* execution.awaitIdle(session.id)
    expect([...(yield* execution.active)]).toEqual([switched.id])
    yield* projects.update({ projectID: atlas.id, selection: { folders: expanded.folders, files: ["Log.txt"] } })
    const db = (yield* Database.Service).db
    for (const session of [lead, child, parallel]) expect(yield* Diligence.scopeFor(db, session.id)).toBeUndefined()
    expect(yield* execution.isActive(switched.id)).toBe(true)
    yield* execution.interrupt(switched.id)
    yield* execution.awaitIdle(switched.id)
  }),
)

// Reuse the single-page synthetic fixture's resources while giving the PDF real page objects and xref entries.
function sparseTextPdf(fixture: string) {
  const page = fixture.match(/3 0 obj\n(.+)\nendobj/)![1]
  const scan = "BI /W 1 /H 1 /BPC 8 /CS /G ID X EI"
  const text = fixture.match(/stream\n([\s\S]+?)\nendstream/)![1]
  const chart = `${text}\n10 10 12 30 re f 30 10 12 55 re f 50 10 12 71 re f`
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[" + Array.from({ length: 12 }, (_, i) => `${7 + i} 0 R`).join(" ") + "]/Count 12>>",
    page,
    `<</Length ${chart.length}>>stream\n${chart}\nendstream`,
    fixture.match(/5 0 obj\n(.+)\nendobj/)![1],
    `<</Length ${scan.length}>>stream\n${scan}\nendstream`,
    ...Array.from({ length: 12 }, (_, i) => (i === 10 ? page : page.replace("/Contents 4 0 R", "/Contents 6 0 R"))),
  ]
  let pdf = "%PDF-1.4\n"
  const offsets = objects.map((object, i) => {
    const offset = pdf.length
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, "0") + " 00000 n \n"
  })
  return (
    pdf +
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${pdf.length}\n%%EOF\n`
  )
}

it.live("selected documents carry source locations through read and grep for lead and child", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const root = location.directory
    const project = yield* projects.resolve(root)
    const copy = (from: string, to: string) =>
      Effect.promise(() => fs.cp(from, path.join(root, to), { recursive: true }))
    yield* copy(path.join(import.meta.dir, "../fixtures/pdf/plain.pdf"), "VDR/plain.pdf")
    yield* copy(path.join(import.meta.dir, "../fixtures/pdf/user-aes256.pdf"), "VDR/locked.pdf")
    yield* copy(path.join(root, "VDR/plain.pdf"), "Fees/plain.pdf")
    yield* Effect.promise(async () => {
      await Bun.write(path.join(root, "VDR/orders.csv"), 'item,count\n"closed\norders",17\nopen,21\n')
      await Bun.write(path.join(root, "VDR/note.txt"), "PINEAPPLE note")
      await Bun.write(path.join(root, "VDR/broken.xlsx"), "untrusted fallback")
      await Bun.write(path.join(root, "VDR/macro.xlsm"), "untrusted fallback")
      await Bun.write(path.join(root, "VDR/denied.txt"), "restricted text")
      await Bun.write(path.join(root, "VDR/long.csv"), "needle," + "ø".repeat(500) + ",needle\n")
      // Keep the existing xref offsets while replacing the text layer with an inline raster.
      const pdf = await fs.readFile(path.join(root, "VDR/plain.pdf"), "latin1")
      await fs.writeFile(
        path.join(root, "VDR/scan.pdf"),
        pdf.replace(/BT .* ET/, (s) => "BI /W 1 /H 1 /BPC 8 /CS /G ID X EI".padEnd(s.length)),
        "latin1",
      )
      await fs.writeFile(
        path.join(root, "VDR/mixed.pdf"),
        pdf.replace(/BT .* ET/, (s) => "BT /F1 9 Tf (Q1) Tj ET BI /W 1 /H 1 /BPC 8 /CS /G ID X EI".padEnd(s.length)),
        "latin1",
      )
      await fs.writeFile(path.join(root, "VDR/export.csv"), 'cost,£\npipe,5",10\nvalve,12\n', "latin1")
      await Bun.write(path.join(root, "VDR/tape.csv"), "ledger,23\n" + "row,1\n".repeat(3_670_016))
      await Bun.write(path.join(root, "VDR/binary.csv"), "untrusted fallback\0")
      await Bun.write(path.join(root, "VDR/large.pdf"), "%PDF-1.4")
      await fs.truncate(path.join(root, "VDR/large.pdf"), 20 * 1024 * 1024 + 1)
      await fs.symlink(path.join(root, "Fees"), path.join(root, "VDR/link"), "junction")
    })
    const rangePdf = path.join(import.meta.dir, "../fixtures/pdf/plain.pdf")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(root, "VDR/ranges"))
      return fs.writeFile(path.join(root, "VDR/ranges/ranges.pdf"), sparseTextPdf(await fs.readFile(rangePdf, "ascii")))
    })
    const cases = [["VDR/plain.pdf", "PINEAPPLE", "Page 1"]]
    const fixtures = process.env.DILIGENCE_FIXTURES
    if (fixtures && process.env.OPENDILIGENCE_OFFICE_ENGINE) {
      yield* copy(path.join(fixtures, "Atlas/VDR/Financial"), "VDR/Financial")
      yield* copy(path.join(fixtures, "Quarry/VDR"), "VDR")
      cases.unshift(
        ["VDR/Financial/Revenue.xlsx", "39", "Summary!F18"],
        ["VDR/01 Overview/Briefing.pptx", "Commercial", "Slide 2"],
        ["VDR/02 Sales/Register.xlsx", "Customer", "Orders!A1"],
        ["VDR/03 Agreements/A17.docx", "Transfers", "Paragraph 4"],
        ["VDR/03 Agreements/A17-2.pdf", "voting rights", "Page 2"],
      )
    }
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    const lead = yield* sessions.create({ location })
    const child = yield* sessions.create({ parentID: lead.id, agent: Agent.ID.make("general") })
    for (const session of [lead, child]) {
      const selected = yield* context.select(session.id)
      const call = (name: string, input: unknown) =>
        selected.tools
          .execute({
            ...toolIdentity,
            sessionID: session.id,
            call: { type: "tool-call", name, id: name, input },
          })
          .pipe(Effect.map((result) => JSON.stringify(result.content)))
      for (const [file, pattern, line] of [
        ["VDR/orders.csv", "open,21", 4],
        ["VDR/export.csv", "valve,12", 3],
        ["VDR/tape.csv", "ledger,23", 1],
      ] as const) {
        expect(yield* call("read", { path: file, limit: 5 })).toContain(`${line}: ${pattern}`)
        expect(yield* call("grep", { path: file, pattern })).toContain(`Line ${line}: ${pattern}`)
      }
      const full = yield* call("grep", { pattern: "need.e", include: "long.csv" })
      expect(full).toContain("needle,")
      expect(full).toContain(",needle")
      expect(full).not.toContain("showing the first")
      const scan = yield* call("read", { path: "VDR/scan.pdf" })
      expect(scan).toContain("application/pdf")
      expect(scan).toContain("VDR/scan.pdf")
      if (process.env.OPENCODE_FLAGS?.split(",").includes("-document_readers")) {
        expect(yield* call("read", { path: "VDR/plain.pdf" })).toContain("application/pdf")
        continue
      }
      expect(scan).toContain("Partial review of VDR/scan.pdf")
      expect(scan).toMatch(/\d+ bytes, modified \d{4}-/)
      expect(scan).toContain("No readable text on page 1")
      expect(scan).toContain("PDF attached for review")
      expect(yield* call("grep", { path: "VDR/scan.pdf", pattern: "PINEAPPLE" })).toContain("No readable text")
      const mixed = yield* call("read", { path: "VDR/mixed.pdf" })
      expect(mixed).toContain("Page 1: Q1")
      expect(mixed).toContain("application/pdf")
      expect(mixed).toContain("Images on page 1")
      expect(yield* call("grep", { path: "VDR/mixed.pdf", pattern: "Q1" })).toContain("Images on page 1")
      expect(yield* call("read", { path: "VDR/plain.pdf" })).not.toContain("application/pdf")
      const firstHit = yield* call("grep", { pattern: "PINEAPPLE", include: "*.{pdf,txt}", limit: 1 })
      expect(firstHit).toContain("VDR/note.txt")
      expect(firstHit).toContain("Results are truncated")
      for (const name of ["read", "grep"]) {
        const result = yield* call(name, {
          path: "VDR/ranges/ranges.pdf",
          ...(name === "grep" ? { pattern: "PINEAPPLE" } : {}),
        })
        expect(result).toContain("No readable text on pages 1–10, 12")
        expect(result).toContain("Page 11: The secret word is PINEAPPLE")
        expect(result).toContain("Vector drawings on page 11")
        if (name === "read") expect(result).toContain("application/pdf")
      }
      for (const [file, pattern, anchor] of cases) {
        const read = yield* call("read", { path: path.join(root, file) })
        expect(read).not.toContain(root)
        expect(read).toContain(file)
        expect(read).toContain(anchor)
        expect(read.toLowerCase()).toContain(pattern.toLowerCase())
        const found = yield* call("grep", { path: file, pattern, literal: true, caseSensitive: false })
        expect(found).toContain(file)
        expect(found).toContain(anchor)
        expect(found.toLowerCase()).toContain(pattern.toLowerCase())
      }
      for (const file of ["Fees/plain.pdf", "VDR/link/plain.pdf", "../plain.pdf"]) {
        expect((yield* call("read", { path: file }).pipe(Effect.result))._tag).toBe("Failure")
        expect(yield* call("grep", { path: file, pattern: "PINEAPPLE" })).not.toContain("PINEAPPLE")
      }
      const updated = path.join(root, "VDR/live.csv")
      const change = (value: string) =>
        Effect.promise(async () => {
          await Bun.write(updated, value)
          await fs.utimes(updated, 100, 100)
        })
      yield* change("prior,11")
      const first = yield* call("read", { path: "VDR/live.csv" })
      expect(first).toContain("8 bytes")
      expect(first).toContain("1970-01-01T00:01:40")
      expect(first).toContain("prior,11")
      yield* change("fresh,22")
      expect(yield* call("read", { path: "VDR/live.csv" })).toContain("fresh,22")
      expect(yield* call("grep", { pattern: "fresh,22", include: "live.csv" })).toContain("VDR/live.csv")
      expect((yield* call("read", { path: "VDR/binary.csv" }).pipe(Effect.result))._tag).toBe("Failure")
      const restricted = yield* call("grep", { pattern: "restricted", include: "*.txt" })
      expect(restricted).not.toContain("restricted text")
      for (const file of ["VDR/locked.pdf", "VDR/large.pdf", "VDR/broken.xlsx", "VDR/macro.xlsm"]) {
        expect((yield* call("read", { path: file }).pipe(Effect.result))._tag).toBe("Failure")
        const found = yield* call("grep", { path: file, pattern: "untrusted" })
        expect(found).toContain("Unreviewed")
        if (file === "VDR/broken.xlsx" && process.env.OPENDILIGENCE_OFFICE_ENGINE)
          expect(found).toContain("Locked, unreadable")
        expect(found).not.toContain("untrusted fallback")
      }
    }
  }),
)
