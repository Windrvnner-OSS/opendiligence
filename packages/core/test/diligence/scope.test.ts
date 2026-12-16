import { LayerNode } from "@opencode/util/effect/layer-node"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { Ripgrep } from "@opencode/core/ripgrep"
import { Search } from "@opencode/core/diligence/search"
import { tempLocationLayer } from "../fixture/location"
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Diligence } from "@opencode/core/diligence/scope"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Project.node, Environment.node, Ripgrep.node]), [
    Location.node.replace(tempLocationLayer),
  ]),
)
it.live("Atlas sees only selected folders", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const rg = yield* Ripgrep.Service
    const environment = yield* Environment.Service
    const glob = (scope: Diligence.Scope) =>
      Search.glob({ scope, rg, environment, pattern: "**/*", limit: 100 }).pipe(
        Effect.map((items) => items.map((item) => item.path.split(path.sep).join("/"))),
      )
    const root = path.join(tmp.path, "Atlas")
    const beacon = path.join(tmp.path, "Beacon")
    yield* Effect.promise(async () => {
      for (const deal of [root, beacon]) {
        if (process.env.DILIGENCE_FIXTURES) {
          await fs.cp(path.join(process.env.DILIGENCE_FIXTURES, path.basename(deal)), deal, { recursive: true })
        } else {
          for (const name of ["VDR/CIM.pdf", "VDR/Financial/Revenue.xlsx", "Fees/Fees.txt", "Private.txt"])
            await Bun.write(path.join(deal, name), path.basename(deal))
        }
        await fs.mkdir(path.join(deal, "Q&A"), { recursive: true })
      }
      if (!process.env.DILIGENCE_FIXTURES) await Bun.write(path.join(beacon, "Q&A/Log.xlsx"), "Beacon")
      await fs.symlink(beacon, path.join(root, "VDR/outside"), "junction")
    })
    const empty = { projectId: "Atlas", root, folders: [], files: [], revision: "1" }
    expect(yield* glob(empty)).toEqual([])
    const atlas = { ...empty, folders: ["VDR", "Q&A"] }
    const hits = yield* glob(atlas)
    expect(hits.sort()).toEqual(["VDR/CIM.pdf", "VDR/Financial/Revenue.xlsx"])
    yield* Effect.promise(async () => {
      for (const name of ["Private.txt", "Fees/Fees.txt", "VDR/outside/VDR/CIM.pdf", "../Beacon/VDR/CIM.pdf"]) {
        await expect(Diligence.resolveRead(atlas, name)).rejects.toThrow()
        await expect(Diligence.attachment(atlas, pathToFileURL(path.resolve(root, name)).href)).rejects.toThrow()
      }
      expect(await Diligence.attachment(atlas, pathToFileURL(path.join(root, "VDR/CIM.pdf")).href)).toBe(
        path.join(root, "VDR/CIM.pdf"),
      )
      await fs.rename(path.join(beacon, "Q&A/Log.xlsx"), path.join(beacon, "Log.xlsx"))
    })
    for (const root of [atlas.root, beacon]) {
      yield* Effect.promise(() => Bun.write(path.join(root, "VDR/claim.txt"), path.basename(root) + " unique phrase"))
      const hits = yield* Search.grep({
        scope: { ...atlas, root, projectId: path.basename(root) },
        rg,
        environment,
        pattern: "unique phrase",
        limit: 10,
      })
      expect(hits).toHaveLength(1)
      expect(JSON.stringify(hits)).toContain(path.basename(root) + " unique phrase")
    }
    const log = { ...empty, root: beacon, projectId: "Beacon", files: ["Log.xlsx"] }
    expect(yield* glob(log)).toEqual(["Log.xlsx"])
    yield* Effect.promise(async () => {
      expect(await Diligence.resolveRead(log, "Log.xlsx")).toBe(path.join(beacon, "Log.xlsx"))
      await expect(Diligence.resolveRead(log, "Private.txt")).rejects.toThrow()
      await expect(Diligence.resolveRead({ ...log, files: [] }, "Log.xlsx")).rejects.toThrow()
    })
  }),
)
it.live("ordinary folders keep independent selections and revisions", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const a = yield* tmpdirScoped()
    const b = yield* tmpdirScoped()
    const atlas = yield* projects.resolve(AbsolutePath.make(a.path))
    const beacon = yield* projects.resolve(AbsolutePath.make(b.path))
    expect(atlas.id).not.toBe(beacon.id)
    const selection = { files: ["Log.xlsx"], folders: [] }
    const saved = yield* projects.update({ projectID: beacon.id, selection })
    const list = yield* projects.list()
    expect(list.find((p) => p.id === beacon.id)?.selection).toMatchObject(selection)
    expect(list.find((p) => p.id === atlas.id)?.selection).toBeUndefined()
    const cleared = yield* projects.update({ projectID: beacon.id, selection: { files: [], folders: [] } })
    expect(cleared.selection?.revision).not.toBe(saved.selection?.revision)
  }),
)

// Core selects its runtime profile at startup. Keep the suite's shared module registry untouched.
test("Rune sidecar enforces project access during a session", async () => {
  const child = Bun.spawn([process.execPath, "test", "--timeout", "25000", "./test/diligence/sidecar.ts"], {
    env: { ...process.env, OPENCODE_CLIENT: "desktop" },
    stderr: "pipe",
  })
  const output = await new Response(child.stderr).text()
  expect(await child.exited, output).toBe(0)
}, 30000)
