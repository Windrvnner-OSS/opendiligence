import { expect } from "bun:test"
import { Documents } from "@opencode/core/diligence/documents"
import { Environment } from "@opencode/core/environment/index"
import { AbsolutePath } from "@opencode/core/schema"
import { ReadToolFileSystem } from "@opencode/core/tool/read-filesystem"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(AppProcess.node))
const office = process.env.OPENDILIGENCE_OFFICE_ENGINE ? it.live : it.live.skip

// Writes an Office fixture into a memory file system and extracts it.
function extractFixture(files: Environment.Files, name: string) {
  return Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const file = AbsolutePath.make(`/${name}`)
    const bytes = yield* Effect.promise(() => Bun.file(new URL(`../fixtures/office/${name}`, import.meta.url)).bytes())
    yield* files.write(file, bytes)
    return yield* Documents.extract(proc, files, file, name)
  })
}

function longPdf() {
  const line = "A\\351".repeat(50)
  const text = `BT /F1 9 Tf 40 5700 Td 10 TL ${`(${line}) Tj T* `.repeat(560)}(FINAL MARKER) Tj ET 10 10 12 30 re f`
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 5800]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${text.length}>>\nstream\n${text}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>",
  ]
  let pdf = "%PDF-1.4\n"
  const offsets = objects.map((object, i) => {
    const offset = pdf.length
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`
    return `${String(offset).padStart(10, "0")} 00000 n \n`
  })
  return new TextEncoder().encode(
    pdf +
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${pdf.length}\n%%EOF\n`,
  )
}

it.live("reads all Unicode text from a PDF page larger than the read budget", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/long.pdf")
    yield* files.write(file, longPdf())

    const extractedLine = "Aé".repeat(50) + " "
    const expected = extractedLine.repeat(560) + "FINAL MARKER"
    expect(Buffer.byteLength(expected)).toBeGreaterThan(ReadToolFileSystem.MAX_READ_BYTES)

    const result = yield* Documents.read(proc, files, file, "long.pdf", {})
    if (result.output.type !== "text") throw new Error("Expected extracted PDF text")
    expect(result.output.oversized).toBeUndefined()
    expect(result.output.next).toBeDefined()
    if (result.output.next === undefined) throw new Error("Missing continuation offset")

    const rest = yield* Documents.read(proc, files, file, "long.pdf", { offset: result.output.next })
    if (rest.output.type !== "text") throw new Error("Expected continued PDF text")
    expect(rest.notice).toContain("Vector drawings on page 1")
    expect(rest.attachment).toBeUndefined()
    expect(rest.output.offset).toBe(result.output.next)
    expect(rest.output.next).toBeUndefined()
    const lines = [result.output.content, rest.output.content].flatMap((content) => content.split("\n"))
    const prefix = "Page 1: "
    expect(lines.every((line) => line.startsWith(prefix))).toBe(true)
    expect(lines.map((line) => line.slice(prefix.length)).join("")).toBe(expected)
  }),
)

it.live("reads a whole document as one text when the modeling tool asks for it", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/long.pdf")
    yield* files.write(file, longPdf())

    const paged = yield* Documents.read(proc, files, file, "long.pdf", {})
    if (paged.output.type !== "text") throw new Error("Expected extracted PDF text")
    expect(paged.output.next).toBeDefined()
    const whole = yield* Documents.read(proc, files, file, "long.pdf", {}).pipe(
      Effect.provideService(Documents.WholeText, true),
    )
    if (whole.output.type !== "text") throw new Error("Expected extracted PDF text")
    expect(whole.output.next).toBeUndefined()
    expect(whole.output.oversized).toBeUndefined()
    expect(whole.output.content).toBe("Page 1: " + ("Aé".repeat(50) + " ").repeat(560) + "FINAL MARKER")
    expect(whole.attachment).toBeUndefined()
  }),
)

// Counts byte reads, as a slow network share would feel them, and can drop the next one.
function countedFiles() {
  const files = Environment.makeFiles(Environment.makeMemoryDriver())
  const state = { reads: 0, drop: false }
  const counted: Environment.Files = {
    ...files,
    read: (file, range) => {
      state.reads++
      if (!state.drop) return files.read(file, range)
      state.drop = false
      return Effect.fail(new Environment.Failed({ path: file, cause: new Error("share disconnected") }))
    },
  }
  return { files: counted, state }
}

