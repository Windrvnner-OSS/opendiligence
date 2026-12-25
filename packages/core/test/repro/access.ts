import path from "node:path"
import fs from "node:fs/promises"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
import { AbsolutePath } from "@opencode/core/schema"
import { Config } from "@opencode/core/config"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionExecution } from "@opencode/core/session/execution"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Bus } from "@opencode/core/bus"
import { offlineModels } from "../fixture/models"
import { promptLocationNode } from "../fixture/prompt-location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { toolIdentity } from "../lib/tool"

const room = await tmpdir("deal-")
const make = () =>
  testEffect(
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        KV.node,
        Project.node,
        Session.node,
        SessionContext.node,
        PluginSupervisor.node,
        Plugin.node,
        Location.node,
        Bus.node,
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
const it = make()
const out = (label: string, value: unknown) =>
  console.log(
    `\n### ${label}\n${typeof value === "string" ? value.replaceAll(room.path, "<ROOT>") : JSON.stringify(value, null, 1).replaceAll(room.path, "<ROOT>")}`,
  )
const at = (file: string) => path.join(room.path, file)
const write = (file: string, text: string | Uint8Array) => Effect.promise(() => Bun.write(at(file), text))
const setup = (folders: string[], files: string[] = []) =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const context = yield* SessionContext.Service
    const location = yield* Location.Service
    yield* Plugin.awaitActivation
    const project = yield* projects.resolve(location.directory)
    const select = (folders: string[], files: string[] = []) =>
      projects.update({ projectID: project.id, selection: { folders, files } })
    if (folders.length || files.length) yield* select(folders, files)
    const lead = yield* sessions.create({ location })
    const call = (name: string, input: unknown) =>
      Effect.gen(function* () {
        const selected = yield* context.select(lead.id)
        const r = yield* selected.tools
          .execute({ ...toolIdentity, sessionID: lead.id, call: { type: "tool-call", name, id: name, input } })
          .pipe(Effect.result)
        return r._tag === "Failure"
          ? `FAILURE: ${(r.failure as Error).message}`
          : (r.success.content ?? []).map((c: any) => c.text ?? JSON.stringify(c)).join("\n") + (process.env.META && name !== "deal_changes_raw" ? "\nUSER SEES: " + JSON.stringify((r.success.metadata as any)?.warning ?? null) : "")
      })
    const show = (label: string, name: string, input: unknown) =>
      call(name, input).pipe(Effect.tap((t) => Effect.sync(() => out(`${label}  ${name} ${JSON.stringify(input)}`, t))))
    return { call, show, select, project }
  })
const only = process.env.CLAIM

if (only === "6")
  it.live("claim 6", () =>
    Effect.gen(function* () {
      yield* write("VDR/CIM.txt", "Atlas revenue 10")
      yield* write("Outside/Legal/SPA.txt", "Atlas consent clause")
      yield* write("Outside/Fees.txt", "Atlas fee 3")
      // Shell link header: size 0x4C + CLSID, then empty.
      const lnk = new Uint8Array(76)
      lnk.set([0x4c, 0, 0, 0, 1, 0x14, 2, 0, 0, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0x46])
      yield* write("VDR/Contracts.lnk", lnk)
      yield* Effect.promise(() => fs.symlink(at("Outside/Legal"), at("VDR/Legal")))
      yield* Effect.promise(() => fs.symlink(at("Outside/Fees.txt"), at("VDR/Fees.txt")))
      yield* Effect.promise(() => fs.mkdir(at("VDR/OnlyLinks")))
      yield* Effect.promise(() => fs.symlink(at("Outside/Legal"), at("VDR/OnlyLinks/Legal")))
      // a link that stays inside the selected folder
      yield* Effect.promise(() => fs.symlink(at("VDR/CIM.txt"), at("VDR/CIM latest.txt")))
      yield* Effect.promise(() => fs.symlink(at("Outside"), at("Linked top folder")))
      const { show, select } = yield* setup(["VDR"])
      yield* show("", "read", { path: "VDR" })
      yield* show("folder of links only", "read", { path: "VDR/OnlyLinks" })
      yield* show("", "glob", { pattern: "**/*" })
      yield* show("", "glob", { pattern: "**/*", hidden: true })
      yield* show("named", "glob", { pattern: "**/*SPA*" })
      yield* show("", "grep", { pattern: "Atlas" })
      yield* show("", "grep", { pattern: "consent" })
      yield* show("linked folder", "read", { path: "VDR/Legal" })
      yield* show("linked folder", "glob", { path: "VDR/Legal", pattern: "**/*" })
      yield* show("linked folder", "grep", { path: "VDR/Legal", pattern: "consent" })
      yield* show("linked file", "read", { path: "VDR/Fees.txt" })
      yield* show(".lnk", "read", { path: "VDR/Contracts.lnk" })
      yield* show("all", "deal_changes", {})
      yield* select(["VDR", "Linked top folder"])
      yield* show("a linked folder that is itself selected", "read", { path: "." })
      yield* show("a linked folder that is itself selected", "glob", { pattern: "**/*" })
    }),
  )

