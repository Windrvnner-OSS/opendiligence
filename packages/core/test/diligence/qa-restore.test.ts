import { expect } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { WorkbookRestore } from "@opencode/core/diligence/qa/restore"
import { Session } from "@opencode/schema/session"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Global.node, Database.node, KV.node, Project.node]), [
    Global.node.replace(
      Layer.unwrap(Effect.map(tmpdirScoped().pipe(Effect.orDie), (dir) => Global.layerWith({ data: dir.path }))),
    ),
  ]),
)

it.live("keeps the previous recovery copy on transaction failure and retires committed copies on revocation", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const kv = yield* KV.Service
    const { db } = yield* Database.Service
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const file = "Working.xlsx"
    const qa = { file, sheet: "Questions", create: false }
    const selected = (yield* projects.update({
      projectID: project.id,
      selection: { files: [file], folders: [], experimental: { qa } },
    })).selection!
    const { experimental, ...access } = selected
    const scope = { ...access, qa: experimental!.qa, projectId: project.id, root: project.canonical }
    const dest = path.join(scope.root, file)
    fs.writeFileSync(dest, "first")
    const save = (bytes: string) =>
      WorkbookFiles.install(scope, [WorkbookFiles.read(scope, file).pin], Buffer.from(bytes), global.data)!
    const session = Session.ID.make("ses_restore")
    const first = save("second")
    yield* db.transaction(() => WorkbookRestore.remember(kv, scope, session, first))
    const key = WorkbookFiles.backupKey(scope)
    const before = yield* kv.get(key)
    const second = save("third")
    const backups = path.join(global.data, "qa-backups")
    yield* db
      .transaction(() =>
        WorkbookRestore.remember(kv, scope, session, second).pipe(Effect.andThen(Effect.fail("rollback"))),
      )
      .pipe(Effect.flip)
    expect(yield* kv.get(key)).toEqual(before)
    expect(fs.readdirSync(backups).sort()).toEqual([first.backup, second.backup].sort())

    const current = yield* db.transaction(() => WorkbookRestore.remember(kv, scope, session, second))
    yield* WorkbookRestore.retire(global.data, current.previous)
    expect(fs.readdirSync(backups)).toEqual([second.backup])

    yield* projects.update({ projectID: project.id, selection: { files: [], folders: [] } })
    expect(yield* kv.get(key)).toBeUndefined()
    expect(fs.readdirSync(backups)).toEqual([])
    expect(fs.readFileSync(dest, "utf8")).toBe("third")
  }),
)
