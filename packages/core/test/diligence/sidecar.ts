// Exercise the Core configuration selected at Rune sidecar startup in its own process.
import { SessionRunner } from "@opencode/core/session/runner/index"
import type { LocationServices } from "@opencode/core/location-services"
import type { FileSystem } from "@opencode/core/filesystem"
import { FileAccess } from "@opencode/core/file-access"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import SQLite from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import fs from "node:fs/promises"
import { BlobStore } from "@opencode/core/blob-store"
import { Flag } from "@opencode/core/flag"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { Database } from "@opencode/core/database/database"
import { FSUtil } from "@opencode/util/fs-util"
import { KV } from "@opencode/core/kv"
import { Global } from "@opencode/util/global"
import { Documents } from "@opencode/core/diligence/documents"
import { Inventory } from "@opencode/core/diligence/inventory"
import { ReadAhead } from "@opencode/core/diligence/read-ahead"
import { Installation } from "@opencode/core/diligence/installation"
import { NorthFiles } from "@opencode/core/diligence/north-files"
import { Diligence } from "@opencode/core/diligence/scope"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { SavedText } from "@opencode/core/diligence/saved-text"
import { WorkbookTools } from "@opencode/core/tool/plugin/qa"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { tmpdir, tmpdirScoped } from "../fixture/tmpdir"
import { AbsolutePath } from "@opencode/core/schema"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Form } from "@opencode/core/form"
import { Permission } from "@opencode/core/permission"
import { Config } from "@opencode/core/config"
import { Document, Info } from "@opencode/schema/config"
import { Clock, Deferred, Effect, Exit, Fiber, Layer, Queue, Schedule, Stream } from "effect"
import { Environment } from "@opencode/core/environment/index"
import { SessionInbox } from "@opencode/core/session/inbox"
import { transformEnvironmentFiles } from "../fixture/environment"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { HttpClient, HttpClientResponse } from "effect/http"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Plugin } from "@opencode/core/plugin"
import { Project } from "@opencode/core/project"
import { Event } from "@opencode/schema/project"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { toLLMMessages } from "@opencode/core/session/runner/to-llm-message"
import { AIError, Media, Message, TextPart, ToolResultPart } from "@opencode/ai/effect"
import { SessionExecution } from "@opencode/core/session/execution"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Agent } from "@opencode/core/agent"
import { Skill } from "@opencode/core/skill"
import { Tool } from "@opencode/core/tool"
import { decode, definition } from "@opencode/core/tool/runtime"
import { ToolOutput } from "@opencode/core/tool-output"
import { Bus } from "@opencode/core/bus"
import { keepDatabase } from "../fixture/keep-database"
import { offlineModels } from "../fixture/models"
import { promptLocationNode } from "../fixture/prompt-location"
import { testEffect } from "../lib/effect"
import { readInitial } from "../lib/instructions"
import { toolIdentity } from "../lib/tool"

const room = await tmpdir()
afterAll(() => room[Symbol.asyncDispose]())

// Windows separators are escaped in the JSON content checked below.
const jsonPath = (file: string) => JSON.stringify(path.normalize(file)).slice(1, -1)

// The tools of a lead whose deal has no selected files.
const withoutFiles = [
  "automation_create",
  "automation_delete",
  "automation_list",
  "automation_pause",
  "automation_resume",
  "automation_update",
  "calculator",
  "question",
  "read",
  "skill",
  "subagent",
]

// Hold a real read after bytes have arrived, before they reach the tool result.
const reading = Deferred.makeUnsafe<void>()
const release = Deferred.makeUnsafe<void>()
const heldPreparation = Deferred.makeUnsafe<void>()
const releasePreparation = Deferred.makeUnsafe<void>()
// The files that have saved text. Other suites leave their text database in the same folder.
const savedFiles = (data: string) => {
  const db = new SQLite(path.join(data, `opendiligence-text-${Installation.current()!.id}.db`), { readonly: true })
  const rows = db
    .query<{ file: string; stamp: string }, []>("SELECT file, stamp FROM document_text ORDER BY file")
    .all()
  db.close()
  return rows
}
// PDF and Office source reads, and a file that disappears once it was read whole.
const documentReads: string[] = []
const officeReads: string[] = []
// The web as these tests see it.
const longPage = Array.from({ length: 2_100 }, (_, index) => `Row ${index + 1}`).join("\n")
const requests: string[] = []
const web = HttpClient.make((request) =>
  Effect.sync(() => {
    requests.push(request.url)
    return HttpClientResponse.fromWeb(
      request,
      new Response(request.url.endsWith("/long") ? longPage : "Page marker", {
        headers: { "content-type": "text/plain" },
      }),
    )
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Agent.node,
      BlobStore.node,
      SessionInbox.node,
      Bus.node,
      Skill.node,
      Database.node,
      KV.node,
      FSUtil.node,
      Global.node,
      FileAccess.node,
      Permission.node,
      Form.node,
      PermissionSaved.node,
      Project.node,
      Session.node,
      SessionContext.node,
      PluginSupervisor.node,
      Plugin.node,
      Location.node,
      SavedText.node,
      Tool.node,
      ToolOutput.node,
    ]),
    [
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make(room.path) })),
      Environment.node.replace(
        transformEnvironmentFiles((files) => ({
          read: (file, range) =>
            files.read(file, range).pipe(
              Effect.tap(() =>
                path.basename(file) === "held.txt"
                  ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release)))
                  : Effect.void,
              ),
              Effect.tap(() =>
                path.basename(file) === "held-refresh.pdf"
                  ? Deferred.succeed(heldPreparation, undefined).pipe(
                      Effect.andThen(Deferred.await(releasePreparation)),
                    )
                  : Effect.void,
              ),
              Effect.tap(({ bytes }) =>
                Effect.promise(async () => {
                  if (file.endsWith(".pdf")) documentReads.push(path.basename(file))
                  if (file.endsWith(".docx") || file.endsWith(".pptx")) officeReads.push(path.basename(file))
                  if (path.basename(file) === "vanishing.pdf" && bytes.length === (await fs.stat(file)).size)
                    await fs.rm(file)
                }),
              ),
            ),
        })),
      ),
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
      httpClient.replace(Layer.succeed(HttpClient.HttpClient, web)),
    ],
  ),
)

// The same size as before, so the positions in its cross-reference table stay right.
const withImage = (pdf: string) =>
  pdf.replace(/BT .* ET/, (s) => "BT /F1 9 Tf (Q1) Tj ET BI /W 1 /H 1 /BPC 8 /CS /G ID X EI".padEnd(s.length))

test("a certificate failure gives advice that works in the installed app", () => {
  const message = (code: string, detail: string) =>
    toSessionError(
      new AIError({
        reason: new AIError.Network({
          message: detail,
          code,
          transport: "http",
          operation: "request",
          url: "https://api.example.com/v1/chat/completions",
        }),
      }),
    ).message
  const untrusted = message("SELF_SIGNED_CERT_IN_CHAIN", "self signed certificate in certificate chain")
  expect(untrusted).toContain("api.example.com")
  expect(untrusted).toContain("install your company's certificate")
  expect(untrusted).toContain("restart the computer")
  expect(untrusted).toContain("SELF_SIGNED_CERT_IN_CHAIN")
  // Installing a company certificate fixes neither of these.
  const invalid = [
    message("CERT_HAS_EXPIRED", "certificate has expired"),
    message(
      "ERR_TLS_CERT_ALTNAME_INVALID",
      'ERR_TLS_CERT_ALTNAME_INVALID fetching "https://api.example.com/". For more information, pass `verbose: true`',
    ),
  ]
  for (const text of invalid) {
    expect(text).toContain("date and time")
    expect(text).toContain("sign in to the network")
    expect(text).not.toContain("install your company's certificate")
  }
  for (const text of [untrusted, ...invalid]) expect(text).not.toMatch(/opencode|NODE_EXTRA|verbose/i)
})

it.live("a missing helper model names the selection and where to change it", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const parent = yield* sessions.create({ location })
    const agent = Agent.ID.make("general")
    const model = Model.Ref.make({ id: Model.ID.make("retired"), providerID: Provider.ID.make("fixture") })
    const helper = yield* sessions.create({ parentID: parent.id, agent, model })
    const failure = yield* context.resolveModel(helper, { kind: "primary", agent }).pipe(Effect.flip)
    expect(toSessionError(failure)).toMatchObject({
      type: "provider.no-route",
      message: expect.stringMatching(/fixture\/retired.*Settings > Roles/),
    })
    expect((yield* sessions.get(helper.id)).model).toEqual(helper.model)
  }),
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
    // A long review runs until it is done, as in OpenCode. Only a user's own setting limits an agent's steps.
    expect(catalog.filter((a) => a.steps !== undefined)).toEqual([])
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
    expect(yield* names(lead.id)).toEqual(withoutFiles)
    const empty = yield* context.select(lead.id)
    const compute = (source?: string) =>
      empty.tools.execute({
        ...toolIdentity,
        sessionID: lead.id,
        call: { type: "tool-call", name: "calculator", id: "chat", input: { code: "return 120 * 0.075", source } },
      })
    expect((yield* compute()).content[0]).toMatchObject({ type: "text", text: "9" })
    expect((yield* compute("Private.txt").pipe(Effect.result))._tag).toBe("Failure")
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
    expect(yield* names(lead.id)).toContain("glob")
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
      expect(snapshot.tools.definitions.map((t) => t.name)).toEqual([
        "calculator",
        "deal_changes",
        "financial_model",
        "glob",
        "grep",
        "read",
        "skill",
      ])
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
      const code = "return input.includes('Atlas')"
      expect(JSON.stringify((yield* invoke("calculator", { code, source: "VDR/claim.txt" })).content)).toContain(
        '\\"result\\":true',
      )
      expect(JSON.stringify((yield* invoke("deal_changes", {})).content)).toContain("files")
      for (const path of ["Private.txt", "VDR/denied.txt", "VDR/outside/Private.txt"]) {
        expect((yield* invoke("read", { path }).pipe(Effect.result))._tag).toBe("Failure")
        expect((yield* invoke("calculator", { code, source: path }).pipe(Effect.result))._tag).toBe("Failure")
      }
      for (const tool of ["subagent", "question", "qa_inspect", "qa_write", "webfetch", "write"])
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
      expect(yield* names(lead.id)).toEqual([
        ...withoutFiles.filter((name) => name.startsWith("automation_")),
        "calculator",
        "deal_changes",
        "financial_model",
        "glob",
        "grep",
        "question",
        "read",
        "skill",
        "subagent",
      ])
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
    // Reply due dates and expiry dates mean nothing without it.
    expect((yield* readInitial(selected.instructions)).text).toContain("Today's date: ")
    expect((yield* readInitial(selected.instructions)).text).not.toContain(".opencode")
    // A link is named wherever its files are left out, and never followed.
    const linked = "Not included, because links to files and folders are not followed: VDR/outside."
    const folder = yield* call("read", { path: "VDR" })
    expect(folder.output).toMatchObject({ entries: ["claim.txt"] })
    for (const result of [
      folder,
      yield* call("glob", { pattern: "**/*.txt" }),
      yield* call("glob", { pattern: "**/*.txt", path: "VDR/outside" }),
      yield* call("grep", { pattern: "Excluded" }),
      yield* call("deal_changes", {}),
    ]) {
      const content = JSON.stringify(result.content)
      expect(content).toContain(linked)
      // The user sees it too, not only the assistant.
      expect(result.metadata).toMatchObject({ warning: { details: expect.arrayContaining([linked]) } })
      expect(content).not.toContain("Private.txt")
      expect(JSON.stringify(result)).not.toContain("denied.txt")
    }
    expect(JSON.stringify((yield* call("grep", { pattern: "Atlas", path: "VDR/claim.txt" })).content)).not.toContain(
      "outside",
    )
    expect((yield* call("read", { path: "VDR/outside" }).pipe(Effect.flip)).message).toBe(linked)
    expect((yield* call("read", { path: "VDR/outside/Private.txt" }).pipe(Effect.flip)).message).toBe(
      linked.replace("outside", "outside/Private.txt"),
    )
    expect((yield* call("read", { path: "VDR/denied.txt" }).pipe(Effect.result))._tag).toBe("Failure")
    expect(JSON.stringify((yield* call("grep", { pattern: "Atlas", include: "VDR/**/*.txt" })).content)).toContain(
      "Atlas unique phrase",
    )
    // OpenCode repairs small argument mistakes, such as a number sent as text, before the tool sees them.
    expect(JSON.stringify((yield* call("read", { path: "VDR", offset: "1", limit: "1" })).content)).toContain("VDR")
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
      expect(JSON.stringify((yield* call("grep", { pattern: marker, fresh: true })).content)).toContain(marker)
      expect(JSON.stringify((yield* call("glob", { pattern: "**/*.txt", fresh: true })).content)).toContain(
        path.basename(file),
      )
      expect((yield* prompt(lead.id, file))._tag).toBe("Success")
      expect((yield* prompt(lead.id, "Private.txt"))._tag).toBe("Failure")
    })
    expect((yield* call("glob", { pattern: "**/*.txt", limit: 1 })).output).toEqual([
      { type: "file", path: path.normalize("VDR/claim.txt") },
    ])
    const checked = yield* call("deal_changes", {})
    // The user sees the notes too, not only the assistant.
    expect(checked.metadata).toMatchObject({
      warning: {
        summary: "Some files not checked",
        details: expect.arrayContaining([linked]),
      },
    })
    const initial = JSON.stringify(checked.content)
    expect(initial).toContain("claim.txt")
    expect(initial).toContain("created")
    expect(initial).not.toContain("denied.txt")
    yield* write("VDR/new.txt", "New arrival")
    yield* checkSource("VDR/new.txt", "New arrival")
    expect((yield* prompt(lead.id, "Log.txt"))._tag).toBe("Failure")
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: ["Log.txt"] } })
    yield* checkSource("Log.txt", "Original file")
    yield* write("Fees/Fee.txt", "Fee marker")
    expect((yield* prompt(lead.id, "Fees/Fee.txt"))._tag).toBe("Failure")
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR", "Fees"], files: ["Log.txt"] } })
    yield* checkSource("Fees/Fee.txt", "Fee marker")
    yield* write("VDR/claim.txt", "Atlas unique phrase. Revised source")
    yield* write("VDR/denied.txt", "Still denied")
    yield* write("VDR/00 - Archives/past.txt", "Superseded")
    // Files that this chat may not read are not named in the notes either.
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(root, "VDR/linked"))
      await fs.symlink(path.join(root, "Private.txt"), path.join(root, "VDR/linked/denied.txt"))
    })
    const latest = yield* call("deal_changes", {})
    expect(JSON.stringify(latest.metadata)).toContain(linked)
    expect(JSON.stringify(latest.metadata)).not.toContain("denied.txt")
    const search = yield* call("grep", { pattern: "Excluded" })
    expect(search.metadata).toMatchObject({
      warning: {
        details: expect.arrayContaining(["Partial search: read permission unavailable for one or more files.", linked]),
      },
    })
    expect(JSON.stringify(search.content)).not.toContain("denied.txt")
    const report = JSON.stringify(latest.content)
    for (const path of ["VDR/new.txt", "VDR/claim.txt", "Fees/Fee.txt", "Log.txt"]) expect(report).toContain(path)
    for (const value of ["Private.txt", "denied.txt", "past.txt", "Revised source", root])
      expect(report).not.toContain(value)
    expect((yield* Diligence.check(db, child.id)).folders).toContain("Fees")
    const scratch = yield* Project.scratch(yield* FSUtil.Service, yield* Global.Service)
    const general = yield* sessions.create({ location: scratch })
    expect(general.projectID.startsWith("scratch-")).toBe(true)
    expect([...Diligence.tools(yield* Diligence.check(db, general.id), false)].toSorted()).toEqual(withoutFiles)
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
        if (request) return { fiber, requestID: request.id, save: request.save }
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
    // The approval came after the file was removed from the deal.
    expect((yield* Fiber.join(revoked.fiber).pipe(Effect.flip)).message).toBe(Diligence.removed)
    const late = Session.ID.create()
    yield* sessions.create({ id: late, parentID: lead.id })
    expect((yield* quote(lead.id, "VDR/claim.txt"))._tag).toBe("Failure")
    expect((yield* prompt(lead.id, "VDR/claim.txt"))._tag).toBe("Failure")
    expect((yield* call("read", { path: "VDR/claim.txt" }).pipe(Effect.flip)).message).toBe(Diligence.removed)
    for (const id of [lead.id, child.id, late]) expect(yield* names(id)).not.toContain("glob")
    const missing = yield* sessions.create({ location })
    const kv = yield* KV.Service
    const binding = "selection.session." + missing.id
    const own = yield* kv.get(binding)
    if (typeof own !== "string") throw new Error("The chat has no binding")
    // As older versions saved it, also for a chat that they put on hold.
    const older = own.slice(0, -1) + ',"earlier selection"]'
    for (const value of [older, "paused:" + older]) {
      yield* kv.set(binding, value)
      expect((yield* Diligence.scopeFor(db, missing.id))?.root).toBe(root)
    }
    yield* kv.set(binding, older.replace('["', '["another-'))
    const failure = yield* sessions
      .prompt({ sessionID: missing.id, text: "Follow up", resume: false })
      .pipe(Effect.flip)
    expect(failure).toMatchObject({
      _tag: "Session.AttachmentError",
      message: expect.stringContaining("Start a new chat"),
    })
    yield* sessions.prompt({ sessionID: lead.id, text: "Follow up", resume: false })
    expect(yield* names(lead.id)).toEqual(withoutFiles)
    const current = yield* sessions.create({ location, permissions: rules })
    expect(yield* names(current.id)).toEqual(withoutFiles)
    expect((yield* readInitial((yield* context.select(current.id)).instructions)).text).not.toContain(
      "Atlas unique phrase",
    )
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    expect(yield* names(current.id)).toContain("glob")
    expect(yield* names(lead.id)).toContain("glob")
    // "Always" settles matching requests in the deal's other chats too.
    const matching = yield* permissions.ask({ sessionID: current.id, ...claim })
    const grant = yield* permissions.ask({ sessionID: current.id, ...claim, save: claim.resources })
    expect(matching.effect).toBe("ask")
    yield* permissions.reply({ requestID: grant.id, reply: "always" })
    expect(yield* permissions.get(matching.id)).toBeUndefined()
    expect(yield* permissions.get(persistent.id)).toBeUndefined()
    const saved = yield* PermissionSaved.Service
    expect((yield* saved.list({ projectID: project.id })).map((rule) => rule.resource)).toEqual(claim.resources)
    // A real local read offers a broader grant than that single-resource rule.
    const broad = yield* pending("VDR/new.txt")
    expect(broad.save).toEqual(["*"])
    yield* permissions.reply({ requestID: broad.requestID, reply: "always" })
    expect(JSON.stringify((yield* Fiber.join(broad.fiber)).content)).toContain("New arrival")
    const future = { action: "read", sessionID: current.id, resources: ["VDR/future.txt"] }
    expect(yield* permissions.allows(future)).toBe(true)
    expect(yield* saved.list({ projectID: other.id })).toEqual([])
    expect((yield* call("read", { path: "Private.txt" }).pipe(Effect.result))._tag).toBe("Failure")
    const wildcard = (yield* saved.list({ projectID: project.id })).find((rule) => rule.resource === "*")
    if (!wildcard) throw new Error("Expected a saved project read grant")
    yield* saved.remove(wildcard.id)
    expect(yield* permissions.allows(future)).toBe(false)
    expect(yield* permissions.allows({ sessionID: current.id, ...claim })).toBe(true)
    expect(yield* Effect.promise(() => Bun.file(path.join(root, "Private.txt")).text())).toBe("Excluded")
  }),
)

