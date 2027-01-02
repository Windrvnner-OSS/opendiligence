import { expect, test } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { DealSearch } from "@opencode/core/diligence/search"
import { Diligence } from "@opencode/core/diligence/scope"
import { Environment } from "@opencode/core/environment/index"
import { FileSystem } from "@opencode/core/filesystem"
import { Location } from "@opencode/core/location"
import { Ripgrep } from "@opencode/core/ripgrep"
import { RelativePath } from "@opencode/core/schema"
import { tmpdirScoped } from "../fixture/tmpdir"
import { tempLocationLayer } from "../fixture/location"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Ripgrep.node, Environment.node]), [Location.node.replace(tempLocationLayer)]),
)

it.live("a search pattern finds other quotes, dashes and spaces", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const environment = yield* Environment.Service
    const ripgrep = yield* Ripgrep.Service
    const text = [
      "Section\u00a04.2 of the Company\u2019s articles",
      "a \u201cMaterial Adverse Effect\u201d, non\u2011compete 2020\u20132023",
      'Company\'s "Permitted Liens" non-compete (a.b)',
      "x&y",
    ]
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "a.txt"), text.join("\r\n")))
    const lines = (pattern: string, literal = false) =>
      ripgrep
        .grep({
          environment,
          cwd: tmp.path,
          pattern: DealSearch.pattern(pattern, literal),
          crlf: true,
          limit: 10,
        })
        .pipe(Effect.map((found) => found.map((match) => match.line)))
    for (const [pattern, expected] of [
      ["Section 4.2", [1]],
      ["Section[ ]4\\.2", [1]],
      ["Company's", [1, 3]],
      ["Company\u2019s", [1, 3]],
      ["Company\\'s", [1, 3]],
      ["Company[']s", [1, 3]],
      ["Company[^']s", []],
      ['"Material Adverse', [2]],
      ["\u201cPermitted Liens\u201d", [3]],
      ["non-compete", [2, 3]],
      ["non[ -]compete", [2, 3]],
      ["non[- ]compete", [2, 3]],
      ["non[^- ]compete", []],
      ["non[^^-]compete", []],
      ["Company[]']s", [1, 3]],
      ["Company[[a-z ]']s", [3]],
      ["Company[\\W&&[^']]s", [1]],
      ["2020-2023$", [2]],
      ["(?i-s)SECTION 4", [1]],
      ["(?-i:x)[%-)]y", [4]],
      ["[[:alpha:]]{4} the company.?s", []],
      ["\\w{2,3}-compete", [2, 3]],
      ["\\w{2, 3}-compete", [2, 3]],
      ["\\w{ 2,3 }-compete", [2, 3]],
      ["(?-u)Company's", [3]],
      // Spaces mean nothing in this mode.
      ["(?ix) section \\s 4 [.] 2", [1]],
      ["(?i)non-compete \\(?x?", [2, 3]],
    ] as const)
      expect([pattern, yield* lines(pattern)]).toEqual([pattern, [...expected]])
    expect(yield* lines('Permitted Liens" non-compete (a.b)', true)).toEqual([3])
    expect(yield* lines("(a.b", true)).toEqual([3])
    expect(yield* lines("[a.b]", true)).toEqual([])
  }),
)

const found = (file: string, count: number, text = "match") => ({
  file: RelativePath.make(file),
  matches: Array.from({ length: count }, (_, index) =>
    FileSystem.Match.make({
      entry: FileSystem.Entry.make({ path: RelativePath.make(file), type: "file" }),
      line: index + 1,
      offset: 0,
      text,
      submatches: [],
    }),
  ),
  count,
})
const show = (match: { readonly line: number; readonly text: string }) => `${match.line}: ${match.text}`

