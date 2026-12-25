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
      selection: { files: [file, "Notes.txt"], folders: [], experimental: { qa: [qa] } },
    })).selection!
    const { experimental, ...access } = selected
    const scope = { ...access, logs: experimental!.qa!, projectId: project.id, root: project.canonical }
    const dest = path.join(scope.root, file)
    fs.writeFileSync(dest, "first")
    const session = Session.ID.make("ses_restore")
    const key = WorkbookFiles.backupKey(scope, file)
    const backups = path.join(global.data, "qa-backups")
    // Turns the last save into one from before the update, when Restore used a private copy.
    const older = (original: string) =>
      Effect.gen(function* () {
        const { archive: _, ...saved } = (yield* kv.get(key)) as WorkbookFiles.Prepared
        fs.mkdirSync(backups, { recursive: true, mode: 0o700 })
        fs.writeFileSync(path.join(backups, saved.backup), original, { mode: 0o600 })
        yield* kv.set(key, saved)
        return saved
      })
    const save = Effect.fnUntraced(function* (bytes: string, rollback: boolean) {
      const pins = [(yield* Effect.promise(() => WorkbookFiles.read(scope, file))).pin]
      const staged = yield* Effect.promise(() => WorkbookFiles.prepare(scope, pins, Buffer.from(bytes)))
      const call = { sessionID: session, messageID: SessionMessage.ID.make("msg_" + bytes), id: "call_" + bytes }
      const pending = yield* db.transaction(() => WorkbookRestore.begin(kv, scope, call, staged, scope.logs[0]))
      const lock = yield* Effect.promise(async () => {
        await WorkbookFiles.archive(scope, pins[0]!, staged, await WorkbookFiles.verifyPin(scope, pins[0]!))
        return WorkbookFiles.settle(scope, pins, staged)
      })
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
    expect(fs.existsSync(backups)).toBe(false)
    const before = yield* older("first")
    expect(yield* save("third", true).pipe(Effect.flip)).toBe("rollback")
    expect(yield* kv.get(key)).toMatchObject({ previous: before })
    const readBackups = () =>
      fs
        .readdirSync(backups)
        .map((name) => fs.readFileSync(path.join(backups, name), "utf8"))
        .sort()
    expect(readBackups()).toEqual(["first"])

    const narrowed = (yield* projects.update({
      projectID: project.id,
      selection: { files: [file], folders: [] },
    })).selection!
    expect(narrowed.revision).not.toBe(scope.revision)
    expect(narrowed.experimental?.qa).toEqual(scope.logs)
    expect(readBackups()).toEqual(["first"])
    const authorized = { ...scope, ...narrowed, logs: narrowed.experimental!.qa! }
    const observed = yield* WorkbookRestore.observe(kv, authorized, session, file)
    const current = yield* db.transaction(() => WorkbookRestore.reconcile(kv, authorized, session, file, observed))
    expect(current?.status).toBe("saved")
    yield* WorkbookRestore.retire(global.data, current?.previous)
    expect(readBackups()).toEqual([])
    yield* older("second")

    yield* projects.update({ projectID: project.id, selection: { files: [], folders: [] } })
    expect(yield* kv.get(key)).toBeUndefined()
    expect(fs.readdirSync(backups)).toEqual([])
    expect(fs.readFileSync(dest, "utf8")).toBe("third")
    const archive = path.join(scope.root, "Archive")
    const copies = fs.readdirSync(archive).map((name) => fs.readFileSync(path.join(archive, name), "utf8"))
    expect(copies.sort()).toEqual(["first", "second"])
  }),
)

const original = Buffer.from([0x50, 0x4b, 0x00, 0x01])
const approved = Buffer.from([0x50, 0x4b, 0x00, 0x02])
const pending = Buffer.from([0x50, 0x4b, 0x00, 0x03])
const external = Buffer.from([0x50, 0x4b, 0x00, 0x04])

test.each([
  { scenario: "before-replace", interrupted: approved, recovered: original, copies: [original] },
  // Half a copy never has the name of a finished one.
  { scenario: "copying", interrupted: approved, recovered: original, copies: [original] },
  // The copy of the save that did not happen goes again.
  { scenario: "archived", interrupted: approved, recovered: original, copies: [original] },
  { scenario: "after-replace", interrupted: pending, recovered: approved, copies: [original, approved] },
  { scenario: "after-commit", interrupted: pending, recovered: approved, copies: [original, approved] },
  { scenario: "before-commit", interrupted: pending, recovered: approved, copies: [original, approved] },
  { scenario: "external-edit", interrupted: pending, recovered: external, copies: [original, approved] },
  { scenario: "revoked", interrupted: pending, recovered: pending, copies: [original, approved] },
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

  const archive = path.join(project, "Archive")
  const readCopies = (names = fs.readdirSync(archive)) =>
    names.map((name) => fs.readFileSync(path.join(archive, name))).sort(Buffer.compare)

  await run("interrupt", 42)
  expect(await fs.promises.readFile(file)).toEqual(entry.interrupted)
  const finished = fs.readdirSync(archive).filter((name) => name.endsWith(".xlsx"))
  expect(finished.length).toBe(["before-replace", "copying"].includes(entry.scenario) ? 1 : 2)
  expect(readCopies(finished)).toEqual([original, approved].slice(0, finished.length))
  if (entry.scenario === "external-edit") await fs.promises.writeFile(file, external)

  await run("restart", 0)
  expect(await fs.promises.readFile(file)).toEqual(entry.recovered)
  expect((await fs.promises.readdir(project)).sort()).toEqual(["Archive", "Working.xlsx"])
  expect(readCopies()).toEqual([...entry.copies])
  expect(fs.existsSync(path.join(dir.path, "data", "qa-backups"))).toBe(false)
})
