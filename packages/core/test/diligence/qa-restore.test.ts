import { expect, test } from "bun:test"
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
import { SessionMessage } from "@opencode/core/session/message"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { WorkbookRestore } from "@opencode/core/diligence/qa/restore"
import { Session } from "@opencode/schema/session"
import { tmpdir, tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Global.node, Database.node, KV.node, Project.node]), [
    Global.node.replace(
      Layer.unwrap(Effect.map(tmpdirScoped().pipe(Effect.orDie), (dir) => Global.layerWith({ data: dir.path }))),
    ),
  ]),
)

it.live("keeps recovery across rollback and unrelated withdrawal until the bound log is revoked", () =>
  Effect.gen(function* () {
    const from = performance.now()
    const mark = (name: string) => {
      if (process.platform === "win32")
        fs.appendFileSync("D:/a/_temp/qat.txt", `QAT ${new Date().toISOString().slice(11, 19)} ${((performance.now() - from) / 1000).toFixed(1)}s ${name}\n`)
    }
    mark("start")
    const global = yield* Global.Service
    const kv = yield* KV.Service
    const { db } = yield* Database.Service
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    mark("resolved")
    const file = "Working.xlsx"
    const qa = { file, sheet: "Questions", create: false }
    const selected = (yield* projects.update({
      projectID: project.id,
      selection: { files: [file, "Notes.txt"], folders: [], experimental: { qa } },
    })).selection!
    const { experimental, ...access } = selected
    const scope = { ...access, qa: experimental!.qa, projectId: project.id, root: project.canonical }
    const dest = path.join(scope.root, file)
    fs.writeFileSync(dest, "first")
    const session = Session.ID.make("ses_restore")
    mark("updated")
    const save = Effect.fnUntraced(function* (bytes: string, rollback: boolean) {
      const pins = [(yield* Effect.promise(() => WorkbookFiles.read(scope, file))).pin]
      const staged = yield* Effect.promise(() => WorkbookFiles.prepare(scope, pins, Buffer.from(bytes)))
    mark("prepared")
      const call = { sessionID: session, messageID: SessionMessage.ID.make("msg_" + bytes), id: "call_" + bytes }
      const pending = yield* db.transaction(() => WorkbookRestore.begin(kv, scope, call, staged))
    mark("begun")
      const lock = yield* Effect.promise(async () => {
        await WorkbookFiles.backup(global.data, staged, await WorkbookFiles.verify(scope, pins))
        return WorkbookFiles.settle(scope, pins, staged)
      })
    mark("settled")
      return yield* db
        .transaction(() =>
          Effect.gen(function* () {
            yield* Effect.promise(() => WorkbookFiles.commit(scope, pins, staged))
            const saved = yield* WorkbookRestore.finish(kv, scope, pending)
            if (rollback) return yield* Effect.fail("rollback")
            return saved
          }),
        )
        .pipe(Effect.ensuring(Effect.promise(async () => lock?.close())))
    })
    yield* save("second", false)
    mark("saved")
    const key = WorkbookFiles.backupKey(scope)
    const before = yield* kv.get(key)
    const backups = path.join(global.data, "qa-backups")
    expect(yield* save("third", true).pipe(Effect.flip)).toBe("rollback")
    mark("rolled back")
    expect(yield* kv.get(key)).toMatchObject({ previous: before })
    const readBackups = () =>
      fs
        .readdirSync(backups)
        .map((name) => fs.readFileSync(path.join(backups, name), "utf8"))
        .sort()
    expect(readBackups()).toEqual(["first", "second"])

    const narrowed = (yield* projects.update({
      projectID: project.id,
      selection: { files: [file], folders: [] },
    })).selection!
    expect(narrowed.revision).not.toBe(scope.revision)
    expect(narrowed.experimental?.qa).toEqual(scope.qa)
    expect(readBackups()).toEqual(["first", "second"])
    const authorized = { ...scope, ...narrowed, qa: narrowed.experimental!.qa }
    const observed = yield* WorkbookRestore.observe(kv, authorized, session, global.data)
    const current = yield* db.transaction(() => WorkbookRestore.reconcile(kv, authorized, session, observed))
    expect(current?.status).toBe("saved")
    yield* WorkbookRestore.retire(global.data, current?.previous)
    mark("retired")
    expect(readBackups()).toEqual(["second"])

    yield* projects.update({ projectID: project.id, selection: { files: [], folders: [] } })
    expect(yield* kv.get(key)).toBeUndefined()
    expect(fs.readdirSync(backups)).toEqual([])
    expect(fs.readFileSync(dest, "utf8")).toBe("third")
    mark("done")
  }),
)

const original = Buffer.from([0x50, 0x4b, 0x00, 0x01])
const approved = Buffer.from([0x50, 0x4b, 0x00, 0x02])
const pending = Buffer.from([0x50, 0x4b, 0x00, 0x03])
const external = Buffer.from([0x50, 0x4b, 0x00, 0x04])

test.each([
  { scenario: "before-replace", interrupted: approved, recovered: original, backups: [] },
  { scenario: "after-replace", interrupted: pending, recovered: approved, backups: [] },
  { scenario: "after-commit", interrupted: pending, recovered: approved, backups: [] },
  { scenario: "before-commit", interrupted: pending, recovered: approved, backups: [] },
  { scenario: "external-edit", interrupted: pending, recovered: external, backups: [original, approved] },
  { scenario: "revoked", interrupted: pending, recovered: pending, backups: [] },
])("reconciles an interrupted workbook save after a process restart ($scenario)", async (entry) => {
  await using dir = await tmpdir()
  const project = path.join(dir.path, "project")
  const file = path.join(project, "Working.xlsx")
  await fs.promises.mkdir(project)
  await Promise.all([
    fs.promises.writeFile(file, original),
    fs.promises.writeFile(path.join(dir.path, "approved"), approved),
    fs.promises.writeFile(path.join(dir.path, "pending"), pending),
  ])

  const run = async (phase: "interrupt" | "restart", expectedExit: number) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--define",
        "OPENDILIGENCE_BACKEND:true",
        "--define",
        `OPENDILIGENCE_WORKBOOK_SHA256:${JSON.stringify("0".repeat(64))}`,
        path.join(import.meta.dir, "qa-restore-worker.ts"),
        phase,
        entry.scenario,
        dir.path,
      ],
      { cwd: path.join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    )
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(status, stderr + stdout).toBe(expectedExit)
  }

  const backups = path.join(dir.path, "data", "qa-backups")
  const readBackups = async () =>
    (
      await Promise.all(
        (await fs.promises.readdir(backups)).map((name) => fs.promises.readFile(path.join(backups, name))),
      )
    ).sort(Buffer.compare)

  await run("interrupt", 42)
  expect(await fs.promises.readFile(file)).toEqual(entry.interrupted)
  expect(await readBackups()).toEqual(entry.scenario === "before-replace" ? [original] : [original, approved])
  if (entry.scenario === "external-edit") await fs.promises.writeFile(file, external)

  await run("restart", 0)
  expect(await fs.promises.readFile(file)).toEqual(entry.recovered)
  expect(await readBackups()).toEqual([...entry.backups])
  expect((await fs.promises.readdir(project)).sort()).toEqual(["Archive", "Working.xlsx"])
  const dirArchive = path.join(project, "Archive")
  const copies = fs.readdirSync(dirArchive).map((name) => fs.readFileSync(path.join(dirArchive, name)))
  expect(copies.sort(Buffer.compare)).toEqual(entry.scenario === "before-replace" ? [original] : [original, approved])
})