test("matching files share the results", () => {
  const all = [found("a.csv", 5), found("b.docx", 1), found("c.pdf", 3)]
  const complete = DealSearch.render(all, 9, [], 10_000, show)
  expect(complete).toMatchObject({ truncated: false, matches: { length: 9 } })
  expect(complete.content).toBe(
    "Found 9 matches\n\na.csv:\n1: match\n2: match\n3: match\n4: match\n5: match\n\nb.docx:\n1: match\n\nc.pdf:\n1: match\n2: match\n3: match",
  )

  const shared = DealSearch.render(all, 5, [], 10_000, show)
  expect(shared.matches.map((match) => `${match.entry.path}:${match.line}`)).toEqual([
    "a.csv:1",
    "a.csv:2",
    "b.docx:1",
    "c.pdf:1",
    "c.pdf:2",
  ])
  expect(shared.truncated).toBe(true)
  expect(shared.content).toStartWith("Showing 5 of 9 matches.\n")
  expect(shared.content).toContain("More matches in a.csv, c.pdf.")

  const fewer = DealSearch.render(all, 2, ["Note"], 10_000, show)
  expect(fewer.matches.map((match) => match.entry.path)).toEqual(
    ["a.csv", "b.docx"].map((file) => RelativePath.make(file)),
  )
  expect(fewer.content).toStartWith("Note\n")
  expect(fewer.content).toContain("Matches not shown: c.pdf.")
  expect(fewer.content).toContain("More matches in a.csv.")
})

test("results stay within the size limit and still name every file", () => {
  const all = ["a.csv", "b.docx", "c.pdf"].map((file) => found(file, 3, "x".repeat(300)))
  const less = DealSearch.render(all, 100, [], 1_500, show)
  expect(Buffer.byteLength(less.content)).toBeLessThanOrEqual(1_500)
  expect(new Set(less.matches.map((match) => match.entry.path)).size).toBe(3)
  const least = DealSearch.render(all, 100, [], 700, show)
  expect(Buffer.byteLength(least.content)).toBeLessThanOrEqual(700)
  expect(least.matches).toHaveLength(1)
  expect(least.content).toContain("Matches not shown: b.docx, c.pdf.")
})

test("long notes leave room for the matches", () => {
  const all = Array.from({ length: 20 }, (_, index) => found(`${index}.docx`, 1))
  const pages = Array.from({ length: 1_000 }, (_, index) => index * 2 + 1).join(", ")
  const notes = DealSearch.notes(
    Array.from({ length: 40 }, (_, index) => ({
      kind: "part" as const,
      file: `scans/${index}.pdf`,
      text: `No readable text on pages ${pages}`,
    })),
  )
  expect(Buffer.byteLength(notes.join("\n"))).toBeGreaterThan(51_200)
  const result = DealSearch.render(all, 100, notes, 51_200, show)
  expect(result).toMatchObject({ truncated: false, matches: { length: 20 } })
  expect(result.content).toContain("Partial review of scans/0.pdf: No readable text on pages 1, 3, 5")
  expect(result.content).toContain("… (cut to leave room for matches)\nPartial review of scans/1.pdf: ")
  const small = DealSearch.render(all, 100, notes, 2_000, show)
  expect(Buffer.byteLength(small.content)).toBeLessThanOrEqual(2_000)
  expect(small.matches.length).toBeGreaterThan(0)
  // Notes that leave enough room stay whole.
  expect(DealSearch.render(all, 100, ["é".repeat(300)], 2_000, show).content).toStartWith(`${"é".repeat(300)}\n`)
})