it.live("removing a file only ends access to it, and the chat and its queued messages continue", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const inbox = yield* SessionInbox.Service
    const context = yield* SessionContext.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const select = (files: string[]) => projects.update({ projectID: project.id, selection: { folders: [], files } })
    yield* Effect.promise(() => Bun.write(path.join(location.directory, "held.txt"), "withdrawn contents"))
    yield* Effect.promise(() => Bun.write(path.join(location.directory, "kept.txt"), "retained contents"))
    yield* select(["held.txt", "kept.txt"])
    const chat = yield* sessions.create({ location })
    const sessionID = chat.id
    const prompt = (text: string) => sessions.prompt({ sessionID, text, resume: false })
    yield* prompt("Initial request")
    yield* inbox.promote(sessionID, "input")
    const history = yield* sessions.messages({ sessionID })
    expect(history.some((item) => item.type === "user" && item.text === "Initial request")).toBe(true)
    yield* prompt("Old queued request")
    const read = Effect.fnUntraced(function* (path: string) {
      const snapshot = yield* context.select(sessionID)
      return yield* snapshot.tools.execute({
        ...toolIdentity,
        sessionID,
        call: { name: "read", type: "tool-call", input: { path }, id: "read" },
      })
    })
    const stale = yield* read("held.txt").pipe(Effect.forkScoped)
    yield* Deferred.await(reading)
    yield* select(["kept.txt"])
    yield* prompt("Continue here")
    expect(yield* sessions.messages({ sessionID })).toEqual(history)
    expect(yield* sessions.inbox(sessionID)).toMatchObject([
      { payload: { text: "Old queued request" } },
      { payload: { text: "Continue here" } },
    ])
    expect(JSON.stringify((yield* read("kept.txt")).content)).toContain("retained contents")
    expect((yield* read("held.txt").pipe(Effect.flip)).message).toBe(Diligence.removed)
    yield* Deferred.succeed(release, undefined)
    expect((yield* Fiber.join(stale).pipe(Effect.flip)).message).toBe(Diligence.removed)
    yield* select(["held.txt", "kept.txt"])
    expect(JSON.stringify((yield* read("held.txt")).content)).toContain("withdrawn contents")
  }),
)

it.live("discovery omits superseded answers before paging, and read lists and opens them as old", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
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
    expect((yield* read(".")).output).toMatchObject({ entries: ["Archive" + path.sep, "Evidence" + path.sep] })
    expect((yield* read("Evidence/Terms")).output).toMatchObject({
      entries: ["00 - Archives", "99_ARCHIVE", "Archive Policy"].map((name) => name + path.sep),
    })
    const glob = yield* call("glob", { pattern: "**/*.txt", limit: 1 })
    expect(glob.output).toEqual([{ type: "file", path: path.normalize("Evidence/Terms/Archive Policy/notice.txt") }])
    expect(JSON.stringify(glob.content)).toContain(jsonPath("Evidence/Terms/Archive Policy/notice.txt"))
    expect(glob.metadata).toMatchObject({ truncated: false })
    const results = yield* call("grep", { pattern: "Lease" })
    const file = (glob.output as FileSystem.Entry[])[0]!.path
    expect(results.output).toMatchObject([{ entry: { path: file }, text: expect.stringContaining("2029") }])
    expect(JSON.stringify(results.content)).toContain(jsonPath("Evidence/Terms/Archive Policy/notice.txt"))
    expect((yield* call("grep", { pattern: "Lease", path: past })).output).toMatchObject([
      { text: expect.stringContaining("2020") },
    ])
    expect((yield* call("glob", { pattern: "**/*.txt", path: path.dirname(past) })).output).toEqual([
      { type: "file", path: path.normalize(past) },
    ])
    const listing = yield* read(path.dirname(past))
    expect(listing.output).toMatchObject({ entries: ["notice.txt", "notice.txt.old"] })
    for (const content of [listing.content, (yield* read(past)).content, (yield* read("Archive")).content])
      expect(JSON.stringify(content)).toContain("older versions")
    expect(JSON.stringify((yield* read(past)).content)).toContain("Lease expires 2020")
    const current = yield* read(file)
    expect(JSON.stringify(current.content)).toContain("Lease expires 2029")
    expect(JSON.stringify(current.content)).not.toContain("older versions")
    expect((yield* read("Outside/Archive/notice.txt").pipe(Effect.result))._tag).toBe("Failure")

    // What was left out is reported, also when the list itself is cut off. Lock files are no documents.
    yield* write("Evidence/Terms/Archive Policy/second.txt", "Unrelated")
    yield* write("Archive/2016/Archive/terms.txt", "Lease expires 2015")
    yield* write("Archive/~$terms.txt", "Lock")
    const text = (name: string, input: unknown) =>
      call(name, input).pipe(Effect.map((result) => JSON.stringify(result.content)))
    const all = "Archive folders excluded: Archive, Evidence/Terms/00 - Archives, Evidence/Terms/99_ARCHIVE."
    expect(yield* text("grep", { pattern: "Lease" })).toContain(all)
    expect(yield* text("glob", { pattern: "**/*", limit: 1 })).toContain(all)
    // The user sees the same on the search itself.
    const warned = { warning: { details: [all] } }
    expect((yield* call("grep", { pattern: "Lease" })).metadata).toMatchObject(warned)
    expect((yield* call("glob", { pattern: "**/*", limit: 1 })).metadata).toMatchObject(warned)
    const checked = yield* call("deal_changes", {})
    expect(JSON.stringify(checked.content)).toContain(
      "Archive folders excluded: Archive, Evidence/Terms/00 - Archives, Evidence/Terms/99_ARCHIVE.",
    )
    expect(checked.metadata).toMatchObject({ warning: { summary: "Archive folders not checked" } })
    expect(checked.metadata).not.toHaveProperty("warning.minor")
    expect(yield* text("grep", { pattern: "Lease", include: "*.txt" })).toContain(all)
    expect(yield* text("glob", { pattern: "**/*.txt" })).toContain(all)
    expect(yield* text("grep", { pattern: "Lease", path: past })).toContain("Historical source")
    expect(yield* text("glob", { pattern: "**/*", path: "Archive" })).toContain("Historical source")
    expect(yield* text("grep", { pattern: "Lease", path: "Evidence/Terms/Archive Policy" })).not.toContain(
      "Historical source",
    )
    const whole = yield* call("grep", { pattern: "Lease", path: "Evidence/Terms/Archive Policy" })
    expect(whole.metadata).not.toHaveProperty("warning")
    expect(current.metadata).not.toHaveProperty("warning")
    yield* write("Lease.txt", "Lease")
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: ["Lease.txt"] } })
    const recent = yield* call("deal_changes", { date: "modified" })
    expect(recent.metadata).not.toHaveProperty("warning")
    expect(JSON.stringify(recent.content)).toContain("Lease.txt")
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
          call: {
            type: "tool-call",
            name,
            id: name,
            input,
          },
        })
      const log = Workbook.log([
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
      expect(initial.evidence).toContain(path.join("Orders", "contract.txt"))
      expect(initial.evidence).toContain("Line 1: Alpha volume 30 tonnes")
      expect(initial.evidence).not.toMatch(/prior|denied|fees|price schedule/)
      yield* write("Orders/schedule.txt", "Alpha price schedule\nAlpha price USD 40 per tonne")
      expect((yield* review()).evidence).toContain("Line 2: Alpha price USD 40 per tonne")
      yield* write("Orders/return.txt", "Alpha volume 22 tonnes")
      const conflicting = yield* review()
      expect(conflicting.evidence).toContain("Alpha volume 22 tonnes")
      expect(conflicting.evidence).toContain("Alpha volume 30 tonnes")
      yield* write("Orders/pricing.xlsm", "Alpha price USD 42 per tonne")
      const incomplete = yield* review()
      expect(incomplete.evidence).toContain("Unreviewed Orders/pricing.xlsm")
      expect(incomplete.evidence).not.toContain("USD 42")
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

running.live("removing access stops no active session", () =>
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
    // Whoever listens for the change has had time to act on it.
    yield* Effect.sleep(200)
    expect((yield* execution.active).size).toBe(4)
    const db = (yield* Database.Service).db
    for (const session of [lead, child, parallel])
      expect((yield* Diligence.scopeFor(db, session.id))?.folders).toEqual(["VDR"])
    for (const session of [lead, child, parallel, switched]) {
      yield* execution.interrupt(session.id)
      yield* execution.awaitIdle(session.id)
    }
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

it.live("sent documents allow only this chat to read and model those files", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const inbox = yield* SessionInbox.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    const projects = yield* Project.Service
    const { db } = yield* Database.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const chat = yield* sessions.create({ location })
    const sessionID = chat.id
    const before = yield* Diligence.check(db, sessionID)
    const downloads = yield* tmpdirScoped()
    const file = (name: string) => path.join(downloads.path, name)
    const text = file("Cash flow.txt")
    const neighbor = file("Other.txt")
    const pdf = file("Terms.pdf")
    const model = file("Forecast.xlsx")
    const fixture = (name: string) => path.join(import.meta.dir, "../fixtures", name)
    yield* Effect.promise(async () => {
      await fs.writeFile(text, "Cash 125\nRevenue 250")
      await fs.writeFile(neighbor, "Private")
      await fs.writeFile(file("denied.txt"), "Denied")
      await fs.copyFile(fixture("pdf/plain.pdf"), pdf)
    })
    const send = (...files: string[]) =>
      sessions.prompt({
        sessionID,
        text: ["Review", ...files.map((file) => "Attached file: `" + file + "`")].join("\n"),
        metadata: {
          displayText: "Review",
          comments: [],
          attachments: files.map((file) => ({
            path: file,
            name: path.basename(file),
            mime: file.endsWith(".txt")
              ? "text/plain"
              : file.endsWith(".pdf")
                ? "application/pdf"
                : "application/octet-stream",
          })),
        },
        resume: false,
      })
    const call = Effect.fnUntraced(function* (name: string, input: unknown, id = sessionID) {
      const selected = yield* context.select(id)
      return yield* selected.tools.execute({
        ...toolIdentity,
        sessionID: id,
        call: { type: "tool-call", name, id: name, input },
      })
    })
    const read = (path: string, id = sessionID) => call("read", { path }, id)
    const denied = (path: string, id = sessionID) => read(path, id).pipe(Effect.isFailure)
    const removed = yield* send(neighbor)
    yield* sessions.cancelInbox({ sessionID, inboxID: removed.id })
    yield* send(text, pdf, file("denied.txt"))
    expect(yield* denied(text)).toBe(true)
    const first = yield* context.select(sessionID)
    expect((yield* readInitial(first.instructions)).text).toContain("Use read for documents attached to this chat")
    yield* inbox.promote(sessionID, "input")
    const initial = yield* first.tools.execute({
      ...toolIdentity,
      sessionID,
      call: { type: "tool-call", name: "read", id: "read", input: { path: text } },
    })
    expect(JSON.stringify(initial.content)).toContain("Cash 125")
    expect(JSON.stringify((yield* call("read", { path: pdf, offset: 1 })).content).toLowerCase()).toContain("pineapple")
    const fork = yield* sessions.fork({ sessionID })
    const other = yield* sessions.create({ location })
    for (const id of [fork.id, other.id]) expect(yield* denied(text, id)).toBe(true)
    for (const name of [neighbor, downloads.path, file("denied.txt")]) expect(yield* denied(name)).toBe(true)
    expect((yield* send(downloads.path).pipe(Effect.result))._tag).toBe("Failure")
    const lines = (file: string, comment = false, id = sessionID) =>
      sessions.prompt({
        sessionID: id,
        text: "Explain",
        files: [{ uri: pathToFileURL(file).href + "?start=1&end=1", name: path.basename(file) }],
        metadata: comment ? { comments: [{ path: file }] } : undefined,
        resume: false,
      })
    for (const target of [file("denied.txt"), neighbor, pdf])
      expect(yield* lines(target).pipe(Effect.isFailure)).toBe(true)
    expect(yield* lines(text, true, other.id).pipe(Effect.isFailure)).toBe(true)
    const external = (effect: "ask" | "deny") =>
      sessions.setPermissions({ sessionID, permissions: [{ action: "external_directory", resource: "*", effect }] })
    yield* external("deny")
    expect(yield* denied(text)).toBe(true)
    expect(yield* lines(text).pipe(Effect.isFailure)).toBe(true)
    yield* external("ask")
    expect(yield* denied(text)).toBe(false)
    for (const comment of [false, true]) {
      const sent = yield* lines(text, comment)
      expect(sent.payload.files).toMatchObject([{ data: Buffer.from("Cash 125").toString("base64") }])
      yield* inbox.promote(sessionID, "input")
    }
    expect((yield* context.select(sessionID)).tools.definitions.map((tool) => tool.name)).toEqual(
      [...withoutFiles, "financial_model"].toSorted(),
    )
    yield* sessions.synthetic({
      sessionID,
      text,
      description: "Scheduled",
      metadata: { source: "automation" },
      resume: false,
    })
    yield* inbox.promote(sessionID, "input")
    expect(yield* denied(text)).toBe(true)
    const quote = (subject: string) =>
      sessions.prompt({
        sessionID,
        text: "Check again. Attached file: `" + neighbor + "`",
        metadata: {
          comments: [{ type: "quote", text: "Cash", source: { icon: "file", subject } }],
          documents: { sessionID, files: [neighbor] },
        },
        resume: false,
      })
    expect(yield* quote(neighbor).pipe(Effect.isFailure)).toBe(true)
    yield* quote(text)
    yield* inbox.promote(sessionID, "input")
    expect(yield* denied(neighbor)).toBe(true)
    const computed = yield* call("calculator", { source: text, code: "return parseFloat(input.split(' ')[1]) * 2" })
    expect(JSON.stringify(computed.content)).toContain("250")
    if (process.env.OPENDILIGENCE_OFFICE_ENGINE) {
      const bytes = yield* Effect.promise(() => Bun.file(fixture("xlsx/financial-model.xlsx")).bytes())
      yield* Effect.promise(async () => {
        await fs.writeFile(model, bytes)
        for (const name of ["memo.docx", "deck.pptx"]) await fs.copyFile(fixture("office/" + name), file(name))
      })
      yield* send(model, file("memo.docx"), file("deck.pptx"))
      yield* inbox.promote(sessionID, "input")
      expect(JSON.stringify((yield* read(file("memo.docx"))).content)).toContain("PINEAPPLE")
      expect(JSON.stringify((yield* read(file("deck.pptx"))).content)).toContain("MANGO")
      expect(JSON.stringify((yield* read(model)).content)).toContain("Forecast!A1")
      if (process.env.OPENDILIGENCE_CALC_DIR) {
        const result = yield* call("financial_model", {
          source: model,
          outputs: ["Forecast!A4"],
          scenarios: [[{ cell: "Forecast!A1", value: 2000 }]],
        })
        expect(JSON.stringify(result.content)).toContain("4000")
        yield* call("financial_model", { source: model, changes: [{ cell: "Forecast!A1", value: 2000 }] })
        expect(yield* Effect.promise(() => Bun.file(model).bytes())).toEqual(bytes)
      }
    }
    expect(yield* Diligence.check(db, sessionID)).toEqual(before)
    const selected = path.join(location.directory, "Sent", "selected.txt")
    yield* Effect.promise(() => Bun.write(selected, "Selected"))
    yield* projects.update({ projectID: project.id, selection: { folders: ["Sent"], files: [] } })
    yield* send(selected)
    yield* inbox.promote(sessionID, "input")
    expect(JSON.stringify((yield* read(selected)).content)).toContain("Selected")
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: [] } })
    expect(yield* denied(selected)).toBe(true)
    // A later selection and removal also revokes earlier sends, including pending prompts.
    const local = path.join(location.directory, path.basename(text))
    const workbook = path.join(location.directory, "Sent", "Forecast.xlsx")
    const calc = process.env.OPENDILIGENCE_OFFICE_ENGINE && process.env.OPENDILIGENCE_CALC_DIR
    yield* Effect.promise(() => Bun.write(local, "Project copy"))
    if (calc) yield* Effect.promise(() => fs.copyFile(model, workbook))
    yield* send(selected, text, ...(calc ? [workbook] : []))
    yield* inbox.promote(sessionID, "input")
    expect(yield* denied(selected)).toBe(false)
    if (calc) yield* call("financial_model", { source: workbook, changes: [{ cell: "Forecast!A1", value: 2000 }] })
    const history = yield* sessions.messages({ sessionID })
    yield* send(local, selected)
    const selection = { folders: ["Sent"], files: [path.basename(local)] }
    yield* projects.update({ projectID: project.id, selection })
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: [] } })
    expect(yield* sessions.messages({ sessionID })).toEqual(history)
    yield* inbox.promote(sessionID, "input")
    for (const target of [selected, local]) {
      expect(yield* denied(target)).toBe(true)
      expect(yield* quote(target).pipe(Effect.isFailure)).toBe(true)
      expect(yield* lines(target).pipe(Effect.isFailure)).toBe(true)
    }
    const upload = yield* NorthFiles.prepare("https://north.example/api", "synthetic", {
      kv: yield* KV.Service,
      account: sessionID,
      scope: Diligence.check(db, sessionID, "attachments"),
      reads: new Map([["read", selected]]),
    }).pipe(Effect.provideService(HttpClient.HttpClient, web))
    expect(upload.notes.get(selected)).toBe(Diligence.removed)
    expect(upload.ids).toEqual([])
    expect(yield* denied(text)).toBe(false)
    const recalculate = call("financial_model", { source: workbook, outputs: ["Forecast!A4"] })
    if (calc) expect(yield* recalculate.pipe(Effect.isFailure)).toBe(true)
    yield* send(selected, ...(calc ? [workbook] : []))
    expect(yield* denied(selected)).toBe(true)
    yield* inbox.promote(sessionID, "input")
    expect(yield* denied(selected)).toBe(false)
    expect(yield* denied(local)).toBe(true)
    if (calc) {
      const fresh = (yield* recalculate).content[0]
      expect(JSON.parse(fresh?.type === "text" ? fresh.text : "")).toMatchObject({ outputs: [{ value: 2469.2 }] })
      const replay = yield* call("financial_model", { source: model, outputs: ["Forecast!A4"] })
      const answer = replay.content[0]
      expect(JSON.parse(answer?.type === "text" ? answer.text : "")).toMatchObject({ outputs: [{ value: 4000 }] })
    }
    yield* Effect.promise(async () => {
      await fs.unlink(text)
      await fs.mkdir(text)
      await fs.writeFile(path.join(text, "secret.txt"), "secret")
    })
    expect(yield* denied(text)).toBe(true)
  }),
)

