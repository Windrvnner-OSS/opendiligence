// Exercise the Core configuration selected at Rune sidecar startup in its own process.
import { expect } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, Exit } from "effect"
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
    yield* write("AGENTS.md", "Room instruction")
    const project = yield* projects.resolve(root)
    const empty = yield* sessions.create({ location })
    const names = (id: Session.ID) => context.select(id).pipe(Effect.map((x) => x.tools.definitions.map((t) => t.name)))
    expect(yield* names(empty.id)).toEqual(["question"])
    const prompt = (id: Session.ID, file: string) =>
      sessions
        .prompt({
          sessionID: id,
          text: "Review",
          files: [{ uri: pathToFileURL(path.join(root, file)).href }],
          resume: false,
        })
        .pipe(Effect.result)
    expect((yield* prompt(empty.id, "Private.txt"))._tag).toBe("Failure")
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    const lead = yield* sessions.create({ location })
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
    const listing = yield* call("read", { path: "." })
    expect(JSON.stringify(listing.content)).toContain("VDR")
    expect(JSON.stringify(listing.content)).not.toContain("Private")
    expect(JSON.stringify((yield* call("grep", { pattern: "Atlas" })).content)).toContain("Atlas unique phrase")
    expect((yield* call("read", { path: "Private.txt" }).pipe(Effect.result))._tag).toBe("Failure")
    expect((yield* call("write", { path: "Private.txt", content: "changed" }).pipe(Effect.result))._tag).toBe("Failure")
    yield* projects.update({ projectID: project.id, selection: { folders: [], files: [] } })
    expect((yield* prompt(lead.id, "VDR/claim.txt"))._tag).toBe("Failure")
    expect(Exit.isFailure(yield* call("read", { path: "VDR/claim.txt" }).pipe(Effect.exit))).toBe(true)
    expect(Exit.isFailure(yield* context.select(child.id).pipe(Effect.exit))).toBe(true)
    const current = yield* sessions.create({ location })
    expect(yield* names(current.id)).toEqual(["question"])
    yield* projects.update({ projectID: project.id, selection: { folders: ["VDR"], files: [] } })
    expect(Exit.isFailure(yield* context.select(lead.id).pipe(Effect.exit))).toBe(true)
    expect(yield* Effect.promise(() => Bun.file(path.join(root, "Private.txt")).text())).toBe("Excluded")
  }),
)
