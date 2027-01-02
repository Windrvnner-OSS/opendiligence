import { LayerNode } from "@opencode/util/effect/layer-node"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { Ripgrep } from "@opencode/core/ripgrep"
import { tempLocationLayer } from "../fixture/location"
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, Exit, Scheduler } from "effect"
import { Database } from "@opencode/core/database/database"
import { Template } from "@opencode/core/diligence/qa/template"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Diligence } from "@opencode/core/diligence/scope"
import { installation, runInstalled } from "../fixture/installed"
import { tmpdir, tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Project.node, Database.node, KV.node, Environment.node, Ripgrep.node]), [
    Location.node.replace(tempLocationLayer),
  ]),
)
it.live("Atlas sees only selected folders", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const rg = yield* Ripgrep.Service
    const environment = yield* Environment.Service
    const glob = (scope: Diligence.Scope, pattern = "**/*", dir = ".") =>
      Effect.gen(function* () {
        const targets = yield* Effect.promise(async () =>
          Diligence.searchTargets(scope, await Diligence.targets(scope, dir), pattern, false),
        )
        const items = yield* rg.glob({ cwd: scope.root, targets, environment, pattern, limit: 100 })
        return items.map((item) => item.path.split(path.sep).join("/"))
      })
    const grep = (scope: Diligence.Scope, pattern: string, include?: string, dir = ".") =>
      Effect.gen(function* () {
        const targets = yield* Effect.promise(async () =>
          Diligence.searchTargets(scope, await Diligence.targets(scope, dir), include),
        )
        return yield* rg.grep({ cwd: scope.root, targets, environment, pattern, include, limit: 100 })
      })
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
    const empty = { projectId: "Atlas", root, folders: [], files: [], logs: [], revision: "1" }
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
      const hits = yield* grep({ ...atlas, root, projectId: path.basename(root) }, "unique phrase")
      expect(hits).toHaveLength(1)
      expect(JSON.stringify(hits)).toContain(path.basename(root) + " unique phrase")
    }
    yield* Effect.promise(async () => {
      await Bun.write(path.join(root, "VDR/Financial/Revenue.txt"), "Atlas search marker")
      await Bun.write(path.join(root, "Fees/Financial/Revenue.txt"), "Atlas search marker")
      await Bun.write(path.join(root, "Fees/Financial/Revenue.xlsx"), "Excluded")
      await Bun.write(path.join(root, "Log.md"), "Atlas search marker")
    })
    const mixed = { ...atlas, files: ["Log.md"] }
    for (const [pattern, expected] of [
      ["**/*.xlsx", ["VDR/Financial/Revenue.xlsx"]],
      ["VDR/**/*.xlsx", ["VDR/Financial/Revenue.xlsx"]],
      ["*/Financial/*.xlsx", ["VDR/Financial/Revenue.xlsx"]],
      ["**/VDR/**/*.xlsx", ["VDR/Financial/Revenue.xlsx"]],
      ["Financial/*.xlsx", []],
      ["Fees/**/*.xlsx", []],
      ["Log.md", ["Log.md"]],
    ] as const) {
      expect(yield* glob(mixed, pattern), pattern).toEqual([...expected])
      const matches = yield* grep(mixed, "search marker", pattern.replace("xlsx", "txt"))
      expect(
        matches.map((x) => x.entry.path.split(path.sep).join("/")),
        pattern,
      ).toEqual(expected.map((p) => p.replace("xlsx", "txt")))
    }
    expect(yield* grep(mixed, "search marker", undefined, "Fees")).toEqual([])
    expect(yield* glob(mixed, "**/*", "VDR/outside")).toEqual([])
    expect(yield* glob(mixed, "**/*.xlsx", "VDR/Financial")).toEqual(["VDR/Financial/Revenue.xlsx"])
    const log = { ...empty, root: beacon, projectId: "Beacon", files: ["Log.xlsx"] }
    expect(yield* glob(log)).toEqual(["Log.xlsx"])
    yield* Effect.promise(async () => {
      expect(await Diligence.resolveRead(log, "Log.xlsx")).toBe(path.join(beacon, "Log.xlsx"))
      await expect(Diligence.resolveRead(log, "Private.txt")).rejects.toThrow()
      await expect(Diligence.resolveRead({ ...log, files: [] }, "Log.xlsx")).rejects.toThrow()
    })
  }),
)
// Windows keeps a project folder's typed casing when it differs from the disk only in case (FSUtil resolve),
// while realpath returns the disk's casing.
test.skipIf(process.platform !== "win32")("a project folder opened in another case reads its selection", async () => {
  await using tmp = await tmpdir()
  const parent = await fs.realpath(tmp.path)
  await Bun.write(path.join(parent, "Atlas", "VDR", "Model.xlsx"), "model")
  const root = path.join(parent, "atlas")
  const scope = { projectId: "Atlas", root, folders: ["VDR"], files: [], logs: [], revision: "1" }
  expect(await Diligence.resolveRead(scope, "VDR/Model.xlsx")).toBe(path.join(root, "VDR", "Model.xlsx"))
  expect(await Diligence.resolveRead(scope, "VDR")).toBe(path.join(root, "VDR"))
})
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
    const restored = yield* projects.update({ projectID: beacon.id, selection })
    expect(restored.selection?.revision).toBe(cleared.selection?.revision)
    // Whichever edit lands second drops the other folder, so the old binding must retire.
    const changes = yield* Effect.all(
      ["VDR", "Fees"].map((folder) =>
        projects.update({ projectID: beacon.id, selection: { files: selection.files, folders: [folder] } }),
      ),
      { concurrency: "unbounded" },
    ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 6))
    expect(changes[0].selection?.revision).not.toBe(changes[1].selection?.revision)
  }),
)

