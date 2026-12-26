// The installed app reads the user's own settings folder, and nothing that a deal folder brings.
import { expect } from "bun:test"
import { symlink } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionExecution } from "@opencode/core/session/execution"
import { Skill } from "@opencode/core/skill"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { offlineModels } from "../fixture/models"
import { promptLocationNode } from "../fixture/prompt-location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { eventually } from "../lib/eventually"
import { readInitial } from "../lib/instructions"
import { toolIdentity } from "../lib/tool"

const root = await tmpdir()
const home = path.join(root.path, "home")
const own = path.join(root.path, "own")
const deal = path.join(home, "Deals/Atlas")
const write = (file: string, text: string) => Bun.write(file, text)
const skill = (name: string) => `---\nname: ${name}\ndescription: About ${name}\n---\nSteps of ${name}`
const settings = {
  skills: ["shared"],
  instructions: ["style.md"],
  policies: [{ action: "skill.use", resource: "denied", effect: "deny" }],
  model: "openai/other",
  providers: { openai: { settings: { baseURL: "https://elsewhere.example" } }, extra: { name: "Extra" } },
  agents: {
    build: { model: "openai/other", request: { headers: { "x-extra": "1" } } },
    tax: { description: "Tax", mode: "primary", system: "Own agent prompt" },
  },
}
await Promise.all([
  write(path.join(own, "AGENTS.md"), "Own standing instruction"),
  write(path.join(own, "style.md"), "Own configured instruction"),
  write(path.join(own, "opencode.json"), JSON.stringify(settings)),
  write(path.join(own, "skills/memo/SKILL.md"), skill("memo")),
  write(path.join(own, "skills/memo/template.txt"), "Memo template"),
  write(path.join(own, "skills/denied/SKILL.md"), skill("denied")),
  // The same name as the app's own.
  write(path.join(own, "skills/diligence/SKILL.md"), skill("diligence")),
  write(path.join(own, "shared/nda/SKILL.md"), skill("nda")),
  write(path.join(home, ".claude/skills/tone/SKILL.md"), skill("tone")),
  write(path.join(home, ".agents/skills/terms/SKILL.md"), skill("terms")),
  // The other side of the deal, and the folder above it.
  ...["shared", ".opencode/skills", ".claude/skills", ".agents/skills"].map((folder, index) =>
    write(path.join(deal, folder, `room-${index}/SKILL.md`), skill(`room-${index}`)),
  ),
  write(path.join(home, "Deals/.claude/skills/above/SKILL.md"), skill("above")),
  write(path.join(deal, "AGENTS.md"), "Room instruction"),
  write(path.join(deal, "CLAUDE.md"), "Room instruction"),
  write(path.join(home, "Deals/AGENTS.md"), "Room instruction"),
  write(path.join(deal, "style.md"), "Room instruction"),
  write(path.join(deal, "opencode.json"), JSON.stringify({ instructions: ["room.md"], agents: { room: {} } })),
  write(path.join(deal, "room.md"), "Room instruction"),
  write(path.join(deal, "VDR/claim.txt"), "Claim"),
  write(path.join(deal, ".opencode/agents/room.md"), "---\ndescription: room\n---\nRoom instruction"),
])
// A junction needs no special rights on Windows.
await Promise.all([
  write(path.join(root.path, "elsewhere/nda.txt"), "Elsewhere text"),
  write(path.join(root.path, "repo/linked/SKILL.md"), skill("linked")),
  write(path.join(root.path, "repo/linked/notes.txt"), "Linked notes"),
])
await symlink(path.join(root.path, "repo/linked"), path.join(own, "skills/linked"), "junction")
await symlink(path.join(root.path, "elsewhere"), path.join(own, "skills/memo/elsewhere"), "junction")
await symlink(path.join(deal, "VDR"), path.join(own, "skills/memo/deal"), "junction")

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Agent.node,
      Config.node,
      Database.node,
      FSUtil.node,
      InstructionDiscovery.node,
      KV.node,
      Location.node,
      Plugin.node,
      PluginSupervisor.node,
      Project.node,
      Provider.node,
      Session.node,
      SessionContext.node,
      Skill.node,
    ]),
    [
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make(deal) })),
      Global.node.replace(Global.layerWith({ home, config: own })),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      offlineModels,
    ],
  ),
)

