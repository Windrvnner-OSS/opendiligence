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
import { SessionExecution } from "@opencode/core/session/execution"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Agent } from "@opencode/core/agent"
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
    const root = location.directory
    const write = (file: string, text: string) => Effect.promise(() => Bun.write(path.join(root, file), text))
    yield* write("VDR/claim.txt", "Atlas unique phrase")
    yield* write("Private.txt", "Excluded")
    yield* write("Log.txt", "Original file")
    yield* write("AGENTS.md", "Room instruction")
    yield* write("VDR/denied.txt", "Denied")
    yield* Effect.promise(() => fs.symlink(root, path.join(root, "VDR/outside"), "junction"))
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
    expect(yield* names(child.id)).toEqual(["glob", "grep", "read"])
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