it.live("web access is off until set, and survives changes to files and the log", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const files = ["Log.xlsx"]
    const set = (selection: NonNullable<Project.UpdateInput["selection"]>) =>
      projects.update({ projectID: project.id, selection }).pipe(Effect.map((saved) => saved.selection))
    const initial = yield* set({ files, folders: [] })
    expect(initial?.experimental).toBeUndefined()
    const on = yield* set({ files, folders: [], experimental: { web: true } })
    expect(on?.experimental).toEqual({ web: true })
    expect(on?.revision).toBe(initial?.revision)
    expect((yield* set({ files, folders: ["VDR"] }))?.experimental).toEqual({ web: true })
    const qa = { file: "Log.xlsx", sheet: "Questions", create: false }
    expect((yield* set({ files, folders: ["VDR"], experimental: { qa: [qa] } }))?.experimental).toMatchObject({
      qa: [qa],
      web: true,
    })
    expect((yield* set({ files, folders: ["VDR"], experimental: { qa: [] } }))?.experimental).toEqual({ web: true })
    const saved = (yield* projects.list()).find((p) => p.id === project.id)
    expect(saved?.selection?.experimental).toEqual({ web: true })
    const off = yield* set({ files, folders: ["VDR"], experimental: { web: false } })
    expect(off?.experimental).toBeUndefined()
    expect(off?.revision).toBe(initial?.revision)
  }),
)

it.live("a writable log survives access additions, and another one can take its place", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const files = Array.from({ length: 250 }, (_, i) => `Workbook ${i + 1}.xlsx`)
    const first = { file: files[0]!, sheet: "Questions", create: false }
    const second = { file: files[249]!, sheet: "Requests", create: false }
    const set = (selection: NonNullable<Project.UpdateInput["selection"]>) =>
      projects.update({ projectID: project.id, selection })
    const original = yield* set({ files, folders: [], experimental: { qa: [first] } })
    const replaced = yield* set({ files, folders: [], experimental: { qa: [second] } })
    expect(replaced.selection?.experimental?.qa).toMatchObject([second])
    const revision = (project: Project.Info) => project.selection?.experimental?.qa?.[0]?.revision
    expect(revision(replaced)).not.toBe(revision(original))
    expect(replaced.selection?.revision).toBe(original.selection?.revision)
    expect(replaced.selection?.files).toEqual(files)
    const expanded = yield* set({ files, folders: ["VDR"] })
    expect(expanded.selection?.experimental?.qa).toEqual(replaced.selection?.experimental?.qa)
    const saved = (yield* projects.list()).find((p) => p.id === project.id)
    expect(saved?.selection?.experimental?.qa).toEqual(replaced.selection?.experimental?.qa)
    const other = yield* set({ files, folders: ["VDR"], experimental: { qa: [{ ...second, sheet: "Answers" }] } })
    expect(other.selection?.experimental?.qa).toMatchObject([{ sheet: "Answers" }])
    expect(revision(other)).not.toBe(revision(replaced))
    const cleared = yield* set({ files, folders: ["VDR"], experimental: { qa: [] } })
    expect(cleared.selection?.experimental).toBeUndefined()
    expect(cleared.selection?.files).toEqual(files)
    yield* set({ files, folders: ["VDR"], experimental: { qa: [second] } })
    const revoked = yield* set({ files: files.slice(0, -1), folders: ["VDR"] })
    expect(revoked.selection?.experimental).toBeUndefined()
  }),
)