it.live("a queued screenshot can be edited only while attached to this chat", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const inbox = yield* SessionInbox.Service
    const location = yield* Location.Service
    const { db } = yield* Database.Service
    yield* Plugin.awaitActivation
    const chat = yield* sessions.create({ location })
    const other = yield* sessions.create({ location })
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    const outside = yield* tmpdirScoped()
    const name = "screenshot.png"
    const file = path.join(outside.path, name)
    yield* Effect.promise(() => fs.writeFile(file, Buffer.from(png, "base64")))
    const queue = (sessionID: Session.ID, uri: string, text = "Review") =>
      sessions.prompt({ sessionID, text, files: [{ uri, name }], delivery: "queue", resume: false })
    // Paste, drop and Choose all supply the image bytes, never a grant for the containing directory.
    const original = yield* queue(chat.id, `data:image/png;base64,${png}`)
    const [item] = yield* SessionInbox.listWithRefs(db, chat.id)
    const image = item?.type === "user" && item.payload.files?.[0]
    if (!image || !("uri" in image)) throw new Error("Expected a stored image reference")
    expect(image.source.type).toBe("inline")
    const denied = "Choose a file enabled in Project Settings."
    expect((yield* queue(other.id, image.uri).pipe(Effect.flip)).message).toBe(denied)
    // Even a selected path to the same bytes in the other chat must keep going through the path check.
    const projects = yield* Project.Service
    const project = yield* projects.resolve(location.directory)
    const selected = path.join(location.directory, "VDR", name)
    yield* Effect.promise(() => fs.cp(file, selected))
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    yield* queue(other.id, pathToFileURL(selected).href)
    expect((yield* queue(other.id, image.uri).pipe(Effect.flip)).message).toBe(denied)
    yield* Effect.promise(() => fs.unlink(selected))
    const edited = yield* queue(chat.id, image.uri, "Edited")
    expect(edited.payload.files).toMatchObject([{ mime: "image/png", data: png }])
    yield* sessions.cancelInbox({ sessionID: chat.id, inboxID: original.id })
    yield* inbox.promote(chat.id, "input")
    const messages = toLLMMessages(yield* sessions.messages({ sessionID: chat.id }), {
      id: Model.ID.make("model"),
      providerID: Provider.ID.make("provider"),
    })
    const sent = (input: string[]) =>
      SessionModelRequest.unsupportedParts(messages, { tools: true, input, output: ["text"] }).flatMap((message) =>
        message.role === "user" ? message.content : [],
      )
    expect(sent(["text", "image"])).toEqual([
      TextPart.make("Edited"),
      { type: "media", filename: name, media: Media.base64(png, "image/png") },
    ])
    expect(sent(["text"])).toEqual([
      TextPart.make("Edited"),
      TextPart.make(`ERROR: Cannot read "${name}" (this model does not support image input). Inform the user.`),
    ])
    // Rewind restores the delivered message's original attachments to this chat's composer.
    expect((yield* queue(chat.id, image.uri)).payload.files).toEqual(edited.payload.files)
    const neighbor = path.join(outside.path, "neighbor.png")
    yield* Effect.promise(() => fs.copyFile(file, neighbor))
    const pdf = path.join(outside.path, "other.pdf")
    yield* Effect.promise(() => fs.cp(path.join(import.meta.dir, "../fixtures/pdf/plain.pdf"), pdf))
    for (const uri of [
      pathToFileURL(file).href,
      pathToFileURL(neighbor).href,
      pathToFileURL(pdf).href,
      "data:image/png;base64,JVBERi0xLjQ=",
      "data:image/png;base64,dGV4dA==",
    ]) {
      expect((yield* queue(chat.id, uri).pipe(Effect.flip)).message).toBe(denied)
    }
  }).pipe(
    Effect.provide(
      Flag.testLayer([
        new Document({
          type: "document",
          info: new Info({ experimental: new ConfigExperimental.Info({ media_blob: true }) }),
        }),
      ]),
    ),
  ),
)

it.live("a PDF attached to a prompt is left to the read tool when the model can't take PDFs", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const inbox = yield* SessionInbox.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const file = path.join(location.directory, "VDR/teaser.pdf")
    yield* Effect.promise(() => fs.cp(path.join(import.meta.dir, "../fixtures/pdf/plain.pdf"), file))
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    const session = yield* sessions.create({ location })
    yield* sessions.prompt({
      sessionID: session.id,
      text: "Summarize @teaser.pdf",
      files: [{ uri: pathToFileURL(file).href, name: "teaser.pdf" }],
      resume: false,
    })
    // A PDF still needs a selected path.
    const inline = `data:application/pdf;base64,${Buffer.from("%PDF-1.4").toString("base64")}`
    for (const uri of [inline, `media:${"0".repeat(64)}`]) {
      const refused = yield* sessions
        .prompt({ sessionID: session.id, text: "Summarize", files: [{ uri, name: "inline.pdf" }], resume: false })
        .pipe(Effect.flip)
      expect(refused.message).toBe("Choose a file enabled in Project Settings.")
    }
    yield* inbox.promote(session.id, "input")
    const messages = toLLMMessages(yield* sessions.messages({ sessionID: session.id }), {
      id: Model.ID.make("model"),
      providerID: Provider.ID.make("provider"),
    })
    const sent = (input: string[]) =>
      SessionModelRequest.unsupportedParts(messages, { tools: true, input, output: ["text"] }).flatMap((message) =>
        message.role === "user" ? message.content : [],
      )
    const text = [TextPart.make("Summarize @teaser.pdf"), TextPart.make(`Attached file: ${file}`)]
    expect(sent(["text", "image"])).toEqual(text)
    expect(sent(["text", "pdf"])).toMatchObject([...text, { type: "media", filename: "teaser.pdf" }])

    // The read tool returns pages it found no text on as a PDF. The model has no other way to see those.
    const scan = Message.tool(
      ToolResultPart.make({
        id: "call_1",
        name: "read",
        result: {
          type: "content",
          value: [
            { type: "file", uri: "data:application/pdf;base64,JVBERg==", mime: "application/pdf", name: "scan.pdf" },
          ],
        },
      }),
    )
    expect(
      JSON.stringify(SessionModelRequest.unsupportedParts([scan], { tools: true, input: ["text"], output: ["text"] })),
    ).toContain("this model does not support pdf input")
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
      // Keep the existing xref offsets while replacing the text layer with an inline raster.
      const pdf = await fs.readFile(path.join(root, "VDR/plain.pdf"), "latin1")
      await fs.writeFile(
        path.join(root, "VDR/scan.pdf"),
        pdf.replace(/BT .* ET/, (s) => "BI /W 1 /H 1 /BPC 8 /CS /G ID X EI".padEnd(s.length)),
        "latin1",
      )
      await fs.writeFile(path.join(root, "VDR/mixed.pdf"), withImage(pdf), "latin1")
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
      expect(scan).toContain("Partial review of VDR/scan.pdf")
      expect(scan).toMatch(/\d+ bytes, modified \d{4}-/)
      expect(scan).toContain("No readable text on page 1")
      expect(scan).toContain("PDF attached for review")
      expect(yield* call("grep", { path: "VDR/scan.pdf", pattern: "PINEAPPLE" })).toContain("No readable text")
      // The page was attached, so the headline doesn't say that it is missing. An excerpt has no attachment.
      const headline = (input: unknown) =>
        selected.tools
          .execute({
            ...toolIdentity,
            sessionID: session.id,
            call: { type: "tool-call", name: "read", id: "headline", input },
          })
          .pipe(Effect.map((result) => result.metadata?.warning))
      expect(yield* headline({ path: "VDR/scan.pdf" })).toMatchObject({ minor: true })
      const cut = yield* headline({ path: "VDR/ranges/ranges.pdf", offset: 1 })
      expect(cut).toMatchObject({ summary: "Some content not read" })
      expect(cut).not.toHaveProperty("minor")
      const mixed = yield* call("read", { path: "VDR/mixed.pdf" })
      expect(mixed).toContain("Page 1: Q1")
      expect(mixed).toContain("application/pdf")
      expect(mixed).toContain("Images on page 1")
      for (const range of [{ offset: 1 }, { limit: 1 }]) {
        const excerpt = yield* call("read", { path: "VDR/mixed.pdf", ...range })
        expect(excerpt).toContain("Page 1: Q1")
        expect(excerpt).toContain("Images on page 1")
        expect(excerpt).not.toContain("application/pdf")
        expect(excerpt).not.toContain("PDF attached")
      }
      expect(yield* call("read", { path: "VDR/mixed.pdf", pages: "1" })).toContain("application/pdf")
      const unreadable = yield* call("read", { path: "VDR/scan.pdf", offset: 1, limit: 1 }).pipe(Effect.flip)
      expect(unreadable.message).toContain("No readable text")
      expect(yield* call("grep", { path: "VDR/mixed.pdf", pattern: "Q1" })).toContain(
        "Images, drawings or formatting not searched in VDR/mixed.pdf",
      )
      expect(yield* call("read", { path: "VDR/plain.pdf" })).not.toContain("application/pdf")
      const firstHit = yield* call("grep", { pattern: "PINEAPPLE", include: "*.{pdf,txt}", limit: 1 })
      expect(firstHit).toContain(jsonPath("VDR/note.txt"))
      expect(firstHit).toContain("Results are truncated")
      for (const name of ["read", "grep"]) {
        const result = yield* call(name, {
          path: "VDR/ranges/ranges.pdf",
          ...(name === "grep" ? { pattern: "PINEAPPLE" } : {}),
        })
        expect(result).toContain("No readable text on pages 1–10, 12")
        expect(result).toContain("Page 11: The secret word is PINEAPPLE")
        expect(result).toContain(name === "read" ? "Vector drawings on page 11" : "drawings or formatting not searched")
        if (name === "read") expect(result).toContain("application/pdf")
      }
      for (const [file, pattern, anchor] of cases) {
        const read = yield* call("read", { path: path.join(root, file) })
        expect(read).not.toContain(root)
        expect(read).toContain(file)
        expect(read).toContain(anchor)
        expect(read.toLowerCase()).toContain(pattern.toLowerCase())
        const found = yield* call("grep", { path: file, pattern, literal: true, caseSensitive: false })
        expect(found).toContain(jsonPath(file))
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
      expect(yield* call("grep", { pattern: "fresh,22", include: "live.csv" })).toContain(jsonPath("VDR/live.csv"))
      expect((yield* call("read", { path: "VDR/binary.csv" }).pipe(Effect.result))._tag).toBe("Failure")
      const restricted = yield* call("grep", { pattern: "restricted", include: "*.txt" })
      expect(restricted).not.toContain("restricted text")
      for (const file of ["VDR/locked.pdf", "VDR/large.pdf", "VDR/broken.xlsx", "VDR/macro.xlsm"]) {
        expect((yield* call("read", { path: file }).pipe(Effect.result))._tag).toBe("Failure")
        const found = yield* call("grep", { path: file, pattern: "untrusted" })
        expect(found).toContain("Unreviewed")
        if (file === "VDR/broken.xlsx" && process.env.OPENDILIGENCE_OFFICE_ENGINE)
          expect(found).toContain("damaged or unsupported")
        expect(found).not.toContain("untrusted fallback")
      }
    }
  }),
)

