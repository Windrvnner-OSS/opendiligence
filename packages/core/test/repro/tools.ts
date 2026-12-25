import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { AbsolutePath } from "@opencode/core/schema"
import { Config } from "@opencode/core/config"
import { Document, Info } from "@opencode/schema/config"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionExecution } from "@opencode/core/session/execution"
import { Documents } from "@opencode/core/diligence/documents"
import { SavedText } from "@opencode/core/diligence/saved-text"
import { Database } from "@opencode/core/database/database"
import { offlineModels } from "../fixture/models"
import { promptLocationNode } from "../fixture/prompt-location"
import { testEffect } from "../lib/effect"
import { toolIdentity } from "../lib/tool"

const room = process.env.ROOM!
const plan = JSON.parse(process.env.PLAN!) as {
  selection: { folders: string[]; files: string[] }
  steps: { tool?: string; input?: unknown; sh?: string }[]
}
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Project.node,
      Session.node,
      SessionContext.node,
      PluginSupervisor.node,
      Plugin.node,
      Location.node,
      SavedText.node,
      AppProcess.node,
    ]),
    [
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make(room) })),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Bus.node.replace(Bus.configured({ persist: true })),
      Config.node.replace(
        Config.testLayer([
          new Document({
            type: "document",
            info: new Info({ permissions: [{ action: "read", resource: "*/denied*", effect: "deny" }] }),
          }),
        ]),
      ),
      offlineModels,
    ],
  ),
)
it.live(
  "run",
  () =>
    Effect.gen(function* () {
      const projects = yield* Project.Service
      const sessions = yield* Session.Service
      const context = yield* SessionContext.Service
      const location = yield* Location.Service
      yield* Plugin.awaitActivation
      const project = yield* projects.resolve(location.directory)
      yield* projects.update({ projectID: project.id, selection: plan.selection })
      const lead = yield* sessions.create({ location })
      const selected = yield* context.select(lead.id)
      for (const step of plan.steps) {
        if ((step as any).wait) { yield* Effect.sleep((step as any).wait); console.log('\n(waited ' + (step as any).wait + ' ms)'); continue }
        if (step.sh) {
          const r = Bun.spawnSync(["bash", "-c", step.sh], { cwd: room })
          console.log(`\n$ ${step.sh}\n${r.stdout}${r.stderr}`)
          continue
        }
        const t = performance.now()
        const result = yield* selected.tools
          .execute({
            ...toolIdentity,
            sessionID: lead.id,
            call: { type: "tool-call", id: "c", name: step.tool!, input: step.input },
          })
          .pipe(Effect.provideService(Documents.SlowStart, process.env.SLOW ? 0 : 3), Effect.result)
        console.log(`\n>>> ${step.tool} ${JSON.stringify(step.input)}  (${Math.round(performance.now() - t)} ms)`)
        if (result._tag === "Failure") console.log("FAILED: " + (result.failure as any).message)
        else {
          const content = result.success.content as any
          const parts = typeof content === "string" ? [{ type: "text", text: content }] : content
          for (const p of parts) {
            const text = p.type === "text" ? p.text : JSON.stringify(p).slice(0, 1800)
            console.log(
              text.length > 3000 ? text.slice(0, 1800) + `\n   …[${text.length} chars]…\n` + text.slice(-900) : text,
            )
          }
          console.log("metadata: " + JSON.stringify(result.success.metadata)?.slice(0, 1800))
        }
      }
      expect(true).toBe(true)
    }),
  600_000,
)