it.live("extracts a document once and again only after it changes", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const { files, state } = countedFiles()
    const file = AbsolutePath.make("/long.pdf")
    yield* files.write(file, longPdf())

    const first = yield* Documents.read(proc, files, file, "long.pdf", {})
    if (first.output.type !== "text" || first.output.next === undefined) throw new Error("Expected a paged PDF read")
    const reads = state.reads
    yield* Documents.read(proc, files, file, "long.pdf", { offset: first.output.next })
    yield* Documents.extract(proc, files, file, "long.pdf")
    expect(state.reads).toBe(reads)

    yield* files.write(file, new Uint8Array([...longPdf(), 10]))
    yield* Documents.extract(proc, files, file, "long.pdf")
    expect(state.reads).toBeGreaterThan(reads)
  }),
)

it.live("shares one extraction between concurrent readers of a file", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const { files, state } = countedFiles()
    const file = AbsolutePath.make("/long.pdf")
    yield* files.write(file, longPdf())

    const docs = yield* Effect.all(
      [1, 2, 3].map(() => Documents.extract(proc, files, file, "long.pdf")),
      { concurrency: "unbounded" },
    )
    expect(docs.map((doc) => doc.lines.at(-1)?.[1].endsWith("FINAL MARKER"))).toEqual([true, true, true])
    // One extraction: the PDF reader's first chunk and the whole file.
    expect(state.reads).toBe(2)
  }),
)

it.live("reads again after a dropped connection instead of keeping the failure", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const { files, state } = countedFiles()
    const file = AbsolutePath.make("/long.pdf")
    yield* files.write(file, longPdf())

    state.drop = true
    const failed = yield* Documents.extract(proc, files, file, "long.pdf").pipe(Effect.flip)
    expect(failed.message).toStartWith("Unreviewed long.pdf:")
    const doc = yield* Documents.extract(proc, files, file, "long.pdf")
    expect(doc.lines.at(-1)?.[1]).toEndWith("FINAL MARKER")
  }),
)

it.live("checks physical text and Slack lines on every click and skips the reader's past-EOF tail", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/Slack.txt")
    yield* files.write(file, new TextEncoder().encode("one\r\n\r\nthree\r\n"))
    expect(yield* Documents.locate(proc, files, file, "L2")).toEqual({ status: "available" })
    expect(yield* Documents.locate(proc, files, file, "L3")).toEqual({ status: "available" })
    expect(yield* Documents.locate(proc, files, file, "L4")).toEqual({ status: "stale" })
    expect(yield* Documents.locate(proc, files, file, "L0")).toEqual({ status: "stale" })
    yield* files.write(file, new TextEncoder().encode("one"))
    expect(yield* Documents.locate(proc, files, file, "L3")).toEqual({ status: "stale" })
    expect(yield* Documents.locate(proc, files, file, "L1")).toEqual({ status: "available" })
  }),
)

office("checks exact workbook coordinates while preserving visibility on hidden cells", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/Model.xlsx")
    const fixture = Bun.file(new URL("../fixtures/xlsx/financial-model.xlsx", import.meta.url))
    yield* files.write(file, yield* Effect.promise(() => fixture.bytes()))
    const doc = yield* Documents.extract(proc, files, file, "Model.xlsx")
    expect(doc.lines).toContainEqual(["[Hidden sheet] [Hidden row] [Hidden column] Supporting!C4", "74"])
    expect(yield* Documents.locate(proc, files, file, "Forecast!A1")).toEqual({ status: "available" })
    expect(yield* Documents.locate(proc, files, file, "Supporting!C4")).toEqual({
      status: "available",
      visibility: "hidden",
    })
    for (const location of ["Supporting!C5", "Forecast!C4", "porting!C4", "[Hidden column] Supporting!C4"]) {
      expect(yield* Documents.locate(proc, files, file, location)).toEqual({ status: "stale" })
    }
  }),
)

it.live("checks PDF page numbers against the current PDF, independent of extraction lines", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/Memo.pdf")
    yield* files.write(file, longPdf())
    expect(yield* Documents.locate(proc, files, file, "Page 1")).toEqual({ status: "available" })
    expect(yield* Documents.locate(proc, files, file, "Page 2")).toEqual({ status: "stale" })
    expect(yield* Documents.locate(proc, files, file, "L1")).toEqual({ status: "stale" })
    yield* files.write(file, new TextEncoder().encode("Unreadable"))
    expect(yield* Documents.locate(proc, files, file, "Page 1")).toEqual({ status: "stale" })
  }),
)