it.live("searching and listing say which selected files they could not reach", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const at = (file: string) => path.join(location.directory, file)
    yield* Effect.promise(() =>
      Promise.all(
        ["Reach/Open/a.txt", "Reach/Closed/b.txt", "Drive/c.txt"].map((file) => Bun.write(at(file), "clause")),
      ),
    )
    yield* projects.update({ projectID: project.id, selection: { folders: ["Drive", "Reach"], files: [] } })
    const lead = yield* sessions.create({ location })
    const selected = yield* context.select(lead.id)
    const call = (name: string, input: unknown) =>
      selected.tools
        .execute({ ...toolIdentity, sessionID: lead.id, call: { type: "tool-call", name, id: name, input } })
        .pipe(Effect.map((result) => JSON.stringify(result.content)))
    const search = (input: { path?: string; fresh?: boolean } = {}) => call("grep", { pattern: "clause", ...input })
    const list = (input: { path?: string; pattern?: string; limit?: number; fresh?: boolean } = {}) =>
      call("glob", { pattern: "**/*.txt", ...input })
    const complete = yield* search()
    expect(complete).toContain("Found 3 matches")
    const listed = yield* list()
    expect(listed).toContain("c.txt")
    const root = yield* call("read", { path: "." })
    expect(root).toContain("entries 1-2")
    expect(complete + listed + root).not.toMatch(/Unreviewed|Partial/)

    // Compare directory filters to ripgrep itself, including a hidden path and a Unicode filename.
    yield* Effect.promise(() => Bun.write(at("Reach/.hidden/財務.csv"), "marker"))
    const rg = Bun.which("rg")
    if (rg) {
      for (const pattern of [
        "**/*.txt",
        "*.csv",
        "Reach/**/*.txt",
        "Closed/*.txt",
        "!**/Closed/**",
        "**/財?.csv",
        "*.{txt,csv}",
      ]) {
        const native = yield* Effect.promise(async () => {
          const proc = Bun.spawn(
            [
              rg,
              "--no-config",
              "--files",
              "--hidden",
              "--glob=" + pattern,
              "--glob=!**/.git/**",
              "--",
              "./Reach",
              "./Drive",
            ],
            { cwd: location.directory },
          )
          const paths = await new Response(proc.stdout).text()
          expect(await proc.exited).toBeLessThan(2)
          return paths
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
            .map((file) => path.normalize(file))
            .sort()
        })
        const paths = Effect.fnUntraced(function* (name: string, input: Record<string, unknown>) {
          const result = yield* selected.tools.execute({
            ...toolIdentity,
            sessionID: lead.id,
            call: { type: "tool-call", name, id: name, input },
          })
          return name === "glob"
            ? (result.output as FileSystem.Entry[]).map((item) => String(item.path)).sort()
            : (result.output as FileSystem.Match[]).map((item) => String(item.entry.path)).sort()
        })
        expect(yield* paths("glob", { pattern, hidden: true }), pattern).toEqual(native)
        expect(yield* paths("grep", { pattern: "clause|marker", include: pattern }), pattern).toEqual(native)
      }
    }
    expect((yield* list({ pattern: "[" }).pipe(Effect.flip)).message).toContain("Invalid glob")
    expect((yield* call("grep", { pattern: "clause", include: "[" }).pipe(Effect.flip)).message).toContain(
      "Invalid glob",
    )

    // As when a network drive goes offline.
    yield* Effect.promise(() => fs.rename(at("Drive"), at("Offline")))
    const offline = yield* search({ fresh: true })
    expect(offline).toContain("Found 2 matches")
    expect(offline).toContain("Unreviewed Drive: It changed, became unavailable or was removed from the deal.")
    expect(yield* search({ path: "Drive" })).toContain(
      "Unreviewed Drive: It changed, became unavailable or was removed from the deal.",
    )
    const remaining = yield* list({ fresh: true })
    expect(remaining).toContain("b.txt")
    expect(remaining).toContain("Unreviewed Drive: It changed, became unavailable or was removed from the deal.")
    expect(yield* list({ path: "Drive" })).toContain(
      "Unreviewed Drive: It changed, became unavailable or was removed from the deal.",
    )
    const reachable = yield* call("read", { path: "." })
    expect(reachable).toContain("Reach")
    expect(reachable).toContain("Unreviewed Drive: It changed, became unavailable or was removed from the deal.")
    expect((yield* call("read", { path: "Drive" }).pipe(Effect.flip)).message).toContain(
      "Unreviewed Drive: It changed, became unavailable or was removed from the deal.",
    )
    yield* Effect.promise(() => fs.rename(at("Offline"), at("Drive")))

    // Selected files that are gone are all named.
    const gone = Array.from({ length: 12 }, (_, index) => `gone-${index}.txt`)
    yield* projects.update({ projectID: project.id, selection: { folders: ["Drive", "Reach"], files: gone } })
    const lost = yield* list({ fresh: true })
    const top = yield* call("read", { path: "." })
    for (const file of gone) {
      expect(lost).toContain(`Unreviewed ${file}: It changed, became unavailable or was removed from the deal.`)
      expect(top).toContain(`Unreviewed ${file}: It changed, became unavailable or was removed from the deal.`)
    }

    yield* Effect.acquireRelease(
      Effect.promise(() => fs.chmod(at("Reach/Closed"), 0)),
      () => Effect.promise(() => fs.chmod(at("Reach/Closed"), 0o700)),
    )
    const opened = yield* Effect.tryPromise(() => fs.readdir(at("Reach/Closed"))).pipe(Effect.option)
    // Windows and root can open the folder anyway.
    if (opened._tag === "Some") return
    const partial = yield* search({ fresh: true })
    expect(partial).toContain("Found 2 matches")
    // A closed folder can have any number of files, so the headline gives no number.
    const headline = yield* selected.tools
      .execute({
        ...toolIdentity,
        sessionID: lead.id,
        call: { type: "tool-call", name: "grep", id: "headline", input: { pattern: "clause", fresh: true } },
      })
      .pipe(Effect.map((result) => result.metadata?.warning))
    expect(headline).toMatchObject({ summary: "Some files not searched" })
    expect(partial).toContain("Unreviewed Reach/Closed: It could not be read.")
    const open = yield* list({ fresh: true })
    expect(open).toContain("a.txt")
    expect(open).toContain("Unreviewed Reach/Closed: It could not be read.")
    // Also when the list stops before its end.
    expect(yield* list({ limit: 1, fresh: true })).toContain("Unreviewed Reach/Closed: It could not be read.")
    yield* Effect.promise(() => fs.chmod(at("Reach/Open/a.txt"), 0))
    expect(yield* search({ fresh: true })).toContain("Unreviewed Reach/Closed, Reach/Open/a.txt: It could not be read.")
    yield* Effect.promise(() => fs.chmod(at("Reach/Open/a.txt"), 0o600))
    expect((yield* call("read", { path: "Reach/Closed" }).pipe(Effect.flip)).message).toContain("Reach/Closed")
  }),
)

it.live("manual refresh prepares changed documents and selection removal clears saved text", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const location = yield* Location.Service
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const store = yield* SavedText.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const folder = path.join(location.directory, "RefreshFixture")
    const file = path.join(folder, "one.pdf")
    yield* Effect.promise(() => fs.mkdir(folder, { recursive: true }))
    const bytes = yield* Effect.promise(() => fs.readFile(new URL("../fixtures/pdf/plain.pdf", import.meta.url)))
    yield* Effect.promise(() => fs.writeFile(file, bytes))
    const csv = path.join(folder, "data.csv")
    yield* Effect.promise(() => fs.writeFile(csv, "warm text"))
    const events = yield* Queue.unbounded<{ phase: string; sequence: number; lastSuccessfulAt?: number }>()
    yield* bus.subscribe(Event.Preparation).pipe(
      Stream.filter(({ data }) => data.projectID === project.id),
      Stream.runForEach(({ data }) => Queue.offer(events, data)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const wait = (phase: string, after: number) =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events)
          if (event.phase === phase && event.sequence > after) return event
        }
      }).pipe(Effect.timeout("15 seconds"))
    yield* projects.update({ projectID: project.id, selection: { folders: ["RefreshFixture"], files: [] } })
    const first = yield* wait("finished", 0)
    expect(first.lastSuccessfulAt).toBeDefined()
    const scope = yield* Diligence.current(db, project.id, location.directory)
    const old = Inventory.get(scope)?.stamps.get("RefreshFixture/one.pdf")
    expect(old).toBeDefined()
    const csvVersion = Environment.stampOf(yield* Effect.promise(() => fs.stat(csv, { bigint: true })))
    Inventory.credit(scope, Inventory.get(scope), "RefreshFixture/data.csv", csvVersion)
    yield* Effect.promise(() => fs.appendFile(file, "\n"))
    expect(ReadAhead.refresh(project.id)).toBe(true)
    const second = yield* wait("finished", first.sequence)
    expect(second.lastSuccessfulAt).toBeDefined()
    expect(second.lastSuccessfulAt!).toBeGreaterThanOrEqual(first.lastSuccessfulAt!)
    const next = Inventory.get(scope)?.stamps.get("RefreshFixture/one.pdf")
    expect(next).toBeDefined()
    expect(next).not.toBe(old)
    expect(Inventory.get(scope)?.stamps.get("RefreshFixture/data.csv")).toBe(csvVersion)
    yield* Effect.promise(() => fs.appendFile(csv, " changed"))
    expect(ReadAhead.refresh(project.id)).toBe(true)
    const third = yield* wait("finished", second.sequence)
    expect(Inventory.get(scope)?.stamps.has("RefreshFixture/data.csv")).toBe(false)
    const rootFile = path.join(location.directory, "root-refresh.pdf")
    yield* Effect.promise(() => fs.writeFile(rootFile, bytes))
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: ["root-refresh.pdf"] } })
    const selected = yield* wait("finished", third.sequence)
    expect(selected.lastSuccessfulAt).toBeDefined()
    yield* Effect.promise(() => fs.rename(rootFile, rootFile + ".moved"))
    expect(ReadAhead.refresh(project.id)).toBe(true)
    const incomplete = yield* wait("finished", selected.sequence)
    expect(incomplete.lastSuccessfulAt).toBe(selected.lastSuccessfulAt)
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: [] } })
    const removal = yield* wait("listing", incomplete.sequence)
    expect(removal.lastSuccessfulAt).toBe(selected.lastSuccessfulAt)
    yield* wait("closed", removal.sequence)
    const removed = yield* Diligence.current(db, project.id, location.directory)
    expect(Inventory.get(removed)?.listing.files ?? []).toEqual([])
    expect(yield* Documents.cached({ store, deal: project.id }, AbsolutePath.make(file), next!)).toBeUndefined()
  }),
)

it.live("closing a deal stops an in-flight preparation from saving its text", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const location = yield* Location.Service
    const store = yield* SavedText.Service
    const bus = yield* Bus.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const folder = path.join(location.directory, "HeldRefresh")
    const file = path.join(folder, "held-refresh.pdf")
    yield* Effect.promise(() => fs.mkdir(folder, { recursive: true }))
    yield* Effect.promise(() => fs.copyFile(new URL("../fixtures/pdf/plain.pdf", import.meta.url), file))
    const version = Environment.stampOf(yield* Effect.promise(() => fs.stat(file, { bigint: true })))
    const closed = yield* Deferred.make<void>()
    yield* bus.subscribe(Event.Preparation).pipe(
      Stream.filter(({ data }) => data.projectID === project.id && data.phase === "closed"),
      Stream.runForEach(() => Deferred.succeed(closed, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* projects.update({ projectID: project.id, selection: { folders: ["HeldRefresh"], files: [] } })
    yield* Deferred.await(heldPreparation).pipe(Effect.timeout("15 seconds"))
    yield* ReadAhead.deactivate(project.id)
    yield* store.remove(project.id)
    yield* Deferred.succeed(releasePreparation, undefined)
    yield* Deferred.await(closed).pipe(Effect.timeout("15 seconds"))
    expect(ReadAhead.refresh(project.id)).toBe(false)
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: [] } })
    const settled = yield* Deferred.make<void>()
    yield* bus.subscribe(Event.Preparation).pipe(
      Stream.filter(({ data }) => data.projectID === project.id && data.phase === "closed"),
      Stream.runForEach(() => Deferred.succeed(settled, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    )
    ReadAhead.reopen(project.id)
    yield* Deferred.await(settled).pipe(Effect.timeout("15 seconds"))
    expect(yield* Documents.cached({ store, deal: project.id }, AbsolutePath.make(file), version)).toBeUndefined()
  }),
)

