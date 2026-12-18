// Exercise the Core configuration selected at Rune sidecar startup in its own process.
import { SessionRunner } from "@opencode/core/session/runner/index"
import type { LocationServices } from "@opencode/core/location-services"
import type { FileSystem } from "@opencode/core/filesystem"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { expect } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import fs from "node:fs/promises"
import { Database } from "@opencode/core/database/database"
import { FSUtil } from "@opencode/util/fs-util"
import { KV } from "@opencode/core/kv"
import { Global } from "@opencode/util/global"
import { Diligence } from "@opencode/core/diligence/scope"
import { tmpdirScoped } from "../fixture/tmpdir"
import { AbsolutePath } from "@opencode/core/schema"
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
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { readInitial } from "../lib/instructions"
import { toolIdentity } from "../lib/tool"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      KV.node,
      FSUtil.node,
      Global.node,
      Permission.node,
      Project.node,
      Session.node,
      SessionContext.node,
      PluginSupervisor.node,
      Plugin.node,
      Location.node,
    ]),
    [
      Location.node.replace(tempLocationLayer),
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
    const empty = yield* sessions.create({ location })
    const names = (id: Session.ID) => context.select(id).pipe(Effect.map((x) => x.tools.definitions.map((t) => t.name)))
    expect(yield* names(empty.id)).toEqual(["question"])
    yield* sessions.prompt({
      sessionID: empty.id,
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
    expect((yield* prompt(empty.id, "Private.txt"))._tag).toBe("Failure")
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: ["Log.txt"] } })
    const lead = yield* sessions.create({ location })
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
    yield* sessions.setPermissions({
      sessionID: lead.id,
      permissions: [{ action: "read", resource: "*", effect: "ask" }],
    })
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
    const current = yield* sessions.create({ location })
    expect(yield* names(current.id)).toEqual(["question"])
    expect((yield* readInitial((yield* context.select(current.id)).instructions)).text).not.toContain(
      "Atlas unique phrase",
    )
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    expect(Exit.isFailure(yield* context.select(lead.id).pipe(Effect.exit))).toBe(true)
    expect(yield* Effect.promise(() => Bun.file(path.join(root, "Private.txt")).text())).toBe("Excluded")
  }),
)

const running = testEffect(
  AppNodeBuilder.build(LayerNode.group([Session.node, SessionExecution.node, Project.node]), [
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

running.live("changing access stops every active session in only that project", () =>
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
    yield* projects.update({ projectID: atlas.id, selection: { folders: [], files: [] } })
    for (const session of [lead, child, parallel]) yield* execution.awaitIdle(session.id)
    expect([...(yield* execution.active)]).toEqual([switched.id])
    // Adding access invalidates the old model context too.
    const fresh = yield* sessions.create({ location: { directory: root } })
    const reviewer = yield* sessions.create({ parentID: fresh.id })
    yield* start(fresh.id)
    yield* start(reviewer.id)
    yield* projects.update({ projectID: atlas.id, selection })
    yield* execution.awaitIdle(fresh.id)
    yield* execution.awaitIdle(reviewer.id)
    expect([...(yield* execution.active)]).toEqual([switched.id])
    yield* execution.interrupt(switched.id)
    yield* execution.awaitIdle(switched.id)
  }),
)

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
      // Keep the existing xref offsets while replacing the text layer with a drawing.
      const pdf = await fs.readFile(path.join(root, "VDR/plain.pdf"), "latin1")
      await fs.writeFile(
        path.join(root, "VDR/scan.pdf"),
        pdf.replace(/BT .* ET/, (s) => "10 10 50 50 re f".padEnd(s.length)),
        "latin1",
      )
      await fs.writeFile(path.join(root, "VDR/export.csv"), 'cost,£\npipe,5",10\nvalve,12\n', "latin1")
      await Bun.write(path.join(root, "VDR/tape.csv"), "ledger,23\n" + "row,1\n".repeat(3_670_016))
      await Bun.write(path.join(root, "VDR/binary.csv"), "untrusted fallback\0")
      await Bun.write(path.join(root, "VDR/large.pdf"), "%PDF-1.4")
      await fs.truncate(path.join(root, "VDR/large.pdf"), 20 * 1024 * 1024 + 1)
      await fs.symlink(path.join(root, "Fees"), path.join(root, "VDR/link"), "junction")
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
      if (process.env.OPENCODE_FLAGS === "-document_readers") {
        expect(yield* call("read", { path: "VDR/plain.pdf" })).toContain("application/pdf")
        continue
      }
      expect(yield* call("grep", { path: "VDR/scan.pdf", pattern: "PINEAPPLE" })).toContain("No readable text")
      const firstHit = yield* call("grep", { pattern: "PINEAPPLE", include: "*.{pdf,txt}", limit: 1 })
      expect(firstHit).toContain("VDR/note.txt")
      expect(firstHit).toContain("Results are truncated")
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