test("a match in a workbook comes with its row", () => {
  const cells = [
    ["P&L!B4", "2023"],
    ["P&L!A5", "Adjusted EBITDA"],
    ["[Hidden column] P&L!B5", "120"],
    ["P&L!C5", "130"],
    ["P&L!A6", "Margin"],
    ["Notes!A6", "Other"],
  ]
  const labels = cells.map((cell) => cell[0]!)
  const values = Buffer.from(cells.map((cell) => cell[1] + "\n").join(""))
  const row = (line: number) =>
    DealSearch.row(
      labels,
      values,
      line,
      Buffer.byteLength(
        cells
          .slice(0, line - 1)
          .map((cell) => cell[1] + "\n")
          .join(""),
      ),
    )
  const compact = Buffer.from(labels.join("\n") + "\n")
  let labelOffset = 0
  let valueOffset = 0
  for (let i = 0; i < cells.length; i++) {
    expect(DealSearch.rowCompact(compact, values, labelOffset, valueOffset)).toBe(row(i + 1))
    labelOffset = compact.indexOf(10, labelOffset) + 1
    valueOffset = values.indexOf(10, valueOffset) + 1
  }
  expect(row(2)).toBe(" | [Hidden column] B5: 120 | C5: 130")
  expect(row(4)).toBe(" | A5: Adjusted EBITDA | [Hidden column] B5: 120")
  expect(row(1)).toBe("")
  expect(row(5)).toBe("")
  expect(row(6)).toBe("")
})

test("files that were not searched come first, and notes about images take one line", () => {
  expect(
    DealSearch.notes([
      { kind: "images", file: "a.pdf" },
      { kind: "part", file: "b.xlsx", text: "Comments are omitted" },
      { kind: "type", file: "c.msg" },
      { kind: "unread", file: "d.pdf", text: "Password protected PDF." },
      { kind: "images", file: "e.pdf" },
      { kind: "unread", file: "f.pdf", text: "Password protected PDF." },
      { kind: "unread", file: "g.doc", text: "Unsupported Office format." },
      ...Array.from({ length: 7 }, (_, index) => ({ kind: "type" as const, file: `photos/${index}.JPG` })),
      ...Array.from({ length: 7 }, (_, index) => ({ kind: "images" as const, file: `h${index}.pdf` })),
    ]),
  ).toEqual([
    "Unreviewed d.pdf, f.pdf: Password protected PDF.",
    "Unreviewed g.doc: Unsupported Office format.",
    "Not searched, because a search can't read these file types: .msg (c.msg), .jpg (7 files).",
    "Partial review of b.xlsx: Comments are omitted",
    "Images, drawings or formatting not searched in a.pdf, e.pdf, h0.pdf, h1.pdf, h2.pdf and 4 more files.",
  ])
})

test("the user sees how many files a search left out, and every one by name", () => {
  const types = Array.from({ length: 7 }, (_, index) => ({ kind: "type" as const, file: `photos/${index}.JPG` }))
  const images = Array.from({ length: 7 }, (_, index) => ({ kind: "images" as const, file: `h${index}.pdf` }))
  const parts = Array.from({ length: 12 }, (_, index) => ({
    kind: "part" as const,
    file: `b${index}.xlsx`,
    text: "Comments are omitted",
  }))
  const unread = Array.from({ length: 60 }, (_, index) => DealSearch.unavailable(`d${index}.pdf`))
  const warning = DealSearch.warning([...types, ...images, ...parts, ...unread], [], ["Archive is left out."])
  expect(warning?.summary).toBe("67 files not searched, 12 in part")
  const details = warning?.details.join("\n")
  for (const note of [...types, ...images, ...parts, ...unread]) expect(details).toContain(note.file)
  expect(details).toContain("Archive is left out.")
  expect(DealSearch.warning(unread.slice(0, 1))?.summary).toBe("1 file not searched")
  expect(DealSearch.warning(parts.slice(0, 1))?.summary).toBe("1 file searched in part")
  expect(DealSearch.warning([], ["Partial search."])?.summary).toBe("Some files not searched")
  expect(DealSearch.warning(images, [], ["Archive is left out."])).toMatchObject({
    summary: "Archive folders not searched",
    details: [expect.stringContaining("h6.pdf"), "Archive is left out."],
  })
  // Images and formatting alone never reach the headline.
  for (const warning of [DealSearch.warning(unread), DealSearch.warning([], [], ["Archive is left out."])])
    expect(warning).not.toHaveProperty("minor")
  expect(DealSearch.warning(images)).toMatchObject({ summary: "Some details not searched", minor: true })
  expect(DealSearch.warning([])).toBeUndefined()
  // A guessed letter only hides a match if the searched text has one that plain English doesn't.
  const letters = DealSearch.coverage("Deal/old.csv", [DealSearch.guessed])
  expect(DealSearch.warning(letters, [], [], "Mueller")).toMatchObject({
    summary: "Some letters were guessed",
    minor: true,
  })
  expect(DealSearch.warning(letters, [], [], "Müller")).toEqual({
    summary: "Some letters were guessed",
    details: [expect.stringContaining("Deal/old.csv")],
  })
})