it.live("a search saves the text of text files only on a slow drive, and finds the same in it", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    const global = yield* Global.Service
    const saved = yield* SavedText.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const at = (name: string) => path.join(location.directory, "Share", name)
    const long = "x".repeat(3_000)
    const files = {
      // As Excel saves CSV files: with a byte order mark, in the Windows character set, or as UTF-16.
      "a.csv": Buffer.from("\uFEFFclause,1\r\nother\r\nlast clause"),
      "b.csv": Buffer.from("caf\xe9 clause\r\n", "latin1"),
      "c.txt": Buffer.from("\uFEFFfirst\r\nclause \u20ac\r\n", "utf16le"),
      "d.txt": Buffer.from(`${long}clause${long}clause\n\nclause\n`),
      "e.txt": Buffer.from("clause\n\0\0clause\n"),
      "f.md": Buffer.from(""),
    }
    yield* Effect.forEach(Object.entries(files), ([name, bytes]) => Effect.promise(() => Bun.write(at(name), bytes)))
    yield* projects.update({ projectID: project.id, selection: { folders: ["Share"], files: [] } })
    const lead = yield* sessions.create({ location })
    const selected = yield* context.select(lead.id)
    const search = (pattern: string, slow = true, fresh = false) =>
      selected.tools
        .execute({
          ...toolIdentity,
          sessionID: lead.id,
          call: { type: "tool-call", name: "grep", id: "grep", input: { pattern, fresh } },
        })
        .pipe(
          Effect.provideService(Documents.SlowStart, slow ? 0 : Number.POSITIVE_INFINITY),
          Effect.map((result) =>
            (result.output as FileSystem.Match[])
              // Saved text always ends with a line break.
              .map((match) => ({ ...match, text: match.text.replace(/\n$/, "") }))
              .toSorted((a, b) => a.entry.path.localeCompare(b.entry.path) || a.line - b.line),
          ),
        )
    // The app creates its text database on first use.
    yield* saved.has(at("a.csv"), ["none"])
    const stored = () =>
      savedFiles(global.data)
        .filter((row) => row.file.startsWith(at("")))
        .map((row) => path.basename(row.file))

    const patterns = ["clause", "^clause", "clause$", "^$", "caf.*clause"]
    const direct = yield* Effect.forEach(patterns, (pattern) => search(pattern, false))
    expect(direct[0]!.map((match) => path.basename(match.entry.path))).toEqual([
      "a.csv",
      "a.csv",
      "b.csv",
      "c.txt",
      "d.txt",
      "d.txt",
      "e.txt",
      "e.txt",
    ])
    expect(stored()).toEqual([])
    // Once while the files are saved, and once from the saved text.
    for (const _ of [1, 2]) expect(yield* Effect.forEach(patterns, (pattern) => search(pattern))).toEqual(direct)
    // One with zero bytes is not text. ripgrep reads it each time.
    expect(stored()).toEqual(Object.keys(files).filter((name) => name !== "e.txt"))

    // The second search didn't read the files again.
    const [row] = savedFiles(global.data).filter((row) => row.file === at("b.csv"))
    yield* saved.set({
      deal: project.id,
      file: at("b.csv"),
      stamp: row!.stamp,
      text: {
        labels: Buffer.alloc(0),
        values: Buffer.from("needle\n"),
        warnings: [],
        visual: [],
        dated: false,
      },
      removals: saved.removals(project.id),
    })
    expect(yield* search("needle")).toMatchObject([{ entry: { path: path.normalize("Share/b.csv") }, line: 1 }])

    const scope = yield* Diligence.current((yield* Database.Service).db, project.id, location.project.directory)
    const listing = yield* Effect.promise((signal) => Diligence.list(scope, signal))
    const info = yield* Effect.promise(() => fs.stat(at("b.csv"), { bigint: true }))
    Inventory.record(scope, {
      listing,
      stamps: new Map([["Share/b.csv", Environment.stampOf(info)]]),
      refreshedAt: Date.now(),
    })
    const copied = () =>
      selected.tools.execute({
        ...toolIdentity,
        sessionID: lead.id,
        call: { type: "tool-call", name: "grep", id: "grep", input: { pattern: "needle", include: "b.csv" } },
      })
    expect((yield* copied()).output).toMatchObject([{ entry: { path: path.normalize("Share/b.csv") } }])
    yield* Effect.promise(() => fs.rename(at("b.csv"), at("b-away.csv")))
    expect((yield* copied()).output).toMatchObject([{ entry: { path: path.normalize("Share/b.csv") } }])
    yield* Effect.promise(() => fs.rename(at("b-away.csv"), at("b.csv")))
    Inventory.remove(scope)

    // A changed file is read again, and a deleted one is not found.
    yield* Effect.promise(() => Bun.write(at("b.csv"), "changed clause"))
    yield* Effect.promise(() => fs.rm(at("a.csv")))
    expect(yield* search("needle", true, true)).toEqual([])
    expect(yield* search("changed|last", true, true)).toMatchObject([
      { entry: { path: path.normalize("Share/b.csv") }, line: 1 },
    ])

    // Neither is one that the project may no longer use.
    yield* Effect.promise(() => Bun.write(path.join(location.directory, "Kept/g.txt"), "clause"))
    yield* projects.update({ projectID: project.id, selection: { folders: ["Kept"], files: [] } })
    const next = yield* sessions.create({ location })
    const kept = yield* context.select(next.id)
    const rest = yield* kept.tools
      .execute({
        ...toolIdentity,
        sessionID: next.id,
        call: { type: "tool-call", name: "grep", id: "grep", input: { pattern: "clause" } },
      })
      .pipe(Effect.provideService(Documents.SlowStart, 0))
    expect(rest.output).toMatchObject([{ entry: { path: path.normalize("Kept/g.txt") } }])

    yield* saved.remove(project.id)
    expect(stored()).toEqual([])
  }),
)

it.live("a search looks at every file, shares the results between them and says what it could not search", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const pdf = yield* Effect.promise(() =>
      fs.readFile(path.join(import.meta.dir, "../fixtures/pdf/plain.pdf"), "latin1"),
    )
    yield* Effect.forEach(
      Object.entries({
        "a.csv": "Change of Control,1\r\n".repeat(150),
        "terms.txt": "The Company\u2019s change\u00a0of control\r\n",
        // As an Outlook email stores its text.
        "mail.msg": Buffer.concat([
          Buffer.from("d0cf11e0a1b11ae10000", "hex"),
          Buffer.from("change of control", "utf16le"),
        ]),
        "scan.jpg": Buffer.from("ffd8ffe000104a464946000101", "hex"),
        "notes.other": "change of control",
        "plain.pdf": Buffer.from(pdf, "latin1"),
        "mixed.pdf": Buffer.from(withImage(pdf), "latin1"),
        "blank.pdf": Buffer.from(
          pdf.replace(/BT .* ET/, (s) => " ".repeat(s.length)),
          "latin1",
        ),
        "wide.dat": Buffer.from("\uFEFFchange of control", "utf16le"),
      }),
      ([name, content]) => Effect.promise(() => Bun.write(path.join(location.directory, "Search", name), content)),
    )
    yield* projects.update({ projectID: project.id, selection: { folders: ["Search"], files: [] } })
    const lead = yield* sessions.create({ location })
    const selected = yield* context.select(lead.id)
    const search = Effect.fnUntraced(function* (input: Record<string, unknown>) {
      const result = yield* selected.tools.execute({
        ...toolIdentity,
        sessionID: lead.id,
        call: { type: "tool-call", name: "grep", id: "grep", input },
      })
      const matches = result.output as FileSystem.Match[]
      return {
        content: result.content!.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        files: Object.fromEntries(
          [...Map.groupBy(matches, (match) => path.basename(match.entry.path))].map(([file, found]) => [
            file,
            found.length,
          ]),
        ),
      }
    })

    // The long list doesn't use up the results, and all files are searched.
    const all = yield* search({ pattern: "change of control" })
    expect(all.files).toEqual({ "a.csv": 97, "notes.other": 1, "terms.txt": 1, "wide.dat": 1 })
    expect(all.content).toContain(`More matches in ${path.normalize("Search/a.csv")}.`)
    expect(all.content).toContain(".msg (Search/mail.msg), .jpg (Search/scan.jpg)")
    expect(all.content).toStartWith("Unreviewed Search/blank.pdf: No readable text. No readable text on page 1")
    expect(all.content).toContain("Images, drawings or formatting not searched in Search/mixed.pdf.")
    expect(all.content).not.toContain("Partial review")
    // One file can use all of them.
    expect((yield* search({ pattern: "change of control", path: "Search/a.csv" })).files).toEqual({ "a.csv": 100 })
    expect((yield* search({ pattern: "change of control", limit: 2 })).content).toContain(
      `Matches not shown: ${path.normalize("Search/terms.txt")}, ${path.normalize("Search/wide.dat")}.`,
    )

    expect((yield* search({ pattern: "Company's Change of control$" })).files).toEqual({ "terms.txt": 1 })
    expect((yield* search({ pattern: "change of control", caseSensitive: true })).files).toEqual({
      "notes.other": 1,
      "terms.txt": 1,
      "wide.dat": 1,
    })
    expect((yield* search({ pattern: "pineapple" })).files).toEqual({ "plain.pdf": 1 })
    expect((yield* search({ pattern: "Company\\n" }).pipe(Effect.flip)).message).toContain("one line at a time")
  }),
)

it.live("a search covers every file of a large deal, whose documents were read when it was opened", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    const global = yield* Global.Service
    const saved = yield* SavedText.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const file = (name: string) => path.join(location.directory, "Large", name)
    const pdf = path.join(import.meta.dir, "../fixtures/pdf/plain.pdf")
    yield* Effect.promise(async () => {
      await fs.mkdir(file(""), { recursive: true })
      await Promise.all(["a.pdf", "b.pdf"].map((name) => fs.copyFile(pdf, file(name))))
      // More files than a search used to look at.
      for (let i = 0; i < 2_100; i += 100)
        await Promise.all(Array.from({ length: 100 }, (_, n) => fs.writeFile(file(`${i + n}.txt`), `clause ${i + n}.`)))
    })
    const stored = async () => savedFiles(global.data).filter((row) => row.file.startsWith(file("")))
    const texts = Effect.promise(stored).pipe(Effect.map((rows) => rows.map((row) => row.file)))
    // The app creates its text database on first use. Until that is done, there is no table to look at.
    yield* saved.has(pdf, ["none"])
    yield* projects.update({ projectID: project.id, selection: { folders: ["Large"], files: [] } })
    // Nothing was asked yet: opening or selecting is enough.
    yield* texts.pipe(
      Effect.repeat({ until: (files) => files.length === 2, schedule: Schedule.spaced("10 millis") }),
      Effect.timeout("10 seconds"),
    )
    const reads = documentReads.length

    const lead = yield* sessions.create({ location })
    const selected = yield* context.select(lead.id)
    const steps: Tool.Metadata[] = []
    const call = (input: { pattern: string; include?: string }) =>
      selected.tools.execute({
        ...toolIdentity,
        sessionID: lead.id,
        progress: (metadata) => Effect.sync(() => steps.push(metadata)),
        call: { type: "tool-call", name: "grep", id: "grep", input },
      })
    // Every look at this clock is a second later, so each step of the search is worth reporting.
    const clock = yield* Clock.Clock
    const time = { seconds: 0 }
    const later = () => clock.currentTimeMillisUnsafe() + ++time.seconds * 1_000
    const found = yield* call({ pattern: "^clause (0|999|2099)\\.$|PINEAPPLE" }).pipe(
      Effect.provideService(Clock.Clock, {
        sleep: (duration) => clock.sleep(duration),
        currentTimeMillisUnsafe: later,
        currentTimeMillis: Effect.sync(later),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
      }),
    )
    const matches = (type: string) =>
      (found.output as FileSystem.Match[])
        .filter((match) => match.entry.path.endsWith(type))
        .map((match) => `${match.entry.path}:${match.line}: ${match.text.trimEnd()}`)
        .toSorted()
    expect(matches(".txt")).toEqual(
      [0, 2099, 999].map((number) => `${path.join("Large", number + ".txt")}:1: clause ${number}.`),
    )
    expect(JSON.stringify(found.content)).not.toContain("Partial")
    const total = 2_102
    expect(steps.length).toBeGreaterThan(1)
    expect(steps.at(-1)).toEqual({ searched: total, total })
    expect(steps.map((step) => Number(step.searched))).toEqual(
      steps.map((step) => Number(step.searched)).toSorted((a, b) => a - b),
    )

    expect(matches(".pdf")).toEqual(
      ["a.pdf", "b.pdf"].map((name) => `${path.join("Large", name)}:1: Page 1: The secret word is PINEAPPLE`),
    )
    expect(documentReads.length).toBe(reads)

    // A file that goes away meanwhile is named, and the others are still searched.
    yield* Effect.promise(() => fs.copyFile(pdf, file("vanishing.pdf")))
    const rest = yield* call({ pattern: "PINEAPPLE", include: "*.pdf" })
    expect(rest.output).toHaveLength(2)
    expect(JSON.stringify(rest.content)).toContain("Unreviewed Large/vanishing.pdf")

    // Documents are searched together. Each match still names its own file and line.
    const rows = yield* Effect.promise(stored)
    yield* Effect.forEach(
      [
        ["a.pdf", "Cell 1\nCell 2\nCell 3\n", "Date\nother\nneedle in a\n"],
        ["b.pdf", "Cell 1\nCell 2\n", "needle in b\nneedle, too\n"],
      ] as const,
      ([name, labels, values]) =>
        saved.set({
          deal: project.id,
          file: file(name),
          stamp: rows.find((row) => row.file === file(name))!.stamp,
          text: { labels: Buffer.from(labels), values: Buffer.from(values), warnings: [], visual: [], dated: false },
          removals: saved.removals(project.id),
        }),
    )
    expect((yield* call({ pattern: "^needle", include: "*.pdf" })).output).toMatchObject([
      { entry: { path: path.normalize("Large/a.pdf") }, line: 3, text: "Cell 3: needle in a" },
      { entry: { path: path.normalize("Large/b.pdf") }, line: 1, text: "Cell 1: needle in b" },
      { entry: { path: path.normalize("Large/b.pdf") }, line: 2, text: "Cell 2: needle, too" },
    ])

    yield* saved.remove(project.id)
    expect(yield* texts).toEqual([])
  }),
)

it.live("removing or deleting a file also deletes its saved text, but not while its drive is away", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const location = yield* Location.Service
    const global = yield* Global.Service
    const saved = yield* SavedText.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const root = location.directory
    const names = ["Cabinet/a.pdf", "Cabinet/b.pdf", "Shelf/k.pdf", "loose.pdf"]
    const late = "Shelf/late.pdf"
    const pdf = path.join(import.meta.dir, "../fixtures/pdf/plain.pdf")
    yield* Effect.promise(async () => {
      await Promise.all(["Cabinet", "Shelf"].map((name) => fs.mkdir(path.join(root, name))))
      await Promise.all(names.map((name) => fs.copyFile(pdf, path.join(root, name))))
    })
    const select = (folders: string[], files: string[] = []) =>
      projects.update({ projectID: project.id, selection: { folders, files } })
    const stored = () =>
      savedFiles(global.data)
        .map((row) => path.relative(root, row.file).split(path.sep).join("/"))
        .filter((name) => [...names, late].includes(name))
    const until = (expected: string[]) =>
      Effect.sync(stored).pipe(
        Effect.repeat({
          until: (found) => Bun.deepEquals(found, expected.toSorted()),
          schedule: Schedule.spaced("10 millis"),
        }),
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => expect(stored()).toEqual(expected.toSorted())),
      )
    yield* saved.has(path.join(root, "loose.pdf"), ["none"])
    yield* select(["Cabinet", "Shelf"], ["loose.pdf"])
    yield* until(names)

    // Deleted from the folder. The app notices when it reads the deal again. It then lists the deal, and Windows
    // refuses to rename a folder meanwhile: the text of a new file is only saved after that.
    yield* Effect.promise(async () => {
      await fs.rm(path.join(root, "Cabinet/b.pdf"))
      await fs.copyFile(pdf, path.join(root, late))
    })
    yield* select(["Cabinet", "Shelf"], ["loose.pdf", "another.pdf"])
    yield* until(["Cabinet/a.pdf", "Shelf/k.pdf", late, "loose.pdf"])

    // A drive that is away: its folder is missing, or an empty one is in its place.
    const away = root + "-away"
    yield* Effect.promise(() => fs.rename(root, away))
    const bus = yield* Bus.Service
    const events = yield* Queue.unbounded<{ phase: string }>()
    yield* bus.subscribe(Event.Preparation).pipe(
      Stream.filter(({ data }) => data.projectID === project.id),
      Stream.runForEach(({ data }) => Queue.offer(events, data)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const looked = Effect.gen(function* () {
      while ((yield* Queue.take(events)).phase !== "listing") {}
      while (true) {
        const phase = (yield* Queue.take(events)).phase
        if (phase === "finished" || phase === "closed") return
      }
    }).pipe(Effect.timeout("10 seconds"))
    yield* select(["Cabinet", "Shelf"], ["loose.pdf"])
    yield* looked
    yield* Effect.promise(() => fs.mkdir(root))
    yield* select(["Cabinet", "Shelf"], ["loose.pdf", "another.pdf"])
    yield* looked
    expect(stored()).toEqual(["Cabinet/a.pdf", "Shelf/k.pdf", late, "loose.pdf"])
    yield* Effect.promise(async () => {
      await fs.rmdir(root)
      await fs.rename(away, root)
    })

    // Removed from the deal. The text is gone when the change is saved.
    expect((yield* select(["Shelf"])).experimental?.notice).toBeUndefined()
    expect(stored()).toEqual(["Shelf/k.pdf", late])

    // If the text can't be deleted, the user is told.
    const file = path.join(global.data, `opendiligence-text-${Installation.current()!.id}.db`)
    const release = yield* Effect.promise(() => {
      const db = new SQLite(file)
      db.run("CREATE TRIGGER refuse BEFORE DELETE ON document_text BEGIN SELECT RAISE(ABORT, 'refused'); END")
      db.close()
      return keepDatabase(file)
    })
    expect((yield* select([])).experimental?.notice).toContain("text saved from removed files could not be deleted")
    yield* Effect.promise(release)
    expect((yield* select([], ["another.pdf"])).experimental?.notice).toBeUndefined()
    expect(stored()).toEqual([])
  }),
)

