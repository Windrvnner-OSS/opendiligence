import { expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Project.node])))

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
    const bound = yield* update({ ...first, qa })
    expect(bound?.qa).toMatchObject(qa)
    expect(bound?.revision).toBe(initial?.revision)
    const added = yield* update({ ...first, folders: ["Extra"] })
    expect(added?.qa).toEqual(bound?.qa)
    const cleared = yield* update({ files: [], folders: ["Extra"] })
    expect(cleared?.qa).toBeUndefined()
    expect((yield* update(first))?.qa).toBeUndefined()
    const wrong = yield* update({ ...first, qa: { ...qa, file: "Other.xlsx", create: true } })
    expect(wrong?.qa).toBeUndefined()
    const folder = { files: [], folders: ["Room"] }
    const create = { file: "Room/QA.xlsx", sheet: "Q&A", create: true }
    expect((yield* update({ ...folder, qa: create }))?.qa).toMatchObject(create)
    expect((yield* update({ ...folder, qa: null }))?.qa).toBeUndefined()
  }),
)