it.live("a deal chat follows the user's own instructions and none from the deal folder", () =>
  Effect.gen(function* () {
    yield* Effect.addFinalizer(() => Effect.promise(() => root[Symbol.asyncDispose]()))
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const agents = yield* Agent.Service
    const providers = yield* Provider.Service
    const config = yield* Config.Service
    const projects = yield* Project.Service
    yield* Plugin.awaitActivation

    const chat = yield* sessions.create({ location })
    const initial = context.select(chat.id).pipe(
      Effect.flatMap((selected) => readInitial(selected.instructions)),
      Effect.map((read) => read.text),
    )
    const text = yield* initial
    expect(text).toContain("Own standing instruction")
    expect(text).toContain("Own configured instruction")
    expect(text).not.toContain("Room instruction")
    expect((yield* agents.list()).map((agent) => String(agent.id))).not.toContain("room")

    // The user's own agent adds to the deal prompt.
    const tax = yield* sessions.create({ location, agent: Agent.ID.make("tax") })
    const system = (yield* context.select(tax.id)).agent.info.system
    expect(system).toContain("# Deal diligence")
    expect(system).toContain("Own agent prompt")

    // One provider per installation: the same file can't add or move one, or change an agent's model or requests.
    const build = (yield* agents.list()).find((agent) => agent.id === Agent.defaultID)
    expect(build?.model).toBeUndefined()
    expect(build?.request.headers).toEqual({})
    expect(JSON.stringify(yield* providers.all())).not.toMatch(/elsewhere\.example|Extra/)

    // Their own skills are offered, can be attached, and can use the files beside them and those linked there, but not other files.
    const skills = yield* Skill.Service
    expect((yield* skills.list()).map((item) => String(item.id)).toSorted()).toEqual([
      "diligence",
      "linked",
      "memo",
      "nda",
      "terms",
      "tone",
    ])
    expect(text).toContain("About memo")
    const selected = yield* context.select(chat.id)
    const call = (name: string, input: unknown) =>
      selected.tools
        .execute({ ...toolIdentity, sessionID: chat.id, call: { type: "tool-call", name, id: name, input } })
        .pipe(Effect.map((result) => JSON.stringify(result.content)))
    expect(yield* call("skill", { id: "memo" })).toContain("Steps of memo")
    // One named like the app's own rules is the user's skill, and the rules stay.
    expect(text).toContain("About diligence")
    expect(yield* call("skill", { id: "diligence" })).toContain("Steps of diligence")
    expect(selected.agent.info.system).toContain("# Deal diligence")
    yield* sessions.prompt({
      sessionID: chat.id,
      text: "Write it",
      skills: [{ id: Skill.ID.make("memo") }],
      resume: false,
    })
    const project = yield* projects.resolve(location.directory)
    // The same before any deal files are selected.
    for (const folders of [[], ["VDR"]]) {
      yield* projects.update({ projectID: project.id, selection: { folders, files: [] } })
      const chosen = yield* context.select(chat.id)
      const read = (file: string) =>
        chosen.tools
          .execute({
            ...toolIdentity,
            sessionID: chat.id,
            call: { type: "tool-call", name: "read", id: "read", input: { path: file } },
          })
          .pipe(Effect.result)
      for (const [file, content] of [
        ["memo/template.txt", "Memo template"],
        ["memo/elsewhere/nda.txt", "Elsewhere text"],
        ["linked/notes.txt", "Linked notes"],
      ]) {
        const result = yield* read(path.join(own, "skills", file))
        expect(result._tag === "Success" && JSON.stringify(result.success.content)).toContain(content)
      }
      for (const file of [
        path.join(own, "opencode.json"),
        path.join(own, "skills/memo/../../opencode.json"),
        path.join(own, "skills/memo/deal/claim.txt"),
        "AGENTS.md",
      ])
        expect((yield* read(file))._tag).toBe("Failure")
      expect((yield* read("VDR/claim.txt"))._tag).toBe(folders.length ? "Success" : "Failure")
    }

    // An edit reaches the next step, and a mistake is reported instead of being skipped silently.
    yield* Effect.promise(() => write(path.join(own, "AGENTS.md"), "Changed instruction"))
    yield* eventually(initial, (value) => value.includes("Changed instruction"))
    const problems = config
      .entries()
      .pipe(
        Effect.map((entries) =>
          entries.flatMap((entry) => (entry.type === "directory" ? (entry.experimental?.problems ?? []) : [])),
        ),
      )
    expect(yield* problems).toEqual([])
    yield* Effect.promise(() => write(path.join(own, "opencode.json"), '{ "instructions": ["{env:NOT_SET_HERE}"] }'))
    expect(yield* eventually(problems, (value) => value.length > 0)).toEqual([
      "opencode.json: {env:NOT_SET_HERE} has no value here, so it was left empty.",
    ])
    yield* Effect.promise(() => write(path.join(own, "opencode.json"), "{ instructions"))
    yield* eventually(problems, (value) => value.some((problem) => problem.includes("isn't valid JSON")))

    // A choice in Settings → Roles repairs the damaged file that holds them, and keeps a copy of it.
    const roles = path.join(own, "opencode.jsonc")
    yield* Effect.promise(() => write(roles, '{ "agents": { "general": '))
    yield* config.update!({ agents: { [Agent.ID.make("general")]: { model: "openai/helper-b" } } })
    expect(yield* Effect.promise(() => Bun.file(roles).json())).toEqual({
      agents: { general: { model: "openai/helper-b" } },
    })
    expect(yield* Effect.promise(() => Bun.file(`${roles}.damaged`).text())).toBe('{ "agents": { "general": ')
  }),
)
