import { expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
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