if (only === "7")
  it.live("claim 7", () =>
    Effect.gen(function* () {
      yield* write("VDR/CIM.txt", "one")
      yield* write("VDR/Legal/SPA.txt", "two")
      yield* write("VDR/Legal/NDA.txt", "two")
      const { show, call, select } = yield* setup(["VDR"])
      yield* show("FIRST CHECK, straight after the folder is selected", "deal_changes", {})
      yield* write("VDR/CIM.txt", "one revised")
      yield* write("VDR/New.txt", "new")
      yield* show("after one revised and one added file", "deal_changes", {})

      yield* Effect.promise(() => fs.chmod(at("VDR/Legal"), 0))
      const seen = yield* Effect.tryPromise(() => fs.readdir(at("VDR/Legal"))).pipe(Effect.result)
      out("can this process list VDR/Legal?", seen._tag)
      yield* show("VDR/Legal cannot be listed (files are still there)", "deal_changes", {})
      yield* show("same moment", "glob", { pattern: "**/*" })
      yield* show("same moment", "read", { path: "VDR/Legal" })
      yield* Effect.promise(() => fs.chmod(at("VDR/Legal"), 0o755))
      yield* show("listable again", "deal_changes", {})

      // never listable since it arrived
      yield* write("VDR/Tax/Return.txt", "three")
      yield* Effect.promise(() => fs.chmod(at("VDR/Tax"), 0))
      yield* show("a NEW subfolder VDR/Tax arrives and cannot be listed", "deal_changes", {})
      yield* write("HR/Staff.txt", "three")
      yield* Effect.promise(() => fs.chmod(at("HR"), 0))
      yield* select(["VDR", "HR"])
      yield* show("a NEW selected folder HR cannot be listed", "deal_changes", {})
      yield* Effect.promise(() => fs.chmod(at("VDR/Tax"), 0o755))
      yield* Effect.promise(() => fs.chmod(at("HR"), 0o755))
      yield* show("both listable", "deal_changes", {})

      // selection changes while a check runs
      yield* Effect.promise(async () => {
        await fs.mkdir(at("VDR/Bulk"))
        for (let i = 0; i < 8000; i += 200)
          await Promise.all(Array.from({ length: 200 }, (_, j) => fs.writeFile(at(`VDR/Bulk/${i + j}.txt`), "x")))
      })
      const t0 = Date.now()
      const before = JSON.parse((yield* call("deal_changes", {})).split("\nUSER SEES")[0]!)
      const ms = Date.now() - t0
      out(`before: check took ${ms} ms; first page`, { changes: before.changes.length, next: before.next })
      yield* write("Extra.txt", "extra")
      yield* Effect.all(
        [
          show("SELECTION ADDED TO WHILE THE CHECK RUNS", "deal_changes", {}),
          Effect.sleep(Math.max(20, ms / 3)).pipe(Effect.andThen(select(["VDR", "HR"], ["Extra.txt"]))),
        ],
        { concurrency: "unbounded" },
      )
      const after = JSON.parse((yield* call("deal_changes", {})).split("\nUSER SEES")[0]!)
      out("asked again", { changes: after.changes.length, next: after.next, first: after.changes[0] })
    }),
  )
