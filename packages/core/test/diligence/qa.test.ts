import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import type { Columns } from "@opencode/schema/project"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Hash } from "@opencode/util/hash"
import { AppProcess } from "@opencode/util/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { WorkbookFiles } from "@opencode/core/diligence/qa/files"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { Diligence } from "@opencode/core/diligence/scope"
import { KV } from "@opencode/core/kv"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { tmpdir, tmpdirScoped } from "../fixture/tmpdir"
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
    const changed = { ...log, columns: { ...columns, status: "State" } }
    for (const qa of [{ ...log, columns }, changed])
      expect(yield* save(qa)).toEqual({ ...qa, revision: first!.revision })
    // Leaving the map out keeps the saved one.
    expect(yield* save(log)).toEqual({ ...changed, revision: first!.revision })
    expect(yield* kv.get(backup)).toBe("backup")
    expect((yield* save({ ...log, sheet: "Other", columns }))?.revision).not.toBe(first!.revision)
    expect(yield* kv.get(backup)).toBeUndefined()
  }),
)

const checked = "a log checked against the workbook"
if (Diligence.desktop) {
  process.execPath = path.join(path.dirname(process.env.OPENDILIGENCE_INSTALLATION!), "bun")
  let during: Effect.Effect<unknown, unknown> = Effect.void
  const it = testEffect(
    AppNodeBuilder.build(LayerNode.group([Project.node, KV.node]), [
      AppProcess.node.replace(
        Layer.effect(
          AppProcess.Service,
          Effect.gen(function* () {
            const processes = yield* AppProcess.Service
            return AppProcess.Service.of({
              ...processes,
              // Stands in for the workbook component. The test's workbook holds its sheets as JSON.
              run: (command, options) =>
                options?.stdin instanceof Buffer
                  ? during.pipe(
                      Effect.orDie,
                      Effect.as({
                        command: "opencode-workbook",
                        exitCode: 0,
                        stdout: options.stdin.subarray("null\n".length),
                        stderr: Buffer.alloc(0),
                        stdoutTruncated: false,
                        stderrTruncated: false,
                      }),
                    )
                  : processes.run(command, options),
            })
          }),
        ).pipe(Layer.provide(LayerNode.compile(AppProcess.node))),
      ),
    ]),
  )
  const headings = { A1: "Q #", B1: "Questions", C1: "Response", D1: "Status" }
  const sheet = { name: "Requests", visibility: "visible" as const, editable: true, internal: false, cells: headings }
  const known = { A1: "Number", B1: "Question", A3: "Number", B3: "Question" }
  const sheets = [sheet, { ...sheet, name: "Locked", editable: false }, { ...sheet, name: "Twice", cells: known }]
  const log = { file: "Room/Ledger.xlsx", sheet: "Requests", create: false }
  const setup = Effect.gen(function* () {
    const projects = yield* Project.Service
    const dir = yield* tmpdirScoped()
    yield* Effect.promise(() => Bun.write(path.join(dir.path, log.file), JSON.stringify(sheets)))
    const project = yield* projects.resolve(AbsolutePath.make(dir.path))
    const save = (qa?: (typeof log & { columns?: Columns }) | null, folders = ["Room"]) =>
      projects
        .update({ projectID: project.id, selection: { files: [], folders, experimental: { qa } } })
        .pipe(Effect.map((saved) => saved.selection?.experimental?.qa))
    yield* save()
    return { projects, project, save }
  })

  it.live(`${checked} is refused with the reason`, () =>
    Effect.gen(function* () {
      const { projects, project, save } = yield* setup
      expect(yield* projects.workbookSheets(project.id, log.file)).toEqual({ sheets: sheets.map(Workbook.describe) })
      const missing = 'The "Reply" heading is missing. Restore it, or check the Q&A log columns in Project Settings.'
      const refused = [
        [{ ...log, sheet: "Other", columns }, 'The workbook has no sheet named "Other". Choose the workbook again.'],
        [
          { ...log, sheet: "Locked", columns },
          "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel.",
        ],
        [log, "No Question column was found. Choose the heading row and columns."],
        [{ ...log, sheet: "Twice" }, "Rows 1 and 3 both look like heading rows. Remove one, or choose the row."],
        [{ ...log, columns: { ...columns, question: null } }, "Choose the Question column."],
        [{ ...log, columns: { ...columns, answer: "Reply" } }, missing],
        [
          { ...log, file: "Room/New.xlsx", create: true, columns },
          "A new log takes its columns from the standard template.",
        ],
      ] as const
      for (const [qa, message] of refused) expect(yield* save(qa).pipe(Effect.flip)).toMatchObject({ message })
      const saved = yield* save({ ...log, columns })
      expect(saved).toMatchObject({ ...log, columns })
      expect(yield* save(log)).toEqual(saved)
      // A new map for the saved log is checked too.
      expect(yield* save({ ...log, columns: { ...columns, answer: "Reply" } }).pipe(Effect.flip)).toMatchObject({
        message: missing,
      })
      expect(yield* save()).toEqual(saved)
    }),
  )

  it.live(`${checked} cannot replace a newer choice`, () =>
    Effect.gen(function* () {
      const { projects, project, save } = yield* setup
      const first = { ...log, columns }
      const next = { ...log, columns: { ...columns, status: null } }
      const both = ["Room", "Notes"]
      const newer = [
        { qa: null, folders: both },
        { qa: first, folders: ["Room"] },
        { qa: first, folders: [...both, "Fees"] },
      ]
      for (const { qa, folders } of newer) {
        yield* save(first, both)
        during = save(qa, folders)
        const error = yield* save(next, both).pipe(Effect.flip)
        expect(error).toMatchObject({ message: "The workbook selection changed. Choose the workbook again." })
        during = Effect.void
        const current = (yield* projects.list()).find((entry) => entry.id === project.id)?.selection
        expect(current?.folders).toEqual(folders)
        expect(current?.experimental?.qa).toEqual(qa ? { ...qa, revision: expect.any(String) } : undefined)
      }
      // The same choice sent twice is saved, in any folder order.
      yield* save(first, both)
      during = Effect.suspend(() => {
        during = Effect.void
        return save(next, both.toReversed())
      })
      expect(yield* save(next, both)).toMatchObject(next)
    }),
  )
} else
  test(`${checked} is saved only when it can be read`, async () => {
    await using dir = await tmpdir()
    const file = path.join(dir.path, "installation.json")
    const connection = {
      providerID: "openai",
      method: "key",
      baseURL: "https://api.openai.com/v1",
      credentialID: "crd_qa_check",
      identity: "synthetic-workbook-test",
    }
    const office = path.join(dir.path, "engines", "office")
    await Promise.all([
      Bun.write(file, JSON.stringify({ id: crypto.randomUUID(), state: "locked", connection })),
      Bun.write(path.join(dir.path, "bun"), "stand-in"),
      Bun.write(path.join(office, "OpenCode Office Engine", "opencode-workbook"), "stand-in"),
      Bun.write(path.join(office, "OpenCode Office Engine", "opencode-workbook.exe"), "stand-in"),
      Bun.write(path.join(office, "OpenCode Office Engine.app/Contents/MacOS", "opencode-workbook"), "stand-in"),
    ])
    // Core selects its runtime profile at startup.
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "--define",
        `OPENDILIGENCE_WORKBOOK_SHA256:${JSON.stringify(Hash.sha256("stand-in"))}`,
        "--preload",
        "./test/diligence/preload.ts",
        "--timeout",
        "25000",
        "-t",
        checked,
        import.meta.path,
      ],
      { env: { ...process.env, OPENDILIGENCE_INSTALLATION: file }, stderr: "pipe" },
    )
    const output = await new Response(child.stderr).text()
    expect(await child.exited, output).toBe(0)
  })