test("charts count as missing content, pictures and formatting don't", () => {
  const kinds = (warning: string) => DealSearch.coverage("a.docx", [warning]).map((note) => note.kind)
  expect(kinds("Drawings, charts or embedded objects not read: Paragraph 3")).toEqual(["part"])
  expect(kinds("Unverified visual content on page 2")).toEqual(["part"])
  expect(kinds("Images not read: Paragraph 3")).toEqual(["images"])
  const notes = DealSearch.coverage("a.docx", ["Images not read: Paragraph 3"])
  expect(DealSearch.notes(notes, true)).toContain("a.docx: Images not read: Paragraph 3")
  expect(DealSearch.warning(notes)?.minor).toBe(true)
  expect(kinds("Some formats are approximate")).toEqual(["images"])
})

test("saved formula results are named as such, not as images", () => {
  const saved = "Cached formula results are unverified"
  expect(DealSearch.notes(DealSearch.coverage("model.xlsx", [saved]))).toEqual([
    "Saved formula results in model.xlsx are unverified. Search did not recalculate them.",
  ])
  expect(
    DealSearch.notes(DealSearch.coverage("model.xlsx", ["Comments are omitted", saved, "Images omitted"])),
  ).toEqual([
    "Partial review of model.xlsx: Comments are omitted",
    "Saved formula results in model.xlsx are unverified. Search did not recalculate them.",
    "Images, drawings or formatting not searched in model.xlsx.",
  ])
  // Nearly every model has them, so they stay out of the headline.
  expect(DealSearch.warning(DealSearch.coverage("model.xlsx", [saved]))).toMatchObject({ minor: true })
  expect(DealSearch.partial([saved], [saved], false)).toMatchObject({ minor: true })
  expect(DealSearch.partial([saved, "Comments are omitted"], [saved], false)).not.toHaveProperty("minor")
})

test("a workbook that the app calculated counts as searched, unless the calculation failed", () => {
  const calculated =
    "Formulas show the app's own calculation, not Excel's saved results: the file has none for some of them, or asks to be calculated when it opens"
  const failed = "The app could not calculate this workbook, so formulas show what the file holds"
  expect(DealSearch.notes(DealSearch.coverage("model.xlsx", [calculated]))).toEqual([
    "Formula results are the app's own calculation, not Excel's saved results, in model.xlsx.",
  ])
  expect(DealSearch.warning(DealSearch.coverage("model.xlsx", [calculated]))).toMatchObject({ minor: true })
  expect(DealSearch.partial([calculated], [calculated], false)).toMatchObject({ minor: true })
  expect(DealSearch.warning(DealSearch.coverage("model.xlsx", [failed]))).toEqual({
    summary: "1 file searched in part",
    details: [`Partial review of model.xlsx: ${failed}`],
  })
  expect(DealSearch.partial([failed], [failed], false)).not.toHaveProperty("minor")
})