it.live("recognizes Office files it cannot read and refuses them clearly", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    expect(Documents.supports("Model.xltx")).toBe(true)
    for (const name of ["Memo.doc", "Deck.ppt"]) {
      expect(Documents.supports(name)).toBe(true)
      const file = AbsolutePath.make(`/${name}`)
      yield* files.write(file, new TextEncoder().encode("untrusted fallback"))
      const failure = yield* Documents.extract(proc, files, file, name).pipe(Effect.flip)
      expect(failure.message).toBe(`Unreviewed ${name}: Unsupported Office format.`)
    }
  }),
)

office("reads macro-enabled packages and templates like their base formats", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const extract = (name: string) => extractFixture(files, name).pipe(Effect.map((doc) => doc.lines))
    for (const [base, variants] of [
      ["circular.xlsx", ["circular.xlsm", "circular.xltx", "circular.xltm"]],
      ["memo.docx", ["memo.docm"]],
      ["deck.pptx", ["deck.pptm"]],
    ] as const) {
      const expected = yield* extract(base)
      expect(expected.length).toBeGreaterThan(0)
      for (const variant of variants) expect(yield* extract(variant)).toEqual(expected)
    }
    const full = yield* extract("circular.xlsx").pipe(Effect.provideService(Documents.WorkbookNumbers, "full"))
    expect(yield* extract("circular.xlsm").pipe(Effect.provideService(Documents.WorkbookNumbers, "full"))).toEqual(full)
    expect(yield* Documents.locate(proc, files, AbsolutePath.make("/circular.xlsm"), "Debt!A1")).toEqual({
      status: "available",
    })
  }),
)

office("reads Excel's saved values and formulas from binary workbooks", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const full = Effect.provideService(Documents.WorkbookNumbers, "full")
    const xls = yield* extractFixture(files, "model.xls")
    expect(xls.lines).toEqual((yield* extractFixture(files, "model.xlsx")).lines)
    expect((yield* full(extractFixture(files, "model.xls"))).lines).toEqual(
      (yield* full(extractFixture(files, "model.xlsx"))).lines,
    )
    expect(xls.notice).toContain("Values are Excel's saved results, not recalculated")
    expect(xls.notice).toContain("Number formats are not applied")

    expect((yield* extractFixture(files, "financial-model.xls")).lines).toEqual([
      ["Forecast!A1", "1234.6"],
      ["Forecast!A2", "0.123456"],
      ["Forecast!A3", "2024-01-01"],
      ["Forecast!A4", "2469.2 [formula =A1*2; verify result]"],
      ["[Hidden sheet] Supporting!C4", "74"],
    ])
    expect((yield* full(extractFixture(files, "financial-model.xls"))).lines).toContainEqual([
      "Forecast!A3",
      "45292 [display: 2024-01-01]",
    ])
    const file = AbsolutePath.make("/financial-model.xls")
    expect(yield* Documents.locate(proc, files, file, "Supporting!C4")).toEqual({
      status: "available",
      visibility: "hidden",
    })
    expect(yield* Documents.locate(proc, files, file, "Supporting!C5")).toEqual({ status: "stale" })
  }),
)

office("shows the result Excel saved for circular cells, labelled as not recalculated", () =>
  Effect.gen(function* () {
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const full = Effect.provideService(Documents.WorkbookNumbers, "full")
    const value = (lines: ReadonlyArray<readonly [string, string]>, label: string) =>
      lines.find(([cell]) => cell === label)?.[1]
    const display = yield* extractFixture(files, "circular.xlsx")
    expect(value(display.lines, "Debt!B1")).toMatch(
      /^102\.564\d* \[Excel saved result, not recalculated\] \[formula =A1\*0\.1\+C1\*0\.05; verify result\]$/,
    )
    expect(value(display.lines, "Debt!C1")).toMatch(
      /^51\.282\d* \[Excel saved result, not recalculated\] \[formula =B1\*0\.5;/,
    )
    expect(value(display.lines, "Debt!D1")).toBe("2000 [formula =A1*2; verify result]")
    expect(display.notice).toContain("Circular or limited cells show Excel's saved result, not recalculated")

    const exact = (yield* full(extractFixture(files, "circular.xlsx"))).lines
    expect(value(exact, "Debt!B1")).toStartWith("102.56410256410257 ")
    expect(value(exact, "Debt!C1")).toStartWith("51.282051282051285 ")
    expect(exact).not.toEqual(display.lines)
    expect((yield* full(extractFixture(files, "circular.xlsm"))).lines).toEqual(exact)

    const unsaved = (yield* extractFixture(files, "circular-unsaved.xlsx")).lines
    expect(value(unsaved, "Debt!B1")).toBe("[result unresolved] [formula =A1*0.1+C1*0.05; verify result]")
  }),
)