const runtime = process.env.OPENDILIGENCE_CALC_DIR
const calc = runtime ? it.live : it.live.skip
const vba = runtime && process.env.OPENDILIGENCE_OFFICE_ENGINE ? it.live : it.live.skip

const loan = Effect.fnUntraced(function* (runtime: string) {
  const projects = yield* Project.Service
  const location = yield* Location.Service
  yield* Plugin.awaitActivation
  const project = yield* projects.resolve(location.directory)
  const source = "Loan.xlsm"
  const file = path.join(location.directory, source)
  // Only the test's own short solver. No downloaded macro workbook enters this test.
  const tmp = (yield* tmpdirScoped()).path
  const bytes = yield* Effect.promise(async () => {
    const manifest = await Bun.file(path.join(runtime, "manifest.json")).json()
    const fixture = path.join(import.meta.dir, "../fixtures/xlsx/loan.py")
    const proc = Bun.spawn([path.join(runtime, manifest.python), "-I", "-S", "-B", fixture, runtime], {
      cwd: tmp,
      env: {
        HOME: tmp,
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
        USERPROFILE: tmp,
        SystemRoot: process.env.SystemRoot,
        LD_LIBRARY_PATH: path.join(runtime, manifest.program),
      },
      stderr: "inherit",
    })
    expect(await proc.exited).toBe(0)
    const book = await Bun.file(path.join(tmp, source)).bytes()
    await Bun.write(file, book)
    return book
  })
  const select = (files: string[]) => projects.update({ projectID: project.id, selection: { files, folders: [] } })
  yield* select([source])
  return { location, source, file, bytes, select }
})

vba("read shows original VBA across modules and pages without granting execution", () =>
  Effect.gen(function* () {
    const { location, source, file, bytes, select } = yield* loan(runtime!)
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const forms = yield* Form.Service
    const store = yield* KV.Service
    const lead = yield* sessions.create({ location })
    const selected = yield* context.select(lead.id)
    const read = (input: Documents.PageInput = {}) =>
      selected.tools
        .execute({
          ...toolIdentity,
          sessionID: lead.id,
          call: { type: "tool-call", id: "read", name: "read", input: { path: source, ...input } },
        })
        .pipe(
          Effect.map((result) => {
            if (input.vba) expect(result.metadata?.warning).toBeUndefined()
            return result.content[0]?.type === "text" ? result.content[0].text : ""
          }),
        )
    const cells = yield* read()
    expect(cells).toContain("Loan!B4: 350")
    expect(cells).not.toContain("SizeLoan")
    const first = yield* read({ vba: "*", limit: 1 })
    expect(first).toContain("Original workbook VBA")
    expect(first).toContain("VBA modules: Finance, Report")
    expect(first).toContain("Continue reading with offset: 2")
    const rest = yield* read({ vba: "*", offset: 2 })
    expect(rest).toContain('VBA Finance L1: Attribute VB_Name = "Finance"')
    expect(rest).toContain("VBA Report L4:     Call Finance.SizeLoan")
    const routine = yield* read({ vba: "Finance" })
    expect(routine).toContain('Range("B4").Value = Range("B5").Value')
    expect(routine).not.toContain("Call Finance.SizeLoan")
    expect((yield* read({ vba: "Absent" }).pipe(Effect.flip)).message).toContain("VBA module not found")
    expect(yield* read()).not.toContain("SizeLoan")
    expect(yield* forms.list({ sessionID: lead.id })).toEqual([])
    expect(yield* KV.scanAll(store, "calc.session." + lead.id + ":")).toEqual([])
    expect(yield* Effect.promise(() => Bun.file(file).bytes())).toEqual(bytes)
    const fixtures = path.join(import.meta.dir, "../fixtures/office")
    yield* Effect.promise(() => fs.copyFile(path.join(fixtures, "circular.xlsx"), file))
    expect((yield* read({ vba: "*" }).pipe(Effect.flip)).message).toContain("No VBA project found")
    // The macro-enabled fixture has a deliberately invalid 27-byte VBA project.
    yield* Effect.promise(() => fs.copyFile(path.join(fixtures, "circular.xlsm"), file))
    expect((yield* read({ vba: "*" }).pipe(Effect.flip)).message).toContain("VBA source unavailable")
    yield* Effect.promise(() => Bun.write(file, bytes))
    yield* select([])
    expect((yield* read({ vba: "*" }).pipe(Effect.flip)).message).toContain("removed from the deal")
  }),
)

calc("only a human can enable embedded routines for this workbook version and conversation", () =>
  Effect.gen(function* () {
    const { location, source, file, bytes, select } = yield* loan(runtime!)
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const forms = yield* Form.Service
    const chat = Effect.gen(function* () {
      const lead = yield* sessions.create({ location })
      const selected = yield* context.select(lead.id)
      const run = (args = {}) =>
        selected.tools
          .execute({
            ...toolIdentity,
            sessionID: lead.id,
            call: {
              type: "tool-call",
              id: "calc",
              name: "financial_model",
              input: { source, outputs: ["Loan!B4", "Loan!D16"], ...args },
            },
          })
          .pipe(
            Effect.map((result) => {
              const item = result.content[0]
              if (item?.type !== "text") throw new Error("Expected Calc results")
              expect(result.metadata?.warning).toMatchObject({ summary: "Macro-dependent values unverified" })
              return JSON.parse(item.text)
            }),
          )
      const solve = run({ macro: "Finance.SizeLoan", allowMacros: true })
      const decide = Effect.fnUntraced(function* (macros: "allow" | "deny") {
        const fiber = yield* solve.pipe(Effect.forkScoped)
        const [form] = yield* forms.list({ sessionID: lead.id }).pipe(
          Effect.filterOrFail((list) => list.length > 0 || !!fiber.pollUnsafe()),
          Effect.retry(Schedule.spaced("10 millis")),
        )
        expect(form?.metadata?.kind).toBe("workbook-macros")
        expect(form!.fields[0].description).toContain("run code on your computer")
        expect(form!.fields[0].description).toContain(source)
        expect(yield* forms.reply({ id: form!.id, answer: { macros: "always" } }).pipe(Effect.flip)).toBeInstanceOf(
          Form.InvalidAnswerError,
        )
        expect(fiber.pollUnsafe()).toBeUndefined()
        yield* forms.reply({ id: form!.id, answer: { macros } })
        return yield* Fiber.join(fiber)
      })
      return { run, solve, decide }
    })
    const lead = yield* chat
    expect((yield* lead.run()).outputs[0].value).toBe(350)
    const solved = yield* lead.decide("allow")
    // Independent closed form for debt amortized over the five cash flows, including the tax shield.
    const expected = [110, 120, 130, 140, 150].reduce(
      (total, cash, i) => total + cash / 1.3 / (1.075 - (0.25 * 0.075) / 1.3) ** (i + 1),
      0,
    )
    expect(solved.outputs[0].value).toBeCloseTo(expected, 6)
    expect(solved.outputs[1].value).toBeCloseTo(0, 6)
    expect(solved.warnings.join(" ")).toContain("unverified")
    expect((yield* lead.run()).outputs[0].value).toBeCloseTo(expected, 6)
    expect((yield* lead.run({ macro: "Finance.Missing" })).macro.status).toBe("failed")
    const other = yield* chat
    expect((yield* other.decide("deny")).outputs[0].value).toBe(350)
    expect((yield* other.solve).warnings.join(" ")).toContain("declined")
    expect((yield* lead.run()).outputs[0].value).toBe(350)
    expect((yield* lead.solve).outputs[0].value).toBeCloseTo(expected, 6)
    yield* select([])
    yield* select([source])
    expect((yield* lead.decide("deny")).outputs[0].value).toBe(350)
    expect(yield* Effect.promise(() => Bun.file(file).bytes())).toEqual(bytes)
    // Only the ZIP comment changes. The same path and identical VBA still require a new choice.
    const updated = Buffer.concat([bytes, Buffer.from("B")])
    updated.writeUInt16LE(1, updated.length - 3)
    yield* Effect.promise(() => Bun.write(file, updated))
    expect((yield* lead.decide("allow")).outputs[0].value).toBeCloseTo(expected, 6)
  }),
)

it.live("financial_model validates macro names locally without exporting the Unicode pattern", () =>
  Effect.gen(function* () {
    const tools = yield* Tool.Service
    yield* Plugin.awaitActivation
    const tool = (yield* tools.list()).find((tool) => tool.name === "financial_model")!
    const source = "Loan.xlsm"
    expect(yield* decode(tool, { source })).toEqual({ source })
    for (const macro of ["Finance.SizeLoan", "模型_1.計算₂"])
      expect(yield* decode(tool, { source, macro })).toEqual({ source, macro })
    for (const macro of ["SizeLoan", "Finance.2Run", "Finance.Run()", "A.B.C"])
      expect(yield* decode(tool, { source, macro }).pipe(Effect.isFailure)).toBe(true)
    expect(definition(tool).inputSchema).toHaveProperty("properties.macro", {
      anyOf: [{ type: "string" }, { type: "null" }],
    })
  }),
)

it.live("financial models use full-precision cells and label estimates and incomplete sources", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const fixtures = path.join(import.meta.dir, "../fixtures")
    const directory = path.join(location.directory, "Model")
    const pdf = yield* Effect.promise(() => Bun.file(path.join(fixtures, "pdf/plain.pdf")).text())
    yield* Effect.promise(() => Bun.write(path.join(directory, "terms.pdf"), pdf))
    yield* Effect.promise(() => Bun.write(path.join(directory, "partial.pdf"), sparseTextPdf(pdf)))
    const scan = pdf.replace(/BT .* ET/, (s) => "BI /W 1 /H 1 /BPC 8 /CS /G ID X EI".padEnd(s.length))
    yield* Effect.promise(() => Bun.write(path.join(directory, "scan.pdf"), scan))
    yield* Effect.promise(() => Bun.write(path.join(directory, "teaser.txt"), "Sales 125"))
    yield* projects.update({ projectID: project.id, selection: { folders: ["Model"], files: [] } })
    const lead = yield* sessions.create({ location })
    const selected = yield* context.select(lead.id)
    const invoke = (name: string, input: unknown) =>
      selected.tools.execute({
        ...toolIdentity,
        sessionID: lead.id,
        call: { type: "tool-call", id: name, name, input },
      })
    const calculate = (source: string, code: string) =>
      invoke("calculator", { source, code }).pipe(
        Effect.map((result) => {
          const item = result.content[0]
          if (item?.type !== "text") throw new Error("Expected a financial result")
          return JSON.parse(item.text)
        }),
      )
    expect(yield* calculate("Model/terms.pdf", "return input.includes('PINEAPPLE')")).toMatchObject({
      approximate: true,
      partial: false,
      result: true,
    })
    expect(yield* calculate("Model/partial.pdf", "return input.includes('Page 11')")).toMatchObject({
      source: "Model/partial.pdf",
      approximate: true,
      partial: true,
      notice: expect.stringContaining("No readable text on pages 1–10, 12"),
      result: true,
    })
    // The user is told as on a read, not only the assistant.
    expect((yield* invoke("calculator", { source: "Model/partial.pdf", code: "return 1" })).metadata?.warning).toEqual({
      summary: "Some content not read",
      details: [expect.stringContaining("No readable text on pages 1–10, 12")],
    })
    // Without readable text there is nothing to calculate from. An empty input could pass for a zero.
    expect((yield* calculate("Model/scan.pdf", "return Number(input)").pipe(Effect.flip)).message).toContain(
      "Choose a complete input",
    )
    expect(yield* calculate("Model/teaser.txt", "return Number(input.split(' ')[1]) * 2")).toMatchObject({
      approximate: true,
      partial: false,
      result: 250,
    })
    if (!process.env.OPENDILIGENCE_OFFICE_ENGINE) return
    const source = "Model/Forecast.xlsx"
    const file = path.join(location.directory, source)
    const bytes = yield* Effect.promise(() => Bun.file(path.join(fixtures, "xlsx/financial-model.xlsx")).bytes())
    yield* Effect.promise(() => Bun.write(file, bytes))
    const model = yield* calculate(
      source,
      `const rows = input.split("\\n")
        const amount = parseFloat(rows[0].split(": ")[1])
        const rate = parseFloat(rows[1].split(": ")[1])
        return { amount, rate, interest: amount * rate, rows }`,
    )
    expect(model).toMatchObject({
      partial: true,
      notice: expect.stringContaining("Cached formula results are unverified"),
      result: {
        amount: 1234.6,
        rate: 0.123456,
        interest: 1234.6 * 0.123456,
        rows: [
          "Forecast!A1: 1234.6 [display: 1,235]",
          "Forecast!A2: 0.123456 [display: 12%]",
          "Forecast!A3: 45292 [display: 1/1/24]",
          "Forecast!A4: 2469.2 [display: 2,469] [formula =A1*2; verify result]",
          "[Hidden sheet] [Hidden row] [Hidden column] Supporting!C4: 74",
        ],
      },
    })
    if (process.env.OPENDILIGENCE_CALC_DIR) {
      const recalculated = yield* invoke("financial_model", {
        source,
        outputs: ["Forecast!A4"],
        scenarios: [[{ cell: "Forecast!A1", value: 2000 }]],
      })
      const answer = recalculated.content[0]
      expect(JSON.parse(answer?.type === "text" ? answer.text : "")).toMatchObject({
        source,
        engine: "LibreOffice Calc",
        formulas: 1,
        matching: 1,
        outputs: [{ cell: "Forecast!A4", saved: 2469.2 }],
        scenarios: [{ changes: [{ cell: "Forecast!A1", from: 1234.6, to: 2000 }], results: { "Forecast!A4": 4000 } }],
      })
      expect(recalculated.metadata?.warning).toBeUndefined()
      const unsaved = "Model/Unsaved.xlsx"
      yield* Effect.promise(() =>
        fs.copyFile(path.join(fixtures, "office/circular-unsaved.xlsx"), path.join(location.directory, unsaved)),
      )
      const unchecked = yield* invoke("financial_model", { source: unsaved, outputs: ["Debt!B1"] })
      const item = unchecked.content[0]
      if (item?.type !== "text") throw new Error("Expected Calc warnings")
      const notes = JSON.parse(item.text).warnings
      expect(notes.join(" ")).toContain("unverified")
      expect(unchecked.metadata?.warning).toEqual({ summary: "Some results are unverified", details: notes })
      // A helper recalculates the same model.
      const helper = yield* sessions.create({ parentID: lead.id, agent: Agent.ID.make("general") })
      const delegated = yield* (yield* context.select(helper.id)).tools.execute({
        ...toolIdentity,
        sessionID: helper.id,
        agent: Agent.ID.make("general"),
        call: {
          type: "tool-call",
          id: "recalculate",
          name: "financial_model",
          input: { source, outputs: ["Forecast!A4"], scenarios: [[{ cell: "Forecast!A1", value: 2000 }]] },
        },
      })
      expect(delegated.content).toEqual(recalculated.content)
      const read = (input: object) =>
        invoke("financial_model", { source, outputs: ["Forecast!A1:A4"], ...input }).pipe(
          Effect.map((result) => {
            const item = result.content[0]
            if (item?.type !== "text") throw new Error("Expected Calc results")
            return JSON.parse(item.text)
          }),
        )
      const set = (cell: string, value: number) => read({ action: "set", changes: [{ cell, value }] })
      expect((yield* read({ action: "open" })).outputs[3].formula).toContain("A1")
      expect((yield* set("Forecast!A1", 2100)).outputs[3].value).toBe(4200)
      expect((yield* set("Forecast!A2", 0.25)).outputs[3].value).toBe(4200)
      const followup = yield* read({ outputs: ["Forecast!A2"] })
      expect(followup.reused).toBe(true)
      expect(followup.outputs[0].value).toBe(0.25)
      expect(
        (yield* read({ scenarios: [[{ cell: "Forecast!A2", value: 0.2 }]] })).scenarios[0].results["Forecast!A4"],
      ).toBe(2469.2)
      expect((yield* set("Missing!A4", 1).pipe(Effect.result))._tag).toBe("Failure")
      // The failed change disposed the live model. Replay only the two committed inputs.
      const replay = yield* read({})
      expect(replay.reused).toBe(false)
      expect(replay.outputs[3].value).toBe(4200)
      expect(replay.outputs[1].value).toBe(0.25)
      expect((yield* read({ action: "reset" })).outputs[3].value).toBe(2469.2)
      yield* set("Forecast!A1", 42)
      expect((yield* read({ action: "close" })).closed).toBe(true)
      expect((yield* read({})).outputs[3].value).toBe(2469.2)
      yield* set("Forecast!A1", 42)
      expect(yield* Effect.promise(() => Bun.file(file).bytes())).toEqual(bytes)
      yield* Effect.promise(() => Bun.write(file, "different source"))
      expect((yield* read({}).pipe(Effect.flip)).message).toContain("source workbook has changed")
      // Close does not need read access to a moved or revoked source.
      const next = "Model/Replacement.xlsx"
      yield* Effect.promise(() => fs.rename(file, path.join(location.directory, next)))
      expect((yield* read({ action: "close" })).closed).toBe(true)
      yield* Effect.promise(() => Bun.write(path.join(location.directory, next), bytes))
      const replacement = yield* read({ source: next, changes: [{ cell: "Forecast!A1", value: 3 }] })
      expect(replacement.outputs[3].value).toBe(6)
      expect((yield* read({ action: "close", source })).closed).toBe(true)
      expect((yield* read({ source: next })).outputs[3].value).toBe(6)
      yield* Effect.promise(() => Bun.write(path.join(location.directory, "Other.pdf"), pdf))
      yield* projects.update({ projectID: project.id, selection: { folders: ["Model"], files: ["Other.pdf"] } })
      yield* projects.update({ projectID: project.id, selection: { folders: ["Model"], files: [] } })
      expect((yield* read({ source: next })).outputs[3].value).toBe(6)
      yield* projects.update({ projectID: project.id, selection: { folders: [], files: [] } })
      const store = yield* KV.Service
      expect(yield* KV.scanAll(store, "calc.session." + lead.id + ":")).toEqual([])
      yield* projects.update({ projectID: project.id, selection: { folders: ["Model"], files: [] } })
      const reopened = yield* read({ source: next })
      expect(reopened.reused).toBe(false)
      expect(reopened.outputs[3].value).toBe(2469.2)
      yield* projects.update({ projectID: project.id, selection: { folders: [], files: ["Other.pdf"] } })
      expect((yield* read({ source: next }).pipe(Effect.result))._tag).toBe("Failure")
      expect((yield* read({ action: "close", source: next })).closed).toBe(true)
      yield* projects.update({ projectID: project.id, selection: { folders: ["Model"], files: [] } })
      yield* Effect.promise(() => Bun.write(file, bytes))
    }
    // A model larger than one read page reaches the program whole.
    const large = "Model/Large.xlsx"
    const largeBytes = yield* Effect.promise(() => Bun.file(path.join(fixtures, "office/large-model.xlsx")).bytes())
    yield* Effect.promise(() => Bun.write(path.join(location.directory, large), largeBytes))
    if (process.env.OPENDILIGENCE_CALC_DIR) {
      const model = (input: object) =>
        invoke("financial_model", { source: large, ...input }).pipe(
          Effect.map((result) => {
            const item = result.content[0]
            if (item?.type !== "text") throw new Error("Expected Calc results")
            expect(Buffer.byteLength(item.text)).toBeLessThanOrEqual(ToolOutput.MAX_BYTES)
            return JSON.parse(item.text)
          }),
        )
      const changes = Array.from({ length: 21 }, (_, i) => ({ cell: `Revenue!B${i + 1}`, value: i + 100 }))
      const outputs = [...Array.from({ length: 50 }, (_, i) => `Revenue!B${i + 1}`), "Revenue!B51:B1000"]
      const first = yield* model({ changes, outputs })
      expect(first.next).toBeString()
      let part = first
      let content = part.fragment
      while (part.next) {
        part = yield* model({ continuation: part.next })
        content += part.fragment
      }
      const result = JSON.parse(content)
      expect(result.outputs.map((cell: { value: number }) => cell.value)).toEqual(
        Array.from({ length: 1000 }, (_, i) => changes[i]?.value ?? (i + 1) * 1.5),
      )
      expect((yield* model({ outputs: ["Revenue!B21"] })).outputs[0].value).toBe(120)
      yield* model({ changes: [{ cell: "Revenue!B21", value: 121 }] })
      expect((yield* model({ continuation: first.next })).fragment).toBeString()
      const refreshed = yield* model({ outputs })
      const scenarios = Array.from({ length: 51 }, (_, i) => [{ cell: "Forecast!A1", value: i + 10 }])
      const batch = yield* model({ source, outputs: ["Forecast!A4"], scenarios })
      expect(batch.scenarios.map((item: { results: unknown }) => item.results)).toEqual(
        scenarios.map(([edit]) => ({ "Forecast!A4": edit!.value * 2 })),
      )
      yield* Effect.promise(() => Bun.write(path.join(location.directory, large), bytes))
      expect((yield* model({ continuation: refreshed.next }).pipe(Effect.flip)).message).toContain(
        "source workbook has changed",
      )
      yield* model({ action: "close" })
      yield* Effect.promise(() => Bun.write(path.join(location.directory, large), largeBytes))
    }
    // Paging it steers the agent to search instead.
    const paged = JSON.stringify((yield* invoke("read", { path: large })).content)
    expect(paged).toContain("Continue reading with offset")
    expect(paged).toContain("grep for their labels instead of reading every page")
    expect(
      yield* calculate(
        large,
        `const rows = input.split("\\n")
          const total = rows.filter((row) => row.includes("!B")).reduce((sum, row) => sum + parseFloat(row.split(": ")[1]), 0)
          return { rows: rows.length, last: rows.at(-1), total }`,
      ),
    ).toEqual({ rows: 6000, last: "Revenue!B3000: 4500", total: (1.5 * 3000 * 3001) / 2 })
    expect(JSON.stringify((yield* invoke("read", { path: source })).content)).toContain("Forecast!A1: 1,235")
    expect(JSON.stringify((yield* invoke("grep", { path: source, pattern: "12%" })).content)).toContain("12%")
    expect(yield* Effect.promise(() => Bun.file(file).bytes())).toEqual(bytes)
  }),
)