test("a tool with two warnings shows one, with small notes only in its details", () => {
  const log = { summary: "Some cells of the Q&A log can't be read", details: ["C4"] }
  const files = { summary: "Some files not searched", details: ["scan.pdf"] }
  const [old, small] = [
    { summary: "Some letters were guessed", details: ["old.csv"], minor: true as const },
    { summary: "Some details not read", details: ["Images on page 3"], minor: true as const },
  ]
  expect(DealSearch.joined(undefined, undefined)).toBeUndefined()
  expect(DealSearch.joined(undefined, small)).toEqual(small)
  expect(DealSearch.joined(log, files)).toEqual({
    summary: "Some cells of the Q&A log can't be read, some files not searched",
    details: ["C4", "scan.pdf"],
  })
  expect(DealSearch.joined(small, files)).toEqual({
    summary: "Some files not searched",
    details: ["Images on page 3", "scan.pdf"],
  })
  expect(DealSearch.joined(old, small)).toEqual({ ...old, details: ["old.csv", "Images on page 3"] })
})

it.live("prepared selection matches the broad native glob and falls back for fresh or other patterns", () =>
  Effect.gen(function* () {
    const fs = yield* Effect.promise(() => import("node:fs/promises"))
    const { Inventory } = yield* Effect.promise(() => import("@opencode/core/diligence/inventory"))
    const { ToolSearch } = yield* Effect.promise(() => import("@opencode/core/tool/search"))
    const tmp = yield* tmpdirScoped()
    const environment = yield* Environment.Service
    const ripgrep = yield* Ripgrep.Service
    yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "Deal", "ignored"), { recursive: true }))
    yield* Effect.promise(() => fs.mkdir(path.join(tmp.path, "Deal", "Archive"), { recursive: true }))
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "Deal", ".ignore"), "ignored/\n*.secret\n"))
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "Deal", "ignored", "a.pdf"), "a"))
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "Deal", "b.secret"), "b"))
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "Deal", "Archive", "old.pdf"), "old"))
    const scope: Diligence.Scope = {
      projectId: "prepared-search-test",
      root: tmp.path,
      revision: "1",
      folders: ["Deal"],
      files: [],
      logs: [],
    }
    const listing = yield* Effect.promise((signal) => Diligence.list(scope, signal))
    Inventory.record(scope, { listing, stamps: new Map(), refreshedAt: 1 })
    const canRead = (file: string) => Effect.succeed(!file.endsWith("b.secret"))
    const select = (pattern: string, hidden: boolean, fresh = false) =>
      ToolSearch.selected(scope, canRead, ripgrep, environment, ".", pattern, hidden, fresh)
    for (const hidden of [true, false]) {
      const prepared = yield* select("**/*", hidden)
      const live = yield* select("**/*", hidden, true)
      expect(prepared.entries.map((entry) => entry.path).sort()).toEqual(live.entries.map((entry) => entry.path).sort())
      expect([...prepared.general]).toEqual([...live.general])
      expect(prepared.archives).toEqual(live.archives)
    }
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "Deal", "new.pdf"), "new"))
    expect((yield* select("**/*", true)).entries.map((entry) => String(entry.path))).not.toContain("Deal/new.pdf")
    expect((yield* select("**/*", true, true)).entries.map((entry) => String(entry.path))).toContain("Deal/new.pdf")
    expect((yield* select("*.pdf", true)).entries.map((entry) => String(entry.path))).toEqual(["Deal/new.pdf"])
    yield* Effect.promise(() => Bun.write(path.join(tmp.path, "Deal", "later.pdf"), "later"))
    expect((yield* select("*.pdf", true)).entries.map((entry) => String(entry.path))).toEqual(["Deal/new.pdf"])
    expect((yield* select("*.pdf", true, true)).entries.map((entry) => String(entry.path)).sort()).toEqual([
      "Deal/later.pdf",
      "Deal/new.pdf",
    ])
    expect(
      (yield* ToolSearch.selected(
        { ...scope, revision: "revoked" },
        () => Effect.succeed(false),
        ripgrep,
        environment,
        ".",
        "*.pdf",
        true,
      )).entries,
    ).toEqual([])
    Inventory.record(scope, { listing: { ...listing, unread: ["Deal/unreadable"] }, stamps: new Map(), refreshedAt: 2 })
    expect((yield* select("**/*", true)).entries.map((entry) => String(entry.path))).toContain("Deal/later.pdf")
    Inventory.remove(scope)
  }),
)
