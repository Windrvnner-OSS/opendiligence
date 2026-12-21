import { expect, test } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { Diligence } from "@opencode/core/diligence/scope"
import { KV } from "@opencode/core/kv"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Project.node, KV.node])))

it.live("a worksheet binding survives added sources but cannot return with a revoked source", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const update = (selection: NonNullable<Project.UpdateInput["selection"]>) =>
      projects.update({ projectID: project.id, selection }).pipe(Effect.map((p) => p.selection))
    const first = { files: ["Ledger.xlsx"], folders: [] }
    const initial = yield* update(first)
    const qa = { file: "Ledger.xlsx", sheet: "Requests", create: false }
    const bound = yield* update({ ...first, experimental: { qa } })
    expect(bound?.experimental?.qa).toMatchObject(qa)
    expect(bound?.revision).toBe(initial?.revision)
    const added = yield* update({ ...first, folders: ["Extra"] })
    expect(added?.experimental?.qa).toEqual(bound?.experimental?.qa)
    const cleared = yield* update({ files: [], folders: ["Extra"] })
    expect(cleared?.experimental).toBeUndefined()
    expect((yield* update(first))?.experimental).toBeUndefined()
    const wrong = yield* update({ ...first, experimental: { qa: { ...qa, file: "Other.xlsx", create: true } } })
    expect(wrong?.experimental).toBeUndefined()
    const folder = { files: [], folders: ["Room"] }
    const create = { file: "Room/QA.xlsx", sheet: "Q&A", create: true }
    expect((yield* update({ ...folder, experimental: { qa: create } }))?.experimental?.qa).toMatchObject(create)
    expect((yield* update({ ...folder, experimental: { qa: null } }))?.experimental).toBeUndefined()
  }),
)

it.live("projects retain existing stored workbook bindings and grant revisions", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const kv = yield* KV.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const key = JSON.stringify(["selection", project.id, project.canonical])
    const access = { files: ["Ledger.xlsx"], folders: [], revision: "existing-access" }
    const qa = { file: "Ledger.xlsx", sheet: "Requests", create: false, revision: "existing-workbook" }
    yield* kv.set(key, { ...access, qa })

    const listed = (yield* projects.list()).find((entry) => entry.id === project.id)
    expect(listed?.selection).toEqual({ ...access, experimental: { qa } })
    const updated = yield* projects.update({
      projectID: project.id,
      selection: { files: access.files, folders: ["VDR"] },
    })
    expect(updated.selection).toEqual({ ...access, folders: ["VDR"], experimental: { qa } })
    expect(yield* kv.get(key)).toEqual({ ...access, folders: ["VDR"], qa })
  }),
)

const columns = {
  number: "Q #",
  raised: null,
  party: null,
  category: null,
  status: "Status",
  priority: null,
  question: "Questions",
  date: null,
  answer: "Response",
  reference: null,
}

it.live("a column change is saved and keeps the log's revision", () =>
  Effect.gen(function* () {
    const projects = yield* Project.Service
    const kv = yield* KV.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const log = { file: "Ledger.xlsx", sheet: "Requests", create: false }
    const save = (qa: typeof log & { columns?: typeof columns }) =>
      projects
        .update({ projectID: project.id, selection: { files: [log.file], folders: [], experimental: { qa } } })
        .pipe(
          Effect.andThen(projects.list()),
          Effect.map((list) => list.find((entry) => entry.id === project.id)?.selection?.experimental?.qa),
        )
    const first = yield* save(log)
    // Restore finds its backup by the revision.
    const backup = WorkbookFiles.backupKey({ projectId: project.id, root: project.canonical })
    yield* kv.set(backup, "backup")
    for (const qa of [{ ...log, columns }, { ...log, columns: { ...columns, status: "State" } }, log])
      expect(yield* save(qa)).toEqual({ ...qa, revision: first!.revision })
    expect(yield* kv.get(backup)).toBe("backup")
    expect((yield* save({ ...log, sheet: "Other", columns }))?.revision).not.toBe(first!.revision)
    expect(yield* kv.get(backup)).toBeUndefined()
  }),
)

const checked = "a changed column map is checked against the workbook"
if (Diligence.desktop)
  it.live(checked, () =>
    Effect.gen(function* () {
      const projects = yield* Project.Service
      const kv = yield* KV.Service
      const dir = yield* tmpdirScoped()
      const project = yield* projects.resolve(AbsolutePath.make(dir.path))
      const access = { files: ["Ledger.xlsx"], folders: [] }
      const qa = { file: "Ledger.xlsx", sheet: "Requests", create: false, columns }
      const stored = { ...access, revision: "access", qa: { ...qa, revision: "log" } }
      const key = JSON.stringify(["selection", project.id, project.canonical])
      yield* kv.set(key, stored)
      const save = (columns: typeof qa.columns) =>
        projects.update({
          projectID: project.id,
          selection: { ...access, experimental: { qa: { ...qa, columns } } },
        })
      expect((yield* save({ ...columns })).selection?.experimental?.qa).toEqual(stored.qa)
      // This process has no workbook component, so a check can only fail.
      expect(yield* save({ ...columns, answer: "Reply" }).pipe(Effect.flip)).toMatchObject({ unavailable: true })
      expect(yield* kv.get(key)).toEqual(stored)
    }),
  )
else
  test(checked, async () => {
    // Core selects its runtime profile at startup.
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--preload",
        "./test/diligence/preload.ts",
        "--timeout",
        "25000",
        "-t",
        checked,
        import.meta.path,
      ],
      { stderr: "pipe" },
    )
    const output = await new Response(child.stderr).text()
    expect(await child.exited, output).toBe(0)
  })