calc("financial models retain separate working copies across switches and interruption", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    const store = yield* KV.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const bytes = yield* Effect.promise(() =>
      Bun.file(path.join(import.meta.dir, "../fixtures/xlsx/financial-model.xlsx")).bytes(),
    )
    const a = "One.xlsx"
    const b = "Two.xlsx"
    for (const file of [a, b]) yield* Effect.promise(() => Bun.write(path.join(location.directory, file), bytes))
    const select = (files: string[]) => projects.update({ projectID: project.id, selection: { files, folders: [] } })
    yield* select([a, b])
    const lead = yield* sessions.create({ location })
    const prefix = "calc.session." + lead.id + ":"
    const selected = yield* context.select(lead.id)
    const progress: string[] = []
    const read = (source: string, input: object = {}, cancel = false) =>
      selected.tools
        .execute({
          ...toolIdentity,
          sessionID: lead.id,
          progress: (update) => {
            progress.push(String(update.status))
            return cancel && update.status === "Recalculating assumptions" ? Effect.interrupt : Effect.void
          },
          call: {
            type: "tool-call",
            id: "model",
            name: "financial_model",
            input: { source, outputs: ["Forecast!A4", "Forecast!B200"], ...input },
          },
        })
        .pipe(
          Effect.map((result) => {
            const item = result.content[0]
            if (item?.type !== "text") throw new Error("Expected Calc results")
            return JSON.parse(item.text)
          }),
        )
    const changes = Array.from({ length: 200 }, (_, i) => ({ cell: "Forecast!B" + (i + 1), value: i + 1 }))
    const set = (value: number) => ({ changes: [{ cell: "Forecast!A1", value }] })
    expect((yield* read(a, { changes })).changes).toHaveLength(200)
    expect((yield* read(a, set(3))).changes).toHaveLength(201)
    expect((yield* read(a, set(4))).changes).toHaveLength(201)
    const override = yield* read(b, { changes: [{ cell: "Forecast!A4", value: "=2+2" }] })
    expect(override.changes).toEqual([{ cell: "Forecast!A4", from: 2469.2, to: "=2+2", replacedFormula: true }])
    expect(yield* KV.scanAll(store, prefix)).toHaveLength(2)
    const replay = yield* read(a)
    expect(replay.reused).toBe(false)
    expect(replay.outputs).toMatchObject([{ value: 8 }, { value: 200 }])
    expect(replay.changes).toHaveLength(201)
    expect(Exit.hasInterrupts(yield* read(a, set(20), true).pipe(Effect.exit))).toBe(true)
    expect(progress).toContain("Recalculating assumptions")
    expect((yield* read(a)).outputs[0].value).toBe(8)
    expect((yield* read(b)).outputs[0].value).toBe("=2+2")
    expect((yield* read(b, { action: "reset" })).outputs[0].value).toBe(2469.2)
    expect((yield* read(a)).outputs[0].value).toBe(8)
    yield* read(b, set(5))
    yield* select([b])
    expect(yield* KV.scanAll(store, prefix)).toMatchObject([{ value: { source: b } }])
    yield* select([a, b])
    expect((yield* read(a)).outputs[0].value).toBe(2469.2)
    expect((yield* read(b)).outputs[0].value).toBe(10)
    yield* read(a, set(6))
    yield* read(b, { action: "close" })
    expect((yield* read(a)).outputs[0].value).toBe(12)
    yield* sessions.remove(lead.id)
    expect(yield* KV.scanAll(store, prefix)).toEqual([])
    for (const file of [a, b])
      expect(yield* Effect.promise(() => Bun.file(path.join(location.directory, file)).bytes())).toEqual(bytes)
  }),
)

it.live("financial models receive only selected data and no host tools or bindings from earlier runs", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const source = "Inputs/terms.json"
    const terms = '{"debt":100,"flows":[25,-5,10],"rate":0.1}'
    const write = (file: string, text: string) =>
      Effect.promise(() => Bun.write(path.join(location.directory, file), text))
    yield* write(source, terms)
    yield* write("Inputs/denied.txt", "Private")
    yield* write("Inputs/revenue.csv", "10,20,30")
    yield* write("Inputs/malformed.json", "{")
    // Past both limits of a read page: 2,000 lines and 50 KB. The JSON is a single line.
    yield* write("Inputs/ledger.csv", "account,amount\r\n" + "Trade receivables,1.5\r\n".repeat(20_000))
    yield* write("Inputs/ledger.json", JSON.stringify(Array(20_000).fill({ amount: 1.5 })))
    yield* write("Inputs/huge.csv", "1\n".repeat(8 * 1024 * 1024 + 1))
    yield* write("Private.json", '{"debt":50}')
    const other = yield* tmpdirScoped()
    yield* Effect.promise(() => Bun.write(path.join(other.path, "terms.json"), '{"debt":500}'))
    yield* Effect.promise(() => fs.symlink(other.path, path.join(location.directory, "Inputs/other"), "junction"))
    yield* projects.update({ projectID: project.id, selection: { folders: ["Inputs"], files: [] } })
    const lead = yield* sessions.create({ location })
    const selected = yield* context.select(lead.id)
    const run = (code: string, source?: string) =>
      selected.tools.execute({
        ...toolIdentity,
        sessionID: lead.id,
        call: { type: "tool-call", id: "model", name: "calculator", input: { code, source } },
      })
    expect((yield* run("const balance = 10").pipe(Effect.result))._tag).toBe("Failure")
    for (const code of ["return 1 / 0", "return { ratios: [3, 0 / 0] }", "return [{ loss: -1 / 0 }]"])
      expect((yield* run(code).pipe(Effect.flip)).message, code).toContain("Non-finite calculation result")
    expect((yield* run("return { ratios: [3, null] }")).content).toEqual([
      { type: "text", text: '{"ratios":[3,null]}' },
    ])
    const result = yield* run(
      `
        let debt = input.debt
        const path = input.flows.map(flow => {
          const interest = debt * input.rate
          debt -= flow - interest
          return debt
        })
        return { path, peak: Math.max(...path) }
      `,
      source,
    )
    expect(result.content).toEqual([{ type: "text", text: '{"path":[85,98.5,98.35],"peak":98.5}' }])
    expect(yield* Effect.promise(() => Bun.file(path.join(location.directory, source)).text())).toBe(terms)
    const total = yield* run(
      "return input.split(',').reduce((sum, amount) => sum + Number(amount), 0)",
      "Inputs/revenue.csv",
    )
    expect(total.content).toEqual([{ type: "text", text: "60" }])
    // A text file larger than one read page reaches the program whole, like a workbook.
    const ledger = yield* run(
      "const rows = input.trim().split('\\r\\n').slice(1); return [rows.length, rows.reduce((sum, row) => sum + Number(row.split(',')[1]), 0)]",
      "Inputs/ledger.csv",
    )
    expect(ledger.content).toEqual([{ type: "text", text: "[20000,30000]" }])
    const parsed = yield* run("return input.reduce((sum, row) => sum + row.amount, 0)", "Inputs/ledger.json")
    expect(parsed.content).toEqual([{ type: "text", text: "30000" }])
    expect((yield* run("return input.length", "Inputs/huge.csv").pipe(Effect.flip)).message).toContain("16 MiB")
    // Excel also writes UTF-16 ("Unicode Text") and Windows-1252 ("CSV" on Windows). Only the letters of the second are
    // a guess, and a line that is UTF-8 stays as it is.
    const accounts = "Rückstellung\t1\r\nForderung für Müller\t2\r\n"
    const mixed = Buffer.concat([Buffer.from(accounts, "latin1"), Buffer.from("Größe\t3\r\n")])
    yield* Effect.promise(async () => {
      await Bun.write(path.join(location.directory, "Inputs/unicode.txt"), Buffer.from("\ufeff" + accounts, "utf16le"))
      await Bun.write(path.join(location.directory, "Inputs/windows.csv"), mixed)
    })
    const open = (path: string, offset = 1) =>
      selected.tools.execute({
        ...toolIdentity,
        sessionID: lead.id,
        call: { type: "tool-call", id: "read", name: "read", input: { path, offset } },
      })
    const read = (path: string, offset?: number) =>
      open(path, offset).pipe(Effect.map((result) => JSON.stringify(result.content)))
    const unicode = yield* read("Inputs/unicode.txt")
    expect(unicode).toContain("1: Rückstellung")
    expect(unicode).not.toContain("Windows-1252")
    const windows = yield* read("Inputs/windows.csv", 2)
    for (const text of ["2: Forderung für Müller", "3: Größe", "read as Windows-1252"]) expect(windows).toContain(text)
    // The user sees it too. Letters that were read, if only by a guess, stay out of the headline.
    expect((yield* open("Inputs/unicode.txt")).metadata).not.toHaveProperty("warning")
    expect((yield* open("Inputs/windows.csv")).metadata?.warning).toEqual({
      summary: "Some letters were guessed",
      details: [expect.stringContaining("Inputs/windows.csv")],
      minor: true,
    })
    // The link to the other project is named in every search.
    const unfollowed = "Not included, because links to files and folders are not followed: Inputs/other."
    // Search finds the same letters, on a slow drive too, where it uses saved copies.
    for (const slow of [Number.POSITIVE_INFINITY, 0]) {
      const found = yield* selected.tools
        .execute({
          ...toolIdentity,
          sessionID: lead.id,
          call: {
            type: "tool-call",
            id: "grep",
            name: "grep",
            input: { pattern: "Müller|Größe", include: "{unicode,windows}*" },
          },
        })
        .pipe(Effect.provideService(Documents.SlowStart, slow))
      const text = JSON.stringify(found.content)
      for (const line of ["unicode.txt", "windows.csv", "Line 2: Forderung für Müller", "Line 3: Größe"])
        expect(text).toContain(line)
      expect(text).toContain("Found 3 matches")
      // Another old encoding, such as DOS, looks the same, so the search says that it guessed.
      expect(text).toContain("Some letters in Inputs/windows.csv were guessed")
      expect(found.metadata?.warning).toEqual({
        summary: "Some files not searched",
        details: [unfollowed, expect.stringContaining("Inputs/windows.csv")],
      })
    }
    // ripgrep can't read UTF-16 without a byte order mark, or UTF-32. A stray zero byte or padding hides no words.
    yield* Effect.promise(async () => {
      const file = (name: string) => path.join(location.directory, "Inputs", name)
      const utf32 = Uint32Array.from("\ufeffMeier", (letter) => letter.codePointAt(0)!)
      await Bun.write(file("wide-unmarked.csv"), Buffer.from("Meier\t1\r\n", "utf16le"))
      await Bun.write(file("wide-32.txt"), Buffer.from(utf32.buffer))
      await Bun.write(file("wide-large.txt"), Buffer.from("Meier ".repeat(3 * 1024 * 1024), "utf16le"))
      await Bun.write(file("wide-stray.txt"), "Page 1\0\nMeier\n\0\0\0\0")
    })
    for (const slow of [Number.POSITIVE_INFINITY, 0]) {
      const found = yield* selected.tools
        .execute({
          ...toolIdentity,
          sessionID: lead.id,
          call: { type: "tool-call", id: "grep", name: "grep", input: { pattern: "Meier", include: "wide*" } },
        })
        .pipe(Effect.provideService(Documents.SlowStart, slow))
      const missed = "Unreviewed Inputs/wide-32.txt, Inputs/wide-large.txt, Inputs/wide-unmarked.csv: Its text encoding"
      const text = JSON.stringify(found.content)
      expect(text).toContain(missed)
      expect(text).toContain(`Found 1 matches\\n\\n${jsonPath("Inputs/wide-stray.txt")}`)
      expect(found.metadata?.warning).toEqual({
        summary: "3 files not searched",
        details: [unfollowed, expect.stringContaining(missed)],
      })
    }
    // One that is too large to convert is searched as it is, and named if letters can be missed in it.
    const row = "Trade receivables;1.5\n"
    const large = row.repeat(Math.ceil((32 * 1024 * 1024) / row.length)) + "Müller\n"
    yield* write("Inputs/large.csv", large)
    yield* Effect.promise(() =>
      Bun.write(path.join(location.directory, "Inputs/large-windows.csv"), Buffer.from(large, "latin1")),
    )
    for (const slow of [Number.POSITIVE_INFINITY, 0]) {
      const found = yield* selected.tools
        .execute({
          ...toolIdentity,
          sessionID: lead.id,
          call: { type: "tool-call", id: "grep", name: "grep", input: { pattern: "Müller", include: "large*" } },
        })
        .pipe(Effect.provideService(Documents.SlowStart, slow))
      const text = JSON.stringify(found.content)
      expect(text).toContain("Found 1 match")
      expect(text).toContain("Partial review of Inputs/large-windows.csv: It is too large to convert to UTF-8")
      expect(text).not.toContain("Partial review of Inputs/large.csv")
    }
    const garbled = yield* open("Inputs/large-windows.csv", large.split("\n").length - 1)
    expect(garbled.metadata?.warning).toEqual({
      summary: "Some letters could not be read",
      details: [expect.stringContaining("Inputs/large-windows.csv")],
    })
    const names = "return input.split('\\r\\n').map((row) => row.split('\\t')[0]).slice(0, 2)"
    for (const file of ["Inputs/unicode.txt", "Inputs/windows.csv"])
      expect(JSON.stringify((yield* run(names, file)).content)).toContain("Forderung für Müller")
    expect(JSON.parse(JSON.stringify((yield* run("return 1", "Inputs/windows.csv")).content))[0].text).toMatch(
      /"approximate":false,"partial":false,"notice":".*Windows-1252/,
    )
    expect((yield* run("return 1", "Inputs/windows.csv")).metadata?.warning).toMatchObject({
      summary: "Some letters were guessed",
    })
    const globals = yield* run(
      "return [typeof debt, typeof process, typeof Bun, typeof fetch, typeof WebSocket, typeof globalThis, typeof agent, typeof llm, Object.keys(tools)]",
    )
    expect(globals.content).toEqual([{ type: "text", text: JSON.stringify([...Array(8).fill("undefined"), []]) }])
    for (const code of [
      "return require('node:fs')",
      "return require('node:child_process')",
      "return await import('node:http')",
      "return await tools.read({path: 'Inputs/terms.json'})",
      "return await tools.shell({})",
      "return await tools.webfetch({})",
      "return await tools.qa_write({})",
      "return 'x'.repeat(60000)",
    ])
      expect((yield* run(code).pipe(Effect.result))._tag, code).toBe("Failure")
    for (const file of [
      "Private.json",
      "Inputs/denied.txt",
      "Inputs/malformed.json",
      "Inputs/other/terms.json",
      path.join(other.path, "terms.json"),
    ])
      expect((yield* run("return input", file).pipe(Effect.result))._tag, file).toBe("Failure")
    const recalculate = (source: string) =>
      selected.tools
        .execute({
          ...toolIdentity,
          sessionID: lead.id,
          call: {
            type: "tool-call",
            id: "recalculate",
            name: "financial_model",
            input: { source, outputs: ["Model!A1"], scenarios: [] },
          },
        })
        .pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        )
    yield* write("Private.xlsx", "")
    yield* write("Inputs/old.xls", "")
    expect(yield* recalculate("Private.xlsx")).toContain(Diligence.removed)
    expect(yield* recalculate("Inputs/old.xls")).toContain("Save it as .xlsx in Excel first")
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: [] } })
    expect(Exit.isFailure(yield* run("return input", source).pipe(Effect.exit))).toBe(true)
  }),
)