it.live("saveLog refuses when the log setting changed meanwhile", () =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const kv = yield* KV.Service
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const scope = Diligence.current(db, project.id, project.canonical)
    const log = { file: "Log.xlsx", sheet: "Requests", create: false }
    const set = (qa: typeof log | null) =>
      projects
        .update({
          projectID: project.id,
          selection: { files: [log.file], folders: [], experimental: { qa: qa ? [qa] : [] } },
        })
        .pipe(Effect.andThen(scope))
    const other = { ...log, sheet: "Answers" }
    for (const [before, meanwhile] of [
      [null, other],
      [other, { ...other, sheet: "Questions" }],
      [other, null],
    ]) {
      const approved = yield* set(before)
      const changed = yield* set(meanwhile)
      expect(Exit.hasInterrupts(yield* Diligence.saveLog(kv, approved, log).pipe(Effect.exit))).toBe(true)
      expect(yield* scope).toEqual(changed)
    }
    const revision = yield* Diligence.saveLog(kv, yield* scope, log)
    // Restore finds its backup by the revision, so a new column map keeps it.
    const mapped = { ...log, columns: Template.columns }
    expect(yield* Diligence.saveLog(kv, yield* scope, mapped)).toBe(revision)
    expect((yield* scope).logs).toEqual([{ ...mapped, revision }])
  }),
)

it.live("adding access keeps running chats valid, and removing it does not", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const folder = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(folder.path))
    const select = (files: string[]) => projects.update({ projectID: project.id, selection: { files, folders: [] } })
    const initial = yield* select(["First.xlsx", "Second.xlsx"])
    const added = yield* select(["First.xlsx", "Second.xlsx", "Third.xlsx"])
    expect(added.selection?.revision).toBe(initial.selection?.revision)
    const removed = yield* select(["First.xlsx", "Third.xlsx", "Fourth.xlsx"])
    expect(removed.selection?.revision).not.toBe(added.selection?.revision)
    const unchanged = yield* select(["Fourth.xlsx", "Third.xlsx", "First.xlsx"])
    expect(unchanged.selection?.revision).toBe(removed.selection?.revision)
  }),
)

// The installed child only reports failures to its parent. Register engine skips here too,
// and keep the two long model runs off the access checks' deadline.
const office = process.env.OPENDILIGENCE_OFFICE_ENGINE
const calc = process.env.OPENDILIGENCE_CALC_DIR
const models = [
  { pattern: "read shows original VBA", skip: !office || !calc },
  { pattern: "only a human can enable embedded routines", skip: !calc },
  {
    pattern: "financial models use full-precision cells",
    name: office ? undefined : "calculator labels estimates and incomplete sources (PDF and text only)",
    skip: false,
  },
  { pattern: "financial models retain separate working copies", skip: !calc },
  { pattern: "manual refresh prepares changed documents", skip: false },
  { pattern: "closing a deal stops an in-flight preparation", skip: false },
]

async function sidecar(pattern: string) {
  await using app = await installation()
  await runInstalled(app.file, ["-t", pattern, "./test/diligence/sidecar.ts"], {
    // This sidecar case boots the service and completes two real document scans.
    timeout: calc ? 180000 : pattern === "manual refresh prepares changed documents" ? 45000 : 25000,
    env: { ...process.env, OPENCODE_CLIENT: undefined },
  })
}

test(
  "Rune sidecar enforces project access",
  () => sidecar(`^(?!${models.map((model) => model.pattern).join("|")})`),
  300_000,
)
for (const model of models) {
  test.skipIf(model.skip)(`Rune sidecar: ${model.name ?? model.pattern}`, () => sidecar(`^${model.pattern}`), 300_000)
}

test("the installed app loads the user's own files and none from a deal folder", async () => {
  await using app = await installation()
  await runInstalled(app.file, ["./test/diligence/own-files.ts"])
}, 300_000)

test("the installed app connects the user's own MCP servers and none from a deal folder", async () => {
  await using app = await installation({ credentialID: "cred_fixture" })
  await runInstalled(app.file, ["./test/diligence/own-mcp.ts"])
}, 300_000)

test("the installed app leaves the user's own MCP servers alone until their settings turn MCP on", async () => {
  await using app = await installation()
  await runInstalled(app.file, ["./test/diligence/own-mcp-off.ts"])
}, 300_000)