it.live("page reading follows the project's web access setting", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const set = (web?: boolean) =>
      projects.update({
        projectID: project.id,
        selection: { folders: ["VDR"], files: [], ...(web !== undefined && { experimental: { web } }) },
      })
    yield* set()
    const lead = yield* sessions.create({ location })
    const child = yield* sessions.create({ parentID: lead.id, agent: Agent.ID.make("general") })
    const offered = (id: Session.ID) =>
      context
        .select(id)
        .pipe(Effect.map((x) => x.tools.definitions.map((t) => t.name).filter((name) => name.startsWith("web"))))
    for (const session of [lead, child]) expect(yield* offered(session.id)).toEqual([])
    yield* set(true)
    for (const session of [lead, child]) {
      expect(yield* offered(session.id)).toEqual(["webfetch"])
      const selected = yield* context.select(session.id)
      requests.length = 0
      const page = yield* selected.tools.execute({
        ...toolIdentity,
        sessionID: session.id,
        agent: selected.agent.id,
        call: {
          type: "tool-call",
          name: "webfetch",
          id: "webfetch",
          input: { url: "https://example.com/filing", format: "text" },
        },
      })
      expect(JSON.stringify(page.content)).toContain("Page marker")
      expect(requests).toEqual(["https://example.com/filing"])
    }
    // A reply that started with web access can't open a page after it is turned off.
    const started = yield* context.select(lead.id)
    requests.length = 0
    yield* set(false)
    const late = yield* started.tools
      .execute({
        ...toolIdentity,
        sessionID: lead.id,
        agent: started.agent.id,
        call: { type: "tool-call", name: "webfetch", id: "late", input: { url: "https://example.com/late" } },
      })
      .pipe(Effect.flip)
    expect(late.message).toBe("Web access is turned off for this project.")
    expect(requests).toEqual([])
    for (const session of [lead, child]) expect(yield* offered(session.id)).toEqual([])
  }),
)

it.live("a chat reads the rest of a long web page it opened, and no other saved output", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    const output = yield* ToolOutput.Service
    const bus = yield* Bus.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    yield* projects.update({
      projectID: project.id,
      selection: { folders: ["VDR"], files: [], experimental: { web: true } },
    })
    const lead = yield* sessions.create({ location })
    const other = yield* sessions.create({ location })
    const run = Effect.fnUntraced(function* (sessionID: Session.ID, name: string, input: Record<string, unknown>) {
      const selected = yield* context.select(sessionID)
      return yield* selected.tools.execute({
        ...toolIdentity,
        sessionID,
        agent: selected.agent.id,
        call: { type: "tool-call", name, id: name, input },
      })
    })
    // What the runner does with a finished call.
    const record = Effect.fnUntraced(function* (name: string, result: Tool.NormalizedResult) {
      const saved = yield* output.truncate(result)
      const step = { sessionID: lead.id, assistantMessageID: SessionMessage.ID.create() }
      yield* bus.publish(SessionEvent.Step.Started, {
        ...step,
        agent: Agent.defaultID,
        model: { id: Model.ID.make("fixture"), providerID: Provider.ID.make("fixture") },
        started: 0,
      })
      const call = { ...step, id: name }
      yield* bus.publish(SessionEvent.Tool.Input.Started, { ...call, name })
      yield* bus.publish(SessionEvent.Tool.Called, { ...call, input: {}, executed: false })
      yield* bus.publish(SessionEvent.Tool.Success, {
        ...call,
        content: [{ type: "text", text: "Preview" }],
        metadata: saved.metadata,
        executed: false,
      })
      return String(saved.metadata?.outputPath)
    })
    const page = yield* run(lead.id, "webfetch", { url: "https://example.com/long", format: "text" })
    const file = yield* record("webfetch", page)
    expect(JSON.stringify((yield* run(lead.id, "read", { path: file, offset: 2_001 })).content)).toContain("Row 2100")

    const refused = (sessionID: Session.ID, path: string) =>
      run(sessionID, "read", { path }).pipe(
        Effect.flip,
        Effect.map((error) =>
          expect(String(error.message)).toContain("This file was removed from the deal, or was never added to it."),
        ),
      )
    yield* refused(other.id, file)
    // The same for a long result of an MCP server that the user added, also once that server is gone.
    const result = yield* record("files_echo", page)
    expect(JSON.stringify((yield* run(lead.id, "read", { path: result, offset: 2_001 })).content)).toContain("Row 2100")
    yield* refused(other.id, result)
    yield* refused(lead.id, path.dirname(file))
    yield* refused(lead.id, yield* record("grep", { content: [{ type: "text", text: longPage }] }))
  }),
)

it.live("prepared search reuses document text and honors fresh requests and revocation", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    const db = (yield* Database.Service).db
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const folder = path.join(location.directory, "Prepared")
    const file = path.join(folder, "plain.pdf")
    yield* Effect.promise(() => fs.mkdir(folder, { recursive: true }))
    yield* Effect.promise(() => fs.copyFile(path.join(import.meta.dir, "../fixtures/pdf/plain.pdf"), file))
    yield* projects.update({ projectID: project.id, selection: { folders: ["Prepared"], files: [] } })
    const session = yield* sessions.create({ location })
    const selected = yield* context.select(session.id)
    const search = (input: object) =>
      selected.tools.execute({
        ...toolIdentity,
        sessionID: session.id,
        call: { type: "tool-call", name: "grep", id: "grep", input },
      })
    const warm = yield* search({ pattern: "PINEAPPLE", fresh: true })
    expect(warm.content?.[0]?.type === "text" && warm.content[0].text).toContain("PINEAPPLE")
    const scope = yield* Diligence.current(db, project.id, location.project.directory)
    const listing = yield* Effect.promise((signal) => Diligence.list(scope, signal))
    const info = yield* Effect.promise(() => fs.stat(file, { bigint: true }))
    Inventory.record(scope, {
      listing,
      stamps: new Map([["Prepared/plain.pdf", Environment.stampOf(info)]]),
      refreshedAt: 1,
    })
    yield* search({ pattern: "PINEAPPLE", include: "*.pdf" })
    const before = documentReads.length
    yield* Effect.promise(() => fs.rm(file))
    const cached = yield* search({ pattern: "PINEAPPLE" })
    expect(cached.content?.[0]?.type === "text" && cached.content[0].text).toContain("PINEAPPLE")
    expect(documentReads.length).toBe(before)
    const filtered = yield* search({ pattern: "PINEAPPLE", include: "*.pdf" })
    expect(filtered.content?.[0]?.type === "text" && filtered.content[0].text).toContain("PINEAPPLE")
    expect(documentReads.length).toBe(before)
    const fresh = yield* search({ pattern: "PINEAPPLE", fresh: true })
    expect(fresh.content?.[0]?.type === "text" && fresh.content[0].text).not.toContain("PINEAPPLE")
    expect(fresh.output).toEqual([])
    yield* Effect.promise(() => fs.copyFile(path.join(import.meta.dir, "../fixtures/pdf/plain.pdf"), file))
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: [] } })
    const revoked = yield* search({ pattern: "PINEAPPLE" })
    expect(revoked.content?.[0]?.type === "text" && revoked.content[0].text).not.toContain("PINEAPPLE")
    expect(revoked.output).toEqual([])
    Inventory.remove(scope)
  }),
)

const officePrepared = process.env.OPENDILIGENCE_OFFICE_ENGINE ? it.live : it.live.skip
officePrepared("prepared Office search preserves freshly extracted source labels", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    const db = (yield* Database.Service).db
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const folder = path.join(location.directory, "PreparedOffice")
    const names = ["memo.docx", "deck.pptx"]
    // Optional locally generated or supplied large fixture with a late marker beyond the old extraction limit.
    const largeOffice = process.env.DILIGENCE_LARGE_OFFICE_FIXTURE
    if (largeOffice) names.push("late.docx")
    yield* Effect.promise(async () => {
      await fs.mkdir(folder, { recursive: true })
      await Promise.all(
        names.map((name) =>
          fs.copyFile(
            name === "late.docx" && largeOffice ? largeOffice : path.join(import.meta.dir, "../fixtures/office", name),
            path.join(folder, name),
          ),
        ),
      )
    })
    const startingReads = officeReads.length
    yield* projects.update({ projectID: project.id, selection: { folders: ["PreparedOffice"], files: [] } })
    const session = yield* sessions.create({ location })
    const selected = yield* context.select(session.id)
    const search = (pattern: string, fresh = false) =>
      selected.tools.execute({
        ...toolIdentity,
        sessionID: session.id,
        call: { type: "tool-call", name: "grep", id: "grep", input: { pattern, fresh } },
      })
    const pattern = "PINEAPPLE|MANGO|LATEOFFICEMARKER|LATEMARK"
    const original = yield* search(pattern, true)
    const matches = original.output as FileSystem.Match[]
    expect(matches.some((match) => match.entry.path.endsWith("memo.docx") && match.text.includes("Paragraph"))).toBe(
      true,
    )
    expect(matches.some((match) => match.entry.path.endsWith("deck.pptx") && match.text.includes("Slide"))).toBe(true)
    if (largeOffice)
      expect(
        matches.some((match) => match.entry.path.endsWith("late.docx") && /LATEOFFICEMARKER|LATEMARK/.test(match.text)),
      ).toBe(true)
    const scope = yield* Diligence.current(db, project.id, location.project.directory)
    const listing = yield* Effect.promise((signal) => Diligence.list(scope, signal))
    const stamps = yield* Effect.promise(
      async () =>
        new Map(
          await Promise.all(
            names.map(
              async (name) =>
                [
                  path.join("PreparedOffice", name),
                  Environment.stampOf(await fs.stat(path.join(folder, name), { bigint: true })),
                ] as const,
            ),
          ),
        ),
    )
    Inventory.record(scope, { listing, stamps, refreshedAt: 1 })
    yield* search(pattern)
    for (const name of names) expect(officeReads.slice(startingReads)).toContain(name)
    const reads = officeReads.length
    yield* Effect.promise(() => Promise.all(names.map((name) => fs.rm(path.join(folder, name)))))
    const cached = yield* search(pattern)
    expect(cached.output).toEqual(original.output)
    expect(officeReads.length).toBe(reads)
    Inventory.remove(scope)
  }),
)
