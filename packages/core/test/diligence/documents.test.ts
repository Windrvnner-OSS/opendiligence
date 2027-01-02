import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import { crc32, deflateRawSync } from "node:zlib"
import fs from "node:fs/promises"
import path from "node:path"
import { Calc } from "@opencode/core/diligence/calc"
import { Documents } from "@opencode/core/diligence/documents"
import { PageReader } from "@opencode/core/diligence/page-reader"
import { SavedText } from "@opencode/core/diligence/saved-text"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Pdf } from "@opencode/core/pdf"
import { AbsolutePath } from "@opencode/core/schema"
import { ReadToolFileSystem } from "@opencode/core/tool/read-filesystem"
import { northOriginalAllowed, toModelContent } from "@opencode/core/tool/plugin/read"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Hash } from "@opencode/util/hash"
import { AppProcess } from "@opencode/util/process"
import { Global } from "@opencode/util/global"
import { Deferred, Effect, Fiber, Option, Stream } from "effect"
import { withEnv } from "../fixture/env"
import { keepDatabase } from "../fixture/keep-database"
import { pdfOf } from "../fixture/pdf"
import { tmpdirScoped } from "../fixture/tmpdir"
import { TestClock } from "effect/testing"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(AppProcess.node))
const office = process.env.OPENDILIGENCE_OFFICE_ENGINE ? it.live : it.live.skip
const calc = process.env.OPENDILIGENCE_CALC_DIR ? it.live : it.live.skip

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

// One cell's extracted text.
function shown(doc: { readonly lines: ReadonlyArray<readonly [string, string]> }, label: string) {
  return doc.lines.find(([cell]) => cell === label)?.[1]
}

// Writes a generated workbook into a memory file system and extracts it.
function extractWorkbook(name: string, sheets: ReadonlyArray<readonly [string, string]>, names?: string) {
  return extractFile(name, workbook(sheets, names))
}

function extractFile(name: string, data: Uint8Array) {
  return Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make(`/${name}`)
    yield* files.write(file, data)
    return yield* Documents.extract(proc, files, file, name)
  })
}

// A minimal .docx with this body and the formats of its clause numbers by level.
function word(body: string, levels: ReadonlyArray<readonly [number, string]>, footnote = "", prefix = "w") {
  const main = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:v="urn:schemas-microsoft-com:vml"`
  const relationships = "http://schemas.openxmlformats.org/package/2006/relationships"
  const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  const type = "application/vnd.openxmlformats-officedocument.wordprocessingml"
  const parts: ReadonlyArray<readonly [string, string]> = [
    [
      "[Content_Types].xml",
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${type}.document.main+xml"/>${footnote ? `<Override PartName="/word/footnotes.xml" ContentType="${type}.footnotes+xml"/>` : ""}<Override PartName="/word/numbering.xml" ContentType="${type}.numbering+xml"/></Types>`,
    ],
    [
      "_rels/.rels",
      `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="word/document.xml"/></Relationships>`,
    ],
    ...(footnote
      ? [
          [
            "word/footnotes.xml",
            `<w:footnotes ${main}><w:footnote w:id="1"><w:p><w:r><w:t>${footnote}</w:t></w:r></w:p></w:footnote></w:footnotes>`,
          ] as const,
        ]
      : []),
    ["word/document.xml", `<w:document ${main}><w:body>${body}</w:body></w:document>`],
    [
      "word/_rels/document.xml.rels",
      `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/numbering" Target="numbering.xml"/>${footnote ? `<Relationship Id="rId2" Type="${office}/footnotes" Target="footnotes.xml"/>` : ""}</Relationships>`,
    ],
    [
      "word/numbering.xml",
      `<w:numbering ${main}><w:abstractNum w:abstractNumId="0">${levels.map(([level, format]) => `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="${format}"/></w:lvl>`).join("")}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
    ],
  ]
  return zip(
    parts.map(([name, xml]) => [
      name,
      xml.replaceAll("xmlns:w=", "xmlns:" + prefix + "=").replaceAll("w:", prefix + ":"),
    ]),
  )
}

// A minimal .xlsx with one worksheet per sheet name and <sheetData> rows, so that large workbooks need no committed
// fixture.
// Cells with s="1" take the first of the number formats, and so on. A name without rows is a chart sheet. Other parts are
// such as the comments of a sheet.
function workbook(
  sheets: ReadonlyArray<readonly [string, string?]>,
  names = "",
  calculation = "",
  formats: readonly string[] = [],
  parts: ReadonlyArray<readonly [string, string]> = [],
) {
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
  const relationships = "http://schemas.openxmlformats.org/package/2006/relationships"
  const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  const type = "application/vnd.openxmlformats-officedocument.spreadsheetml"
  const each = (part: (index: number, name: string, kind: string) => string) =>
    sheets.map(([name, rows], i) => part(i + 1, name, rows === undefined ? "chartsheet" : "worksheet")).join("")
  return zip([
    [
      "[Content_Types].xml",
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${type}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${type}.styles+xml"/>${each((i, _, kind) => `<Override PartName="/xl/${kind}s/sheet${i}.xml" ContentType="${type}.${kind}+xml"/>`)}</Types>`,
    ],
    [
      "_rels/.rels",
      `<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ],
    [
      "xl/workbook.xml",
      `<workbook xmlns="${main}" xmlns:r="${office}"><sheets>${each((i, name) => `<sheet name="${name}" sheetId="${i}" r:id="rId${i}"/>`)}</sheets>${names && `<definedNames>${names}</definedNames>`}${calculation}</workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<Relationships xmlns="${relationships}">${each((i, _, kind) => `<Relationship Id="rId${i}" Type="${office}/${kind}" Target="${kind}s/sheet${i}.xml"/>`)}<Relationship Id="rId0" Type="${office}/styles" Target="styles.xml"/></Relationships>`,
    ],
    [
      "xl/styles.xml",
      `<styleSheet xmlns="${main}"><numFmts>${formats.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${code}"/>`).join("")}</numFmts><cellXfs><xf/>${formats.map((_, i) => `<xf numFmtId="${164 + i}"/>`).join("")}</cellXfs></styleSheet>`,
    ],
    ...sheets.map(([, rows], i) =>
      rows === undefined
        ? ([`xl/chartsheets/sheet${i + 1}.xml`, `<chartsheet xmlns="${main}"/>`] as const)
        : ([
            `xl/worksheets/sheet${i + 1}.xml`,
            `<worksheet xmlns="${main}"><sheetData>${rows}</sheetData></worksheet>`,
          ] as const),
    ),
    ...parts,
  ])
}

const links = (targets: ReadonlyArray<readonly [string, string]>) =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${targets.map(([type, target], i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join("")}</Relationships>`

// A minimal .pptx: the shapes of each slide, and the charts or diagrams that they show as rId1 and so on.
function presentation(
  slides: ReadonlyArray<{
    readonly shapes: string
    readonly hidden?: boolean
    readonly shows?: ReadonlyArray<readonly [string, string]>
  }>,
) {
  const spaces = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"`
  const type = "application/vnd.openxmlformats-officedocument.presentationml"
  const root = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
  return zip([
    [
      "[Content_Types].xml",
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="${type}.presentation.main+xml"/>${slides.map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="${type}.slide+xml"/>`).join("")}</Types>`,
    ],
    ["_rels/.rels", links([["officeDocument", "ppt/presentation.xml"]])],
    [
      "ppt/presentation.xml",
      `<p:presentation ${spaces}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldIdLst></p:presentation>`,
    ],
    ["ppt/_rels/presentation.xml.rels", links(slides.map((_, i) => ["slide", `slides/slide${i + 1}.xml`] as const))],
    ...slides.flatMap((slide, i) => [
      [
        `ppt/slides/slide${i + 1}.xml`,
        `<p:sld ${spaces}${slide.hidden ? ' show="0"' : ""}><p:cSld><p:spTree>${root}${slide.shapes}</p:spTree></p:cSld></p:sld>`,
      ] as const,
      [
        `ppt/slides/_rels/slide${i + 1}.xml.rels`,
        links((slide.shows ?? []).map(([type], n) => [type, `../parts/part${i + 1}-${n + 1}.xml`] as const)),
      ] as const,
      ...(slide.shows ?? []).map(
        ([, xml], n) => [`ppt/parts/part${i + 1}-${n + 1}.xml`, xml.replace("SPACES", spaces)] as const,
      ),
    ]),
  ])
}

const frame = (id: number, uri: string, content: string) =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Frame ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/${uri}">${content}</a:graphicData></a:graphic></p:graphicFrame>`

// Deflated entries and a central directory: enough of a zip for an Office package.
function zip(entries: ReadonlyArray<readonly [string, string]>) {
  const local: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [name, text] of entries) {
    const data = Buffer.from(text)
    const packed = deflateRawSync(data)
    // Version 2.0, deflate, 2024-01-01, CRC-32, sizes and name length, shared by the local header and the directory.
    const fields = Buffer.alloc(26)
    fields.writeUInt16LE(20, 0)
    fields.writeUInt16LE(8, 4)
    fields.writeUInt16LE(0x5821, 8)
    fields.writeUInt32LE(crc32(data), 10)
    fields.writeUInt32LE(packed.length, 14)
    fields.writeUInt32LE(data.length, 18)
    fields.writeUInt16LE(Buffer.byteLength(name), 22)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    fields.copy(header, 4)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    fields.copy(entry, 6)
    entry.writeUInt32LE(offset, 42)
    local.push(header, Buffer.from(name), packed)
    directory.push(entry, Buffer.from(name))
    offset += header.length + Buffer.byteLength(name) + packed.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(
    directory.reduce((size, part) => size + part.length, 0),
    12,
  )
  end.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...local, ...directory, end]))
}

// Zero-based column index to letters: 0 is A, 26 is AA.
function column(index: number): string {
  return (index < 26 ? "" : column(Math.floor(index / 26) - 1)) + String.fromCharCode(65 + (index % 26))
}

// Extra bytes in an unused object make a file larger without changing its text.
function longPdf(extra = 0) {
  const line = "A\\351".repeat(50)
  const text = `BT /F1 9 Tf 40 5700 Td 10 TL ${`(${line}) Tj T* `.repeat(560)}(FINAL MARKER) Tj ET 10 10 12 30 re f`
  const objects = [
    "<</Type/Catalog/Pages 2 0 R>>",
    "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 5800]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>",
    `<</Length ${text.length}>>\nstream\n${text}\nendstream`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>",
    `<</Length ${extra}>>\nstream\n${" ".repeat(extra)}\nendstream`,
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
    expect(rest.warning).toEqual({
      summary: "Some details not read",
      details: [expect.stringContaining("Vector drawings on page 1")],
      minor: true,
    })
    expect(rest.attachment).toBeUndefined()
    expect(rest.output.offset).toBe(result.output.next)
    expect(rest.output.next).toBeUndefined()
    const lines = [result.output.content, rest.output.content].flatMap((content) => content.split("\n"))
    const prefix = "Page 1: "
    expect(lines.every((line) => line.startsWith(prefix))).toBe(true)
    expect(lines.map((line) => line.slice(prefix.length)).join("")).toBe(expected)

    const firstRange = yield* Documents.read(proc, files, file, "long.pdf", { pages: "1" })
    if (firstRange.output.type !== "text" || !firstRange.output.next) throw new Error("Missing range continuation")
    expect(firstRange.continuation).toBe(`pages="1" and offset=${firstRange.output.next}`)
    expect(toModelContent("long.pdf", undefined, firstRange.output, firstRange.continuation)).toContain(
      `[Output truncated. Continue reading with pages="1" and offset=${firstRange.output.next}]`,
    )
    const nextRange = yield* Documents.read(proc, files, file, "long.pdf", {
      pages: "1",
      offset: firstRange.output.next,
    })
    if (nextRange.output.type !== "text") throw new Error("Expected continued PDF range")
    expect(
      [firstRange.output.content, nextRange.output.content]
        .flatMap((content) => content.split("\n"))
        .map((line) => line.slice(prefix.length))
        .join(""),
    ).toBe(expected)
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

it.live("a page that is a picture with a stamp counts as unread", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/lease.pdf")
    const page = "612 0 0 792 0 0"
    const strips = (count: number) =>
      Array.from({ length: count }, (_, index) => `612 0 0 ${792 / count} 0 ${(792 / count) * index}`)
    // A stamped scan, a sideways one, a letter with a logo, a scan with recognized text, a short page, and scans
    // stored as strips. PDF.js draws many strips in one step.
    const pictures = [[page], ["0 792 -612 0 612 0"], ["60 0 0 40 40 720"], [page], [], strips(4), strips(40)]
    const text = Array.from({ length: 20 }, () => "The tenant shall pay the rent.").join(") Tj 0 -14 Td (")
    const words = ["VDR 1.2.3 Page 7", "Page 8", "Dear Sir", text, "Annex", "Page 6", "Page 7"]
    yield* files.write(
      file,
      pdfOf(
        7,
        (number) => words[number - 1],
        undefined,
        (number) => pictures[number - 1]!,
      ),
    )
    const doc = yield* Documents.extract(proc, files, file, "lease.pdf")
    expect(doc.warnings).toContain("Scanned, with almost no readable text: pages 1–2, 6–7")
    expect(doc.warnings).toContain("Images on pages 3–4 are outside extracted text")
    // The assistant looks at the scans first, and a search still finds the stamp.
    expect(doc.visual).toEqual([1, 2, 6, 7, 3, 4])
    expect(doc.lines[0]).toEqual(["Page 1", "VDR 1.2.3 Page 7"])
    const found = yield* Documents.read(proc, files, file, "lease.pdf", { offset: 1 })
    expect(found.warning).toMatchObject({ summary: "Some content not read" })
    expect(found.warning).not.toHaveProperty("minor")
  }),
)

it.live("reads the text of a PDF over the attachment limit without attaching it", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/long.pdf")
    yield* files.write(file, longPdf())
    expect((yield* Documents.extract(proc, files, file, "long.pdf")).visual).toEqual([1])
    yield* files.write(file, longPdf(ReadToolFileSystem.MAX_MEDIA_INGEST_BYTES))
    const doc = yield* Documents.extract(proc, files, file, "long.pdf")
    expect(doc.lines[0]?.[1]).toContain("FINAL MARKER")
    expect(doc.notice).toContain("Vector drawings on")
    expect(doc.visual).toEqual([])
    expect(yield* Documents.locate(proc, files, file, "Page 1")).toEqual({ status: "available" })
    const stat: Environment.Files["stat"] = (path) =>
      files.stat(path).pipe(Effect.map((info) => ({ ...info, size: 100 * 1024 * 1024 + 1 })))
    const refused = yield* Documents.extract(proc, { ...files, stat }, file, "long.pdf").pipe(Effect.flip)
    expect(refused.message).toBe("Unreviewed long.pdf: Exceeds 100 MiB PDF limit.")
  }),
)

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
    // One extraction reads the file once.
    expect(state.reads).toBe(1)
  }),
)

it.live("keeps recent extractions within the memory budget and always the latest", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const { files, state } = countedFiles()
    const [a, b] = ["a.pdf", "b.pdf"]
    yield* files.write(AbsolutePath.make(`/${a}`), longPdf())
    yield* files.write(AbsolutePath.make(`/${b}`), longPdf())
    const extract = (name: string) => Documents.extract(proc, files, AbsolutePath.make(`/${name}`), name)
    // With no budget, only the most recently used extraction stays.
    const latest = (name: string) => extract(name).pipe(Effect.provideService(Documents.MemoryBudget, 0))

    yield* extract(a)
    const once = state.reads
    yield* extract(b)
    yield* extract(a)
    yield* extract(b)
    expect(state.reads).toBe(2 * once)

    yield* latest(a)
    yield* latest(a)
    expect(state.reads).toBe(2 * once)
    yield* latest(b)
    expect(state.reads).toBe(3 * once)
    yield* latest(a)
    expect(state.reads).toBe(4 * once)
  }),
)

// Whether everything a caller held is garbage. It collects from a timer, where the stack is almost empty: the collector
// takes a value left on the stack for a reference, and in the test's own calls one could stay there for the whole loop.
const collected = Effect.fnUntraced(function* (refs: ReadonlyArray<WeakRef<object>>) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) =>
          setTimeout(() => {
            Bun.gc(true)
            resolve()
          }),
        ),
    )
    if (refs.every((ref) => ref.deref() === undefined)) return true
  }
  return false
})

it.live("frees dropped extractions and what readers made of kept ones", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const names = ["a.pdf", "b.pdf", "c.pdf"]
    yield* Effect.forEach(names, (name) => files.write(AbsolutePath.make(`/${name}`), longPdf()))
    // Only the latest extraction stays. Each is read whole, as the modeling tool does.
    const refs = yield* Effect.forEach(names, (name) =>
      Effect.gen(function* () {
        const file = AbsolutePath.make(`/${name}`)
        const { output } = yield* Documents.read(proc, files, file, name, {}).pipe(
          Effect.provideService(Documents.WholeText, true),
        )
        const { values } = yield* Documents.text(proc, files, file, name)
        return { output: new WeakRef(output), values: new WeakRef(values) }
      }).pipe(Effect.provideService(Documents.MemoryBudget, 0)),
    )
    expect(yield* collected([...refs.slice(0, 2).map((ref) => ref.values), ...refs.map((ref) => ref.output)])).toBe(
      true,
    )
  }),
)

// Stands in for an Office engine that takes long: each run waits for `release`.
const slowEngine = Effect.fnUntraced(function* (dated = false, value = "42", warnings: string[] = []) {
  const proc = yield* AppProcess.Service
  const release = yield* Deferred.make<void>()
  const state = { runs: 0 }
  const run: AppProcess.Interface["run"] = () =>
    Effect.gen(function* () {
      state.runs++
      yield* Deferred.await(release)
      return {
        command: "engine",
        exitCode: 0,
        stdout: Buffer.from(JSON.stringify([[["Model!A1", value]], warnings, dated])),
        stderr: Buffer.alloc(0),
        stdoutTruncated: false,
        stderrTruncated: false,
      }
    })
  const runStream: AppProcess.Interface["runStream"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        state.runs++
        yield* Deferred.await(release)
        return Stream.make(JSON.stringify(["row", "Model!A1", value]), JSON.stringify(["end", warnings, dated]))
      }),
    )
  return { proc: { ...proc, run, runStream }, release: Deferred.succeed(release, undefined), state }
})

it.live("Word previews verify framework directory links without counting their contents twice", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const current = path.join(root, "Versions/Current")
    const manifest = yield* Effect.promise(async () => {
      await Bun.write(path.join(root, "Versions/A/python"), "python")
      await fs.symlink(path.join(root, "Versions/A"), current, "junction")
      const json = JSON.stringify({
        program: "Versions/Current",
        python: "Versions/Current/python",
        files: { "Versions/A/python": Hash.sha256("python") },
        links: { "Versions/Current": await fs.readlink(current) },
      })
      await Bun.write(path.join(root, "manifest.json"), json)
      return json
    })
    const engine = yield* slowEngine()
    yield* engine.release
    const preview = () =>
      withEnv({ OPENDILIGENCE_CALC_DIR: root, OPENDILIGENCE_CALC_SHA256: Hash.sha256(manifest) }, () =>
        Calc.wordPreview(engine.proc, {
          mime: "application/msword",
          size: 1,
          mtime: Option.none(),
          stream: () => Stream.make(new Uint8Array(1)),
        }),
      )
    yield* preview()
    expect(engine.state.runs).toBe(1)
    yield* Effect.promise(() => Bun.write(path.join(root, "Versions/A/extra.py"), ""))
    yield* preview()
    expect(engine.state.runs).toBe(1)
    yield* Effect.promise(async () => {
      await fs.unlink(path.join(root, "Versions/A/extra.py"))
      await fs.unlink(current)
      await fs.mkdir(path.join(root, "Versions/B"))
      await fs.symlink(path.join(root, "Versions/B"), current, "junction")
    })
    yield* preview()
    expect(engine.state.runs).toBe(1)
  }),
)

it.live("finishes and keeps a slow workbook after the search that started it gives up", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const engine = yield* slowEngine()
      const files = Environment.makeFiles(Environment.makeMemoryDriver())
      const file = AbsolutePath.make("/slow.xlsx")
      yield* files.write(file, new TextEncoder().encode("slow"))
      const extract = Documents.extract(engine.proc, files, file, "slow.xlsx")

      const search = yield* extract.pipe(Effect.forkChild({ startImmediately: true }))
      while (!engine.state.runs) yield* Effect.sleep("1 millis")
      yield* Fiber.interrupt(search)
      const next = yield* extract.pipe(Effect.forkChild({ startImmediately: true }))
      yield* engine.release
      expect((yield* Fiber.join(next)).lines).toEqual([["Model!A1", "42"]])
      expect((yield* extract).lines).toEqual([["Model!A1", "42"]])
      expect(engine.state.runs).toBe(1)
    }),
  ),
)

it.live("names everything that could not be read in a document, however much", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const warnings = Array.from({ length: 12 }, (_, index) => `Sheet${index + 1}: Not supported`)
      const engine = yield* slowEngine(false, "42", warnings)
      const files = Environment.makeFiles(Environment.makeMemoryDriver())
      const file = AbsolutePath.make("/model.xlsx")
      yield* files.write(file, new Uint8Array([1]))
      yield* engine.release
      const doc = yield* Documents.extract(engine.proc, files, file, "model.xlsx")
      expect(doc.notice).toBe(`Partial review of model.xlsx: ${warnings.join(", ")}`)
    }),
  ),
)

// A search looks at many documents as one text, where ripgrep only skips a byte order mark at the very start.
it.live("leaves out a byte order mark at the start of a document", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const engine = yield* slowEngine(false, "\uFEFFneedle")
      const files = Environment.makeFiles(Environment.makeMemoryDriver())
      const file = AbsolutePath.make("/marked.docx")
      yield* files.write(file, new TextEncoder().encode("PK"))
      yield* engine.release
      const { values } = yield* Documents.text(engine.proc, files, file, "marked.docx")
      expect(values.toString()).toBe("needle\n")
    }),
  ),
)

it.live("runs at most four Office extractions at once", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const engine = yield* slowEngine()
      const { files, state } = countedFiles()
      const names = [1, 2, 3, 4, 5, 6].map((number) => `${number}.xlsx`)
      yield* Effect.forEach(names, (name) => files.write(AbsolutePath.make(`/${name}`), new Uint8Array([1])))
      const reads = yield* Effect.forEach(names, (name) =>
        Documents.extract(engine.proc, files, AbsolutePath.make(`/${name}`), name).pipe(
          Effect.forkChild({ startImmediately: true }),
        ),
      )
      while (engine.state.runs < 4) yield* Effect.sleep("1 millis")
      yield* Effect.sleep("20 millis")
      expect(engine.state.runs).toBe(4)
      // Waiting files are not loaded yet: each can be hundreds of megabytes.
      expect(state.reads).toBe(4)
      yield* engine.release
      expect((yield* Fiber.joinAll(reads)).map((doc) => doc.lines.length)).toEqual([1, 1, 1, 1, 1, 1])
    }),
  ),
)

it.effect("a share that stops answering gives its place to the next file", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const memory = Environment.makeFiles(Environment.makeMemoryDriver())
    const files: Environment.Files = { ...memory, read: () => Effect.never }
    const names = [1, 2, 3, 4, 5].map((number) => `${number}.docx`)
    yield* Effect.forEach(names, (name) => memory.write(AbsolutePath.make(`/${name}`), new Uint8Array([1])))
    const reads = yield* Effect.forEach(names, (name) =>
      Documents.extract(proc, files, AbsolutePath.make(`/${name}`), name).pipe(
        Effect.flip,
        Effect.forkChild({ startImmediately: true }),
      ),
    )
    yield* TestClock.adjust("5 minutes")
    yield* TestClock.adjust("5 minutes")
    expect((yield* Fiber.joinAll(reads)).map((error) => error.message)).toEqual(
      names.map((name) => `Unreviewed ${name}: ${Environment.unavailableMessage}`),
    )
  }),
)

// Each run of the app opens the saved text again, and its file system starts without any extraction in memory.
const launch = <A, E, R>(
  data: string,
  use: (app: ReturnType<typeof countedFiles> & { readonly store: SavedText.Interface }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const store = yield* SavedText.Service
    const { files, state } = countedFiles()
    // The file's time only changes when a test changes it.
    const stat: Environment.Files["stat"] = (file) =>
      files.stat(file).pipe(Effect.map((info) => ({ ...info, mtimeMs: 1_000 })))
    return yield* use({ store, state, files: { ...files, stat } })
  }).pipe(
    Effect.provide(AppNodeBuilder.build(SavedText.node, [Global.node.replace(Global.layerWith({ data }))])),
    Effect.scoped,
  )

const openPdf = (data: string, name: string, deal: string, bytes = longPdf()) =>
  launch(data, ({ files, state, store }) =>
    Effect.gen(function* () {
      const proc = yield* AppProcess.Service
      const file = AbsolutePath.make(`/${name}`)
      yield* files.write(file, bytes)
      const doc = yield* Documents.extract(proc, files, file, name, { store, deal })
      expect(doc.lines.at(-1)?.[1].endsWith("FINAL MARKER")).toBe(true)
      return state.reads
    }),
  )

it.live("reuses saved searchability only for the observed document version", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    yield* launch(data, ({ files, state, store }) =>
      Effect.gen(function* () {
        const proc = yield* AppProcess.Service
        const file = AbsolutePath.make("/version.pdf")
        yield* files.write(file, longPdf())
        let version = ""
        const saved = {
          store,
          deal: "atlas",
          observe: (stamp: string) => {
            version = stamp
          },
        }
        expect(yield* Documents.save(proc, files, file, "version.pdf", saved)).toBe(true)
        const reads = state.reads
        expect(version).not.toBe("")
        expect(yield* Documents.cached(saved, file, version)).toBe(true)
        expect(yield* Documents.cached(saved, file, version + "changed")).toBeUndefined()
        const direct = yield* Documents.prepared(saved, file, "version.pdf", version)
        expect(direct?.values.toString()).toContain("FINAL MARKER")
        expect(yield* Documents.prepared(saved, file, "version.pdf", version + "changed")).toBeUndefined()
        expect(state.reads).toBe(reads)
      }),
    )
  }),
)

it.live("distinguishes omitted scans from nonexistent pages above the PDF attachment limit", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const data = (yield* tmpdirScoped()).path
    const file = AbsolutePath.make("/scan.pdf")
    const check = (mixed: boolean) =>
      launch(data, ({ files, store, state }) =>
        Effect.gen(function* () {
          const pdf = pdfOf(3, (page) => (mixed && page === 1 ? "Clause 10" : undefined))
          // Pad before the cross-reference table without changing the offsets of any objects.
          const start = pdf.indexOf("xref")
          const padding = ReadToolFileSystem.MAX_MEDIA_INGEST_BYTES
          const trailer = pdf
            .subarray(start)
            .toString()
            .replace(`startxref\n${start}`, `startxref\n${start + padding}`)
          yield* files.write(
            file,
            Buffer.concat([pdf.subarray(0, start), Buffer.alloc(padding, 32), Buffer.from(trailer)]),
          )
          const read = (pages: string) =>
            Documents.read(proc, files, file, "scan.pdf", { pages }, { store, deal: "atlas" })
          if (mixed) {
            const result = yield* read("1-3")
            expect(result.output).toMatchObject({ content: "Page 1: Clause 10" })
            expect(result.warning?.summary).toBe("Some content not read")
          }
          const scan = yield* read("2-3").pipe(Effect.flip)
          expect(scan.message).toContain("pages 2–3")
          expect(scan.message).toContain("20 MiB")
          expect((yield* read("4").pipe(Effect.flip)).message).toContain("no pages 4")
          return state.reads
        }),
      )
    // Targeted reads do not save a partial document as a full search snapshot.
    expect(yield* check(true)).toBe(3)
    expect(yield* check(false)).toBe(2)
    expect(yield* check(false)).toBe(2)
  }),
)

it.live("replaces saved text from earlier reader revisions", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    expect(yield* openPdf(data, "long.pdf", "atlas")).toBe(1)
    for (const version of [17, 18, 19, 20, 21, 22]) {
      const db = new Database(savedFile(data))
      db.run("UPDATE document_text SET stamp = ? || substr(stamp, instr(stamp, ':'))", [version])
      db.close()
      expect(yield* openPdf(data, "long.pdf", "atlas")).toBe(1)
      expect(yield* openPdf(data, "long.pdf", "atlas")).toBe(0)
    }
  }),
)

it.live("identifies empty documents before attempting extraction", () =>
  Effect.gen(function* () {
    for (const file of ["scan.pdf", "memo.docx", "model.xlsx"]) {
      const failure = yield* extractFile(file, new Uint8Array()).pipe(Effect.flip)
      expect(failure.message).toContain("empty")
    }
  }),
)

it.live("counts text in freshly prepared and cached documents without rereading their source", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    const prepare = (name: string, bytes: Uint8Array) =>
      launch(data, ({ files, state, store }) => Effect.gen(function* () {
        const proc = yield* AppProcess.Service
        const file = AbsolutePath.make(`/${name}`)
        yield* files.write(file, bytes)
        const searchable = yield* Documents.save(proc, files, file, name, { store, deal: "atlas" })
        return { searchable, reads: state.reads }
      }))
    const text = pdfOf(1, () => "Searchable text")
    const scan = pdfOf(1, () => undefined)
    expect((yield* prepare("text.pdf", text)).searchable).toBe(true)
    expect(yield* prepare("text.pdf", text)).toEqual({ searchable: true, reads: 0 })
    expect((yield* prepare("scan.pdf", scan)).searchable).toBe(false)
    expect(yield* prepare("scan.pdf", scan)).toEqual({ searchable: false, reads: 0 })
    const db = new Database(savedFile(data))
    db.run("UPDATE document_text SET notes = json_remove(notes, '$.searchable')")
    db.close()
    expect(yield* prepare("text.pdf", text)).toEqual({ searchable: true, reads: 0 })
    expect(yield* prepare("scan.pdf", scan)).toEqual({ searchable: false, reads: 0 })
  }),
)

it.live("reads a saved document again after a restart only if it changed", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    expect(yield* openPdf(data, "long.pdf", "atlas")).toBe(1)
    expect(yield* openPdf(data, "long.pdf", "atlas")).toBe(0)
    expect(yield* openPdf(data, "long.pdf", "atlas", new Uint8Array([...longPdf(), 10]))).toBe(1)
  }),
)

it.live("reads a PDF again that was replaced by one of the same size and time, also after a restart", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const data = (yield* tmpdirScoped()).path
    const file = AbsolutePath.make(path.join(root, "Offer.pdf"))
    const time = new Date("2026-01-05T10:00:00Z")
    const replace = (price: string) =>
      Effect.promise(async () => {
        await Bun.write(
          file + ".new",
          pdfOf(1, () => `Price: EUR ${price}`),
        )
        await fs.utimes(file + ".new", time, time)
        await fs.rename(file + ".new", file)
      })
    const read = Effect.gen(function* () {
      const store = yield* SavedText.Service
      const proc = yield* AppProcess.Service
      // A new file system has no extraction in memory, as after a restart.
      const files = { ...Environment.localFiles }
      const price = Documents.extract(proc, files, file, "Offer.pdf", { store, deal: "atlas" }).pipe(
        Effect.map((doc) => doc.lines[0]?.[1]),
      )
      return { price, stat: files.stat(file) }
    })
    const app = <A, E, R>(use: Effect.Effect<A, E, R>) =>
      use.pipe(
        Effect.provide(AppNodeBuilder.build(SavedText.node, [Global.node.replace(Global.layerWith({ data }))])),
        Effect.scoped,
      )

    yield* replace("10m")
    const before = yield* app(
      Effect.gen(function* () {
        const { price, stat } = yield* read
        expect(yield* price).toBe("Price: EUR 10m")
        const before = yield* stat
        yield* replace("90m")
        expect(yield* price).toBe("Price: EUR 90m")
        return before
      }),
    )
    yield* replace("45m")
    yield* app(
      Effect.gen(function* () {
        const { price, stat } = yield* read
        expect(yield* price).toBe("Price: EUR 45m")
        const { size, mtimeMs } = yield* stat
        expect({ size, mtimeMs }).toEqual({ size: before.size, mtimeMs: before.mtimeMs })
      }),
    )
  }),
)

it.live("deletes the saved text of a removed deal and keeps the others", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    yield* openPdf(data, "atlas.pdf", "atlas")
    yield* openPdf(data, "beacon.pdf", "beacon")
    yield* launch(data, ({ store }) => store.remove("atlas"))
    expect(yield* openPdf(data, "beacon.pdf", "beacon")).toBe(0)
    expect(yield* openPdf(data, "atlas.pdf", "atlas")).toBe(1)
  }),
)

it.live("does not save text for a deal that was removed while it was read", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const data = (yield* tmpdirScoped()).path
      const file = AbsolutePath.make("/slow.xlsx")
      const open = (meanwhile: (store: SavedText.Interface) => Effect.Effect<void>) =>
        launch(data, ({ files, store }) =>
          Effect.gen(function* () {
            const engine = yield* slowEngine()
            yield* files.write(file, new Uint8Array([1]))
            const read = yield* Documents.save(engine.proc, files, file, "slow.xlsx", { store, deal: "atlas" }).pipe(
              Effect.andThen(Effect.sync(() => engine.state.runs)),
              Effect.forkChild({ startImmediately: true }),
            )
            while (!engine.state.runs && !read.pollUnsafe()) yield* Effect.sleep("1 millis")
            yield* meanwhile(store)
            yield* engine.release
            return yield* Fiber.join(read)
          }),
        )
      expect(yield* open((store) => store.remove("atlas").pipe(Effect.orDie))).toBe(1)
      expect(yield* open(() => Effect.void)).toBe(1)
      expect(yield* open(() => Effect.void)).toBe(0)
    }),
  ),
)

it.live("does not save text for a deal that was removed before its turn to be read", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    yield* launch(data, ({ files, store }) =>
      Effect.gen(function* () {
        const proc = yield* AppProcess.Service
        const file = AbsolutePath.make("/long.pdf")
        yield* files.write(file, longPdf())
        const saved = { store, deal: "atlas", removals: store.removals("atlas") }
        yield* store.remove("atlas")
        yield* Documents.save(proc, files, file, "long.pdf", saved)
      }),
    )
    // The document has to be read again: 2 reads, as for one that was never saved.
    expect(yield* openPdf(data, "long.pdf", "atlas")).toBe(1)
  }),
)

it.live("gives the space of a removed deal's text back to the disk", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    yield* launch(data, ({ store }) =>
      Effect.gen(function* () {
        const used = () =>
          [...new Bun.Glob("**/*.db*").scanSync(data)].reduce(
            (sum, name) => sum + Bun.file(path.join(data, name)).size,
            0,
          )
        // Random bytes, because text this size would be compressed to almost nothing.
        const values = Buffer.from(crypto.getRandomValues(new Uint8Array(60_000)))
        yield* Effect.forEach([1, 2, 3, 4, 5, 6, 7, 8], (file) =>
          store.set({
            deal: "atlas",
            file: `/${file}.pdf`,
            stamp: "1",
            text: { labels: Buffer.from(""), values, warnings: [], visual: [], dated: false },
            removals: 0,
          }),
        )
        expect(used()).toBeGreaterThan(8 * 60_000)
        yield* store.remove("atlas")
        expect(used()).toBeLessThan(2 * 60_000)
      }),
    )
  }),
)

it.live("starts over when the saved text is damaged", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    yield* openPdf(data, "long.pdf", "atlas")
    const saved = [...new Bun.Glob("**/*.db").scanSync(data)]
    expect(saved).toHaveLength(1)
    yield* Effect.promise(() => Bun.write(path.join(data, saved[0]!), "damaged ".repeat(1_000)))
    expect(yield* openPdf(data, "long.pdf", "atlas")).toBe(1)
    expect(yield* openPdf(data, "long.pdf", "atlas")).toBe(0)
  }),
)

const marker = Buffer.from(crypto.getRandomValues(new Uint8Array(60_000)))
const saveMarker = (store: SavedText.Interface) =>
  store.set({
    deal: "atlas",
    file: "/atlas.pdf",
    stamp: "1",
    text: { labels: Buffer.from(""), values: marker, warnings: [], visual: [], dated: false },
    removals: store.removals("atlas"),
  })
// Random bytes can't be compressed, so a part of them is in the file as it is.
const keepsMarker = (data: string) =>
  Effect.promise(async () =>
    (
      await Promise.all(
        [...new Bun.Glob("**/*.db*").scanSync(data)].map((name) => Bun.file(path.join(data, name)).bytes()),
      )
    ).some((bytes) => Buffer.from(bytes).includes(marker.subarray(50_000, 50_100))),
  )
const savedFile = (data: string) => path.join(data, [...new Bun.Glob("**/*.db").scanSync(data)][0]!)

it.live("maintenance only invalidates concurrent saves when it removes saved text", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    yield* launch(data, ({ store }) => Effect.gen(function* () {
      yield* saveMarker(store)
      const before = store.removals("atlas")
      yield* store.removeFiles("atlas", () => Effect.succeed([]), true)
      expect(store.removals("atlas")).toBe(before)
      yield* store.removeFiles("atlas", (files) => Effect.succeed(files), true)
      expect(store.removals("atlas")).toBe(before + 1)
      yield* store.set({ deal: "atlas", file: "/atlas.pdf", stamp: "1", text: { labels: Buffer.from(""), values: marker, warnings: [], visual: [], dated: false }, removals: before })
      expect(yield* store.has("/atlas.pdf", ["1"])).toBe(false)
    }))
  }),
)

it.live("deletes the text of removed files and nothing else, also between other text", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    // Short texts share a page of the database, so deleting one frees no page.
    const values = Buffer.from(crypto.getRandomValues(new Uint8Array(300)))
    const text = { labels: Buffer.from(""), values, warnings: [], visual: [], dated: false }
    const late = yield* launch(data, ({ store }) =>
      Effect.gen(function* () {
        const save = (deal: string, file: string, removals: number) =>
          store.set({
            deal,
            file,
            stamp: "1",
            text: file === "/gone.pdf" ? text : { ...text, values: Buffer.from("kept") },
            removals,
          })
        yield* save("atlas", "/gone.pdf", 0)
        yield* save("atlas", "/kept.pdf", 0)
        yield* save("beacon", "/other.pdf", 0)
        const before = store.removals("atlas")
        yield* store.removeFiles("atlas", (files) => {
          expect(files.toSorted()).toEqual(["/gone.pdf", "/kept.pdf"])
          return Effect.succeed(["/gone.pdf", "/other.pdf"])
        })
        // A read that started before the file was removed ends now.
        yield* save("atlas", "/gone.pdf", before)
        return yield* Effect.forEach(["/gone.pdf", "/kept.pdf", "/other.pdf"], (file) => store.has(file, ["1"]))
      }),
    )
    expect(late).toEqual([false, true, true])
    const bytes = yield* Effect.promise(() => Bun.file(savedFile(data)).bytes())
    expect(Buffer.from(bytes).includes(values.subarray(200, 250))).toBe(false)
  }),
)

it.live("deletes a removed deal's text and saves text again when the file is damaged inside", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    yield* launch(data, ({ store }) => saveMarker(store))
    // The first page stays, so the file still opens. The next ones say where the text is.
    const damage = Effect.promise(async () => {
      const bytes = Buffer.from(await Bun.file(savedFile(data)).bytes())
      await Bun.write(savedFile(data), bytes.fill("damaged ", 4_096, 4 * 4_096))
    })
    yield* damage
    expect(yield* keepsMarker(data)).toBe(true)
    yield* launch(data, ({ store }) => store.remove("atlas"))
    expect(yield* keepsMarker(data)).toBe(false)
    yield* launch(data, ({ store }) => saveMarker(store))
    yield* damage
    yield* launch(data, ({ store }) =>
      Effect.gen(function* () {
        // Searches read files at the same time.
        expect(
          yield* Effect.all([store.get("/atlas.pdf", ["1"]), store.has("/atlas.pdf", ["1"])], {
            concurrency: "unbounded",
          }),
        ).toEqual([undefined, false])
        yield* saveMarker(store)
        expect((yield* store.get("/atlas.pdf", ["1"]))?.values.equals(marker)).toBe(true)
      }),
    )
  }),
)

it.live("deletes a removed deal's text when the database refuses, or fails", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    const refuse = Effect.sync(() => {
      using db = new Database(savedFile(data))
      db.run("CREATE TRIGGER refuse BEFORE DELETE ON document_text BEGIN SELECT RAISE(ABORT, 'refused'); END")
    })
    yield* launch(data, ({ store }) => saveMarker(store))
    yield* refuse
    yield* launch(data, ({ store }) => store.remove("atlas"))
    expect(yield* keepsMarker(data)).toBe(false)
    yield* launch(data, ({ store }) => saveMarker(store))
    yield* refuse
    const removed = yield* launch(data, ({ store }) =>
      Effect.gen(function* () {
        yield* store.has("/atlas.pdf", ["1"])
        const release = yield* Effect.promise(() => keepDatabase(savedFile(data)))
        const exit = yield* store.remove("atlas").pipe(Effect.exit)
        yield* Effect.promise(release)
        // Once the file can be opened again, text is saved again without a restart.
        yield* saveMarker(store)
        expect((yield* store.get("/atlas.pdf", ["1"]))?.values.equals(marker)).toBe(true)
        return exit
      }),
    )
    expect(removed._tag).toBe("Failure")
  }),
)

it.live("attaches the original of a saved PDF that has more than text", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const data = (yield* tmpdirScoped()).path
    yield* openPdf(data, "long.pdf", "atlas")
    const doc = yield* launch(data, ({ files, store }) =>
      Effect.gen(function* () {
        const file = AbsolutePath.make("/long.pdf")
        yield* files.write(file, longPdf())
        return yield* Documents.read(proc, files, file, "long.pdf", {}, { store, deal: "atlas" })
      }),
    )
    expect(doc.notice).toContain("Vector drawings on page 1 are outside extracted text")
    expect(Buffer.from(doc.attachment!.bytes).equals(Buffer.from(longPdf()))).toBe(true)
  }),
)

it.effect("reads a saved workbook again on another day only if it uses the date", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const data = (yield* tmpdirScoped()).path
      const open = (dated: boolean) =>
        launch(data, ({ files, store }) =>
          Effect.gen(function* () {
            const engine = yield* slowEngine(dated)
            yield* engine.release
            const file = AbsolutePath.make(`/${dated}.xlsx`)
            yield* files.write(file, new Uint8Array([1]))
            yield* Documents.extract(engine.proc, files, file, "Model.xlsx", { store, deal: "atlas" })
            return engine.state.runs
          }),
        )
      expect([yield* open(false), yield* open(true)]).toEqual([1, 1])
      expect([yield* open(false), yield* open(true)]).toEqual([0, 0])
      yield* TestClock.adjust("1 day")
      expect([yield* open(false), yield* open(true)]).toEqual([0, 1])
    }),
  ),
)

const officeAt = process.env.OPENDILIGENCE_OFFICE_ENGINE ? it.effect : it.effect.skip
officeAt("reads every row of a workbook whose rows and cells have no addresses", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const { files } = countedFiles()
    const file = AbsolutePath.make("/model.xlsx")
    const row = (...values: number[]) => `<row>${values.map((value) => `<c><v>${value}</v></c>`).join("")}</row>`
    yield* files.write(file, workbook([["Model", row(100, 200) + row(30, 45) + row(12, 11)]]))
    const doc = yield* Documents.extract(proc, files, file, "model.xlsx")
    expect(["A1", "B1", "A2", "B2", "A3", "B3"].map((cell) => shown(doc, `Model!${cell}`))).toEqual([
      "100",
      "200",
      "30",
      "45",
      "12",
      "11",
    ])
    // The step that adds addresses can't read this one, which the Excel library can.
    yield* files.write(file, workbook([["Model", '<row r="1"><c r="&#65;1"><v>7</v></c></row>']]))
    expect(shown(yield* Documents.extract(proc, files, file, "model.xlsx"), "Model!A1")).toBe("7")
  }),
)

officeAt("reads a saved workbook again on another day if only a name uses the date", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    const proc = yield* AppProcess.Service
    const open = (names: string) =>
      launch(data, ({ files, state, store }) =>
        Effect.gen(function* () {
          const file = AbsolutePath.make(`/${names.length}.xlsx`)
          const row = '<row r="1"><c r="A1"><f>ReportDate-30</f></c></row>'
          yield* files.write(file, workbook([["Model", row]], names))
          const doc = yield* Documents.extract(proc, files, file, "Model.xlsx", { store, deal: "atlas" })
          return { value: Number.parseInt(shown(doc, "Model!A1")!), reads: state.reads }
        }),
      )
    const dated = '<definedName name="ReportDate">TODAY()</definedName>'
    const fixed = '<definedName name="ReportDate">46000</definedName>'
    const [first] = [yield* open(dated), yield* open(fixed)]
    yield* TestClock.adjust("1 day")
    expect(yield* open(dated)).toEqual({ value: first.value + 1, reads: 1 })
    expect(yield* open(fixed)).toEqual({ value: 45_970, reads: 0 })
  }),
)

officeAt("reads a saved workbook again on another day if part of it could not be checked for the date", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    const proc = yield* AppProcess.Service
    const model = (formula: string) => ["Model", `<row r="1"><c r="A1"><f>${formula}</f></c></row>`] as const
    const today = '<row r="1"><c r="A1"><f>TODAY()</f></c></row>'
    const text = `<is><t>${"x".repeat(32_000)}</t></is>`
    const rows = (length: number, row: (number: number) => string) =>
      Array.from({ length }, (_, i) => row(i + 2)).join("")
    const workbooks = {
      // More text than Core reads from the engine, so the export stops before the sheet with the date.
      full: workbook([
        model("Dates!A1-30"),
        ["Notes", rows(600, (row) => `<row r="${row}"><c r="A${row}" t="inlineStr">${text}</c></row>`)],
        ["Dates", today],
      ]),
      // More hidden rows and defined names than one export lists.
      sheet: workbook([
        model("Dates!A300000-30"),
        [
          "Dates",
          '<row r="1"><c r="A1"><v>1</v></c></row>' +
            rows(100_001, (row) => `<row r="${2 * row}" hidden="1"/>`) +
            '<row r="300000"><c r="A300000"><f>TODAY()</f></c></row>',
        ],
      ]),
      names: workbook(
        [model("ReportDate-30")],
        '<definedName name="ReportDate">TODAY()</definedName>' +
          rows(100_001, (row) => `<definedName name="old_${row}">#REF!</definedName>`),
      ),
    }
    const open = Effect.forEach(Object.entries(workbooks), ([name, bytes]) =>
      launch(data, ({ files, store }) =>
        Effect.gen(function* () {
          const file = AbsolutePath.make(`/${name}.xlsx`)
          yield* files.write(file, bytes)
          const doc = yield* Documents.extract(proc, files, file, `${name}.xlsx`, { store, deal: "atlas" })
          return Number.parseInt(shown(doc, "Model!A1")!)
        }),
      ),
    )
    const first = yield* open
    yield* TestClock.adjust("1 day")
    expect(yield* open).toEqual(first.map((value) => value + 1))
  }),
)

it.live("says that a file is locked or its share is unavailable, not that it is unreadable", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const { files } = countedFiles()
    const file = AbsolutePath.make("/long.pdf")
    yield* files.write(file, longPdf())
    const failing = (code: string) => () =>
      Effect.fail(new Environment.Failed({ path: file, cause: Object.assign(new Error(code), { code }) }))
    const message = (broken: Partial<Environment.Files>) =>
      Documents.extract(proc, { ...files, ...broken }, file, "long.pdf").pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      )
    const unavailable = `Unreviewed long.pdf: ${Environment.unavailableMessage}`
    expect(yield* message({ read: failing("EBUSY") })).toBe(unavailable)
    expect(yield* message({ stat: failing("ETIMEDOUT") })).toBe(unavailable)
    expect(yield* message({ read: failing("EINVAL") })).toBe("Unreviewed long.pdf: Unreadable or unsupported document.")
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
    // The passage may well be there.
    const locked = {
      ...files,
      read: () => Effect.fail(new Environment.Failed({ path: file, cause: { code: "EBUSY" } })),
    }
    expect(yield* Documents.locate(proc, locked, file, "L1")).toEqual({ status: "unreadable" })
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
    expect(yield* Documents.locate(proc, files, file, "Page 1")).toEqual({ status: "unreadable" })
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

office("names every sheet it can't read exactly, and gives one reason once", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/charts.xlsx")
    const charts = ["Paragraph 01", "Paragraph 02", "Chart 3"]
    const rows = '<row r="1"><c r="A1"><v>1</v></c></row>'
    yield* files.write(file, workbook([["Model", rows], ...charts.map((name) => [name] as const)]))
    const doc = yield* Documents.extract(proc, files, file, "charts.xlsx")
    expect(doc.notice?.split(charts.join(", "))).toHaveLength(2)
  }),
)

it.live("says when a workbook's format is too old to read", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    // The first record of an Excel 4.0 file. Later versions keep the workbook inside an OLE file.
    const file = AbsolutePath.make("/old.xls")
    yield* files.write(file, new Uint8Array([0x09, 0x04, 0x06, 0x00, 0x00, 0x00, 0x10, 0x00]))
    const failure = yield* Documents.extract(proc, files, file, "old.xls").pipe(Effect.flip)
    expect(failure.message).toBe(
      "Unreviewed old.xls: Excel 4.0 and older formats are not supported. Save it as .xlsx and retry.",
    )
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

office("reads clause numbers, fields, table rows and text boxes of a Word document", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/contract.docx")
    const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
    const paragraph = (content: string) => `<w:p>${content}</w:p>`
    const clause = (level: number, content: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr>${content}</w:p>`
    const field = (code: string, saved?: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>${code}</w:instrText></w:r>${saved === undefined ? "" : `<w:r><w:fldChar w:fldCharType="separate"/></w:r>${run(saved)}`}<w:r><w:fldChar w:fldCharType="end"/></w:r>`
    const row = (header: boolean, ...cells: string[]) =>
      `<w:tr>${header ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}${cells.map((cell) => `<w:tc>${cell}</w:tc>`).join("")}</w:tr>`
    const cell = (text: string) => paragraph(text && run(text))
    const table = (...rows: string[]) =>
      `<w:tbl><w:tblGrid>${"<w:gridCol/>".repeat(3)}</w:tblGrid>${rows.join("")}</w:tbl>`
    const box = (text: string) =>
      `<w:r><w:pict><v:shape style="width:72pt;height:36pt"><v:textbox><w:txbxContent>${cell(text)}</w:txbxContent></v:textbox></v:shape></w:pict></w:r>`
    const long = "The Seller shall indemnify the Buyer. ".repeat(30).trim()
    yield* files.write(
      file,
      word(
        [
          clause(0, run("Termination")),
          clause(1, run("Either party may terminate on notice.")),
          clause(1, `${run("Clause ")}${field("REF a", "1.1")}${run(" survives. See ")}${field("REF b")}${run(".")}`),
          table(
            row(true, cell("Tranche"), cell("Amount"), cell("Margin")),
            row(false, cell("Term A"), cell(""), cell("4.5%") + paragraph(run("5% from 2027 ") + field("REF margin"))),
          ),
          paragraph(`${run("Signed")}${box("Subject to board approval")}`),
          table(row(false, clause(0, run("Indemnity")), cell(long), cell(""))),
        ].join(""),
        [
          [0, "%1."],
          [1, "%1.%2"],
        ],
      ),
    )
    const doc = yield* Documents.extract(proc, files, file, "contract.docx")
    expect(doc.lines.map(([label, value]) => [label, value.replace(/ +/g, " ").trim()])).toEqual([
      ["Paragraph 1", "1. Termination"],
      ["Paragraph 2", "1.1 Either party may terminate on notice."],
      ["Paragraph 3", "1.2 Clause 1.1 survives. See [field without saved text] ."],
      ["Paragraph 4 (table 1, row 1, header)", "Tranche | Amount | Margin"],
      ["Paragraph 7 (table 1, row 2)", "Term A | | 4.5% / 5% from 2027 [field without saved text]"],
      ["Paragraph 11", "Signed [text box: Subject to board approval]"],
      // Whole clauses in a table keep a line each.
      ["Paragraph 12 (table 2, row 1, column 1)", "2. Indemnity"],
      ["Paragraph 13 (table 2, row 1, column 2)", long],
    ])
    expect(doc.notice).toBe(
      "Partial review of contract.docx: Cross-references or other fields without saved text: Paragraph 3, table 1, row 2, column 3, Paragraph 10",
    )
  }),
)

office("identifies the Word table where a merged cell hides text", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/terms.docx")
    const cell = (text: string, merge = "") =>
      `<w:tc><w:tcPr>${merge}</w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`
    const table = (rows: string) => `<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>${rows}</w:tbl>`
    const first = table(`<w:tr>${cell("Name")}${cell("Rate")}</w:tr>`)
    const cap = `<w:tr>${cell("Cap")}${cell("5%", '<w:vMerge w:val="restart"/>')}</w:tr>`
    const debt = `<w:tr>${cell("Debt")}${cell("97%", "<w:vMerge/>")}</w:tr>`
    yield* files.write(file, word(first + "<w:p/>" + table(cap + debt), []))
    const doc = yield* Documents.extract(proc, files, file, "terms.docx")
    expect(doc.notice).toContain("Text that is hidden in merged table cells is left out: table 2")
    expect(doc.lines.map(([, text]) => text)).toContain("Debt | [merged with the cell above]")
    expect(JSON.stringify(doc.lines)).not.toContain("97%")
  }),
)

office("preserves Word revisions and footnotes with equivalent XML prefixes", () =>
  Effect.gen(function* () {
    const body =
      '<w:p><w:del w:id="2" w:author="A"><w:r><w:delText>ten</w:delText></w:r></w:del><w:ins w:id="3" w:author="A"><w:r><w:t>five</w:t></w:r></w:ins><w:r><w:footnoteReference w:id="1"/></w:r></w:p>'
    for (const prefix of ["w", "legal"]) {
      const doc = yield* extractFile("redline.docx", word(body, [], "Footnote evidence", prefix))
      expect(doc.lines[0]?.[1]).toContain("[Deletion: ten][Insertion: five]")
      expect(doc.lines.some(([place, text]) => place.includes("Footnote") && text.includes("Footnote evidence"))).toBe(
        true,
      )
      expect(doc.notice).toContain("Tracked changes unresolved")
    }
  }),
)

office("names embedded Excel, charts and SmartArt separately at their Word paragraphs", () =>
  Effect.gen(function* () {
    const body = [
      '<w:object xmlns:o="urn:schemas-microsoft-com:office:office"><v:shape><v:imagedata/></v:shape><o:OLEObject ProgID="Excel.Sheet.12"/></w:object>',
      '<w:drawing><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/></w:drawing>',
      '<w:drawing><dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"/></w:drawing>',
    ]
      .map((item) => "<w:p><w:r><w:t>Evidence</w:t>" + item + "</w:r></w:p>")
      .join("")
    const doc = yield* extractFile("objects.docx", word(body, []))
    expect(doc.notice).toContain("Embedded Excel workbooks not read: Paragraph 1")
    expect(doc.notice).toContain("Charts not read: Paragraph 2")
    expect(doc.notice).toContain("SmartArt not read: Paragraph 3")
  }),
)

office("reads every paragraph and table row of a Word document with tracked changes", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/redline.docx")
    let id = 1
    const by = () => `w:id="${id++}" w:author="Counsel" w:date="2026-01-01T00:00:00Z"`
    const run = (text: string, format = "") => `<w:r>${format}<w:t xml:space="preserve">${text}</w:t></w:r>`
    const changed = (kind: string, text: string) =>
      `<w:${kind} ${by()}><w:r><w:${kind === "del" ? "delText" : "t"} xml:space="preserve">${text}</w:${kind === "del" ? "delText" : "t"}></w:r></w:${kind}>`
    const paragraph = (content: string, properties = "") =>
      `<w:p>${properties && `<w:pPr>${properties}</w:pPr>`}${content}</w:p>`
    const marked = (kind: string, text: string) => paragraph(changed(kind, text), `<w:rPr><w:${kind} ${by()}/></w:rPr>`)
    const clause = (content: string, change = "") =>
      paragraph(content, `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>${change}`)
    const box = (text: string) =>
      `<w:r><w:pict><v:shape style="width:72pt;height:36pt"><v:textbox><w:txbxContent>${paragraph(text)}${paragraph(run("Initials"))}</w:txbxContent></v:textbox></v:shape></w:pict></w:r>`
    const field = (code: string, saved: string) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>${code}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${saved}<w:r><w:fldChar w:fldCharType="end"/></w:r>`
    const row = (change: string, ...cells: string[]) =>
      `<w:tr>${change && `<w:trPr><w:${change} ${by()}/></w:trPr>`}${cells.map((cell) => `<w:tc>${cell}</w:tc>`).join("")}</w:tr>`
    yield* files.write(
      file,
      word(
        [
          paragraph(run("The cap is ") + changed("del", "10%") + changed("ins", "20%") + run(".")),
          marked("ins", "The Seller indemnifies the Buyer."),
          paragraph(run("After the new paragraph.")),
          // LibreOffice writes these marks with an end tag.
          marked("del", "The Buyer waives all claims.").replace(/(<w:rPr><w:del [^>]*)\/>/, "$1></w:del>"),
          paragraph(run("After the deleted paragraph.")),
          marked("moveFrom", "Notices go to the CFO."),
          marked("moveTo", "Notices go to the CFO."),
          paragraph(
            run("Time is ") + run("of the essence", `<w:rPr><w:b/><w:rPrChange ${by()}><w:rPr/></w:rPrChange></w:rPr>`),
          ),
          clause(run("Newly numbered"), `<w:pPrChange ${by()}><w:pPr/></w:pPrChange>`),
          `<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>${[
            row("", paragraph(run("Term A")), paragraph(run("100"))),
            row("ins", paragraph(changed("ins", "Term B")), paragraph(changed("ins", "200"))),
            row("del", paragraph(changed("del", "Term C")), paragraph(changed("del", "300"))),
          ].join("")}</w:tbl>`,
          paragraph(
            run("Signed") + `<w:ins ${by()}>${box(run("Subject to ") + changed("ins", "board approval"))}</w:ins>`,
          ),
          paragraph(run("Fees") + `<w:ins ${by()}>${run(" and VAT")}${changed("del", " and costs")}</w:ins>`),
          paragraph(
            run("Subject to ") + `<w:ins ${by()}>${run("Clause ")}${field("REF a", run("5.2"))}</w:ins>` + run("."),
          ),
          paragraph(`${run("See ")}${field("REF b", changed("del", "6") + changed("ins", "7"))}`),
          paragraph(`<w:hyperlink w:anchor="a">${run("Annex ")}${changed("ins", "B")}</w:hyperlink>`),
          paragraph(run("End")),
        ].join(""),
        [[0, "%1."]],
      ),
    )
    const doc = yield* Documents.extract(proc, files, file, "redline.docx")
    expect(doc.lines).toEqual([
      ["Paragraph 1", "The cap is [Deletion: 10%][Insertion: 20%]."],
      ["Paragraph 2", "[Insertion: The Seller indemnifies the Buyer.]"],
      ["Paragraph 3", "After the new paragraph."],
      ["Paragraph 4", "[Deletion: The Buyer waives all claims.]"],
      ["Paragraph 5", "After the deleted paragraph."],
      ["Paragraph 6", "[MoveFrom: Notices go to the CFO.]"],
      ["Paragraph 7", "[MoveTo: Notices go to the CFO.]"],
      ["Paragraph 8", "Time is of the essence"],
      ["Paragraph 9", "1. Newly numbered"],
      ["Paragraph 10 (table 1, row 1)", "Term A | 100"],
      ["Paragraph 12 (table 1, row 2)", "[Insertion: Term B] | [Insertion: 200]"],
      ["Paragraph 14 (table 1, row 3)", "[Deletion: Term C] | [Deletion: 300]"],
      ["Paragraph 16", "Signed[Insertion:  [text box: Subject to [Insertion: board approval] / Initials] ]"],
      ["Paragraph 17", "Fees[Insertion:  and VAT[Deletion:  and costs]]"],
      ["Paragraph 18", "Subject to [Insertion: Clause 5.2]."],
      ["Paragraph 19", "See [Deletion: 6][Insertion: 7]"],
      ["Paragraph 20", "Annex [Insertion: B]"],
      ["Paragraph 21", "End"],
    ])
    expect(doc.notice).toBe("Partial review of redline.docx: Tracked changes unresolved")
  }),
)

office("reads Word text inside marks that force its direction", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
    const read = (name: string, ...paragraphs: string[]) =>
      Effect.gen(function* () {
        const file = AbsolutePath.make(`/${name}`)
        yield* files.write(file, word(paragraphs.map((content) => `<w:p>${content}</w:p>`).join(""), []))
        return yield* Documents.extract(proc, files, file, name)
      })
    const marked = yield* read(
      "marks.docx",
      `${run("The cap is ")}<w:bdo w:val="rtl">${run("10%")}</w:bdo>${run(" of the price.")}`,
      `<w:dir w:val="ltr">${run("Notices ")}<w:bdo w:val="ltr">${run("in writing")}</w:bdo></w:dir>`,
      `<w:hyperlink w:anchor="a"><w:dir w:val="rtl">${run("Annex")}</w:dir></w:hyperlink>`,
      `<w:smartTag w:uri="a" w:element="b">${run("Smart ")}</w:smartTag><w:customXml w:element="c">${run("custom")}</w:customXml>`,
    )
    expect(marked.lines).toEqual([
      ["Paragraph 1", "The cap is 10% of the price."],
      ["Paragraph 2", "Notices in writing"],
      ["Paragraph 3", "Annex"],
      ["Paragraph 4", "Smart custom"],
    ])
    expect(marked.notice).toBeUndefined()
    const changed = yield* read(
      "both.docx",
      `<w:bdo w:val="rtl">${run("Cap ")}<w:ins w:id="1" w:author="Counsel">${run("20%")}</w:ins></w:bdo>`,
    )
    expect(changed.lines).toEqual([["Paragraph 1", "Cap [Insertion: 20%]"]])
  }),
)

office("reads Excel's saved values and formulas from binary workbooks", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const full = Effect.provideService(Documents.WorkbookNumbers, "full")
    // The same cells as the .xlsx, with every formula's text marked approximate.
    const approximate = (doc: { readonly lines: ReadonlyArray<readonly [string, string]> }) =>
      doc.lines.map(([label, value]) => [label, value.replace("[formula =", "[approximate formula =")] as const)
    const xls = yield* extractFixture(files, "model.xls")
    expect(xls.lines).toEqual(approximate(yield* extractFixture(files, "model.xlsx")))
    expect((yield* full(extractFixture(files, "model.xls"))).lines).toEqual(
      approximate(yield* full(extractFixture(files, "model.xlsx"))),
    )
    expect(xls.notice).toContain("Values are Excel's saved results, not recalculated")
    expect(xls.notice).toContain("Number formats are not applied")

    expect((yield* extractFixture(files, "financial-model.xls")).lines).toEqual([
      ["Forecast!A1", "1234.6"],
      ["Forecast!A2", "0.123456"],
      ["Forecast!A3", "2024-01-01"],
      ["Forecast!A4", "2469.2 [approximate formula =A1*2; verify result]"],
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

office("keeps the values of a .xlsb sheet when some of its formulas cannot be read", () =>
  Effect.gen(function* () {
    // The reader fails on a CHOOSE with four choices. That used to drop every sheet with one.
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const doc = yield* extractFixture(files, "choose.xlsb")
    expect(doc.lines.map(([label, value]) => [label, value.split(" [")[0]])).toEqual([
      ["Assumptions!A1", "Scenario"],
      ["Assumptions!B1", "2"],
      ["Assumptions!C1", "4"],
      ["Assumptions!A2", "Revenue"],
      ["Assumptions!B2", "5000"],
      ["Assumptions!A3", "Growth"],
      ["Assumptions!B3", "0.2"],
      ["Assumptions!A4", "Next year"],
      ["Assumptions!B4", "6000"],
      ["Assumptions!A5", "Half"],
      ["Assumptions!B5", "2500"],
      ["Assumptions!C5", "2"],
      ["Cases!A1", "1"],
      ["Cases!B1", "2"],
      ["Cases!C1", "0.2"],
      ["Cases!A2", "3"],
      ["Cases!B2", "6"],
      ["Cases!C2", "0.3"],
      ["Other!A1", "1"],
    ])
    expect(shown(doc, "Assumptions!C1")).toContain("approximate formula =B1*2;")
    expect(shown(doc, "Assumptions!B4")).toContain("approximate formula =B2*(1+B3);")
    expect(shown(doc, "Cases!B2")).toContain("approximate formula =A2*2;")
    expect(shown(doc, "Cases!C2")).toBe("0.3 [formula not readable; verify result]")
    expect(doc.notice).toContain(
      "Some formulas could not be read, so a number shown without a formula can still be calculated, on: Assumptions",
    )
    expect(doc.notice).not.toContain("Assumptions, Cases")
  }),
)

office("leaves out formula text of a binary workbook that is wrong and marks the rest approximate", () =>
  Effect.gen(function* () {
    // The reader shows =SUM(Q1:Q3!B5) as one sheet, and an array constant and a table reference as SUM().
    const doc = yield* extractFixture(Environment.makeFiles(Environment.makeMemoryDriver()), "approximate.xlsb")
    expect(doc.lines).toEqual([
      ["Tot!A1", "60 [approximate formula =SUM('Q1'!B5:B5); verify result]"],
      ["Tot!B1", "6 [formula not readable; verify result]"],
      ["Tot!C1", "7 [formula not readable; verify result]"],
      ["Q1!B5", "10"],
      ["Q2!B5", "20"],
      ["Q3!B5", "30"],
    ])
    expect(doc.notice).toContain(
      "Formula text is approximate: a link to another workbook can look like one inside this workbook, a sum across sheets can show only the first sheet, and a table or array can be missing",
    )
  }),
)

office("shows figures in thousands and millions as Excel does", () =>
  Effect.gen(function* () {
    const formats = ["$#,##0.0,,&quot;m&quot;", "#,##0.0,", "0,,", "0.0,,;(0.0,,)", "0.00%"]
    const figures = [2_500_000, 1_234_500, 2_600_000, -2_500_000, 0.125]
    const doc = yield* extractFile(
      "millions.xlsx",
      workbook(
        [
          [
            "Model",
            figures
              .map((value, i) => `<row r="${i + 1}"><c r="A${i + 1}" s="${i + 1}"><v>${value}</v></c></row>`)
              .join(""),
          ],
        ],
        "",
        "",
        formats,
      ),
    )
    expect(doc.lines.map(([, text]) => text)).toEqual([
      "$2.5m [stored: 2500000]",
      "1,234.5 [stored: 1234500]",
      "3 [stored: 2600000]",
      "(2.5) [stored: -2500000]",
      "12.50%",
    ])
  }),
)

office("shows the stored number where the format rounds or hides it", () =>
  Effect.gen(function* () {
    const figures = [
      [21.5, "0", "22 [stored: 21.5]"],
      [22, "0", "22"],
      [-1234.56, "#,##0_);(#,##0)", "(1,235) [stored: -1234.56]"],
      [0.12345, "0.0%", "12.3% [stored: 0.12345]"],
      [0.5, "0%", "50%"],
      [4.476, "0.0x", "4.5x [stored: 4.476]"],
      [4.5, "0.0x", "4.5x"],
      [1234, "&quot;Q1 &quot;#,##0", "Q1 1,234"],
      [1500, "[&gt;=1000]0.0,&quot;k&quot;;0", "1.5k [stored: 1500]"],
      // Negative figures in red have no sign in the text.
      [-12, "#,##0;[Red]#,##0", "12 [stored: -12]"],
      [-12, "#,##0;[Red]-#,##0", "-12"],
      // The sum of 0.1 and 0.2.
      [0.30000000000000004, "0.0", "0.3 [stored: 0.30000000000000004]"],
      [0.004, "0.00;-0.00;-", "0.00 [stored: 0.004]"],
      [45292, "mmm-yy", "Jan-24"],
      [1.23456789012345, "General", "1.2345678901 [stored: 1.23456789012345]"],
      [123456789012.5, "General", "1.23457E+11 [stored: 123456789012.5]"],
      [1e20, "General", "1E+20"],
      [123456789012.5, "#,##0,,", "123,457 [stored: 123456789012.5]"],
      [0, "#,##0;(#,##0);-", "- [stored: 0]"],
      [0, ";;;", "[stored: 0]"],
      [3.5449, "0.0", "3.5 [stored: 3.5449]"],
      [7, ";;;", "[stored: 7]"],
    ] as const
    const doc = yield* extractFile(
      "rounded.xlsx",
      workbook(
        [
          [
            "Model",
            figures
              .map(([value], i) => `<row r="${i + 1}"><c r="A${i + 1}" s="${i + 1}"><v>${value}</v></c></row>`)
              .join(""),
          ],
        ],
        "",
        "",
        figures.map(([, format]) => format),
      ),
    )
    expect(doc.lines.map(([, text]) => text)).toEqual(figures.map(([, , text]) => text))
  }),
)

office("distinguishes masked zeros from an empty formula in both number modes", () =>
  Effect.gen(function* () {
    const rows =
      '<row r="1"><c r="A1" s="1"><v>0</v></c><c r="B1" s="1"><f>10-10</f></c>' +
      '<c r="C1" s="2"><v>0</v></c><c r="D1" t="str"><f>IF(1=1,"","x")</f><v></v></c>' +
      '<c r="E1" s="1"><v>42</v></c></row>'
    const read = extractFile("zeros.xlsx", workbook([["Model", rows]], "", "", ["0;-0;;", "0;-0;-"]))
    const display = yield* read
    const full = yield* read.pipe(Effect.provideService(Documents.WorkbookNumbers, "full"))
    expect(shown(display, "Model!A1")).toBe("[stored: 0]")
    expect(shown(display, "Model!B1")).toBe("[calculated: 0] [formula =10-10; verify result]")
    expect(shown(display, "Model!C1")).toBe("- [stored: 0]")
    expect(shown(full, "Model!A1")).toBe("0")
    expect(shown(full, "Model!B1")).toBe("0 [formula =10-10; verify result]")
    expect(shown(full, "Model!C1")).toBe("0 [display: -]")
    for (const doc of [display, full]) {
      expect(shown(doc, "Model!D1")).toBe('[empty] [formula =IF(1=1,"","x"); verify result]')
      expect(shown(doc, "Model!E1")).toBe("42")
    }
  }),
)

office("warns about in-cell pictures without reinterpreting Excel errors", () =>
  Effect.gen(function* () {
    const error = '<c r="A1" t="e"><v>#VALUE!</v></c>'
    const plain = yield* extractWorkbook("errors.xlsx", [["Plan", `<row r="1">${error}</row>`]])
    expect(shown(plain, "Plan!A1")).toBe("#VALUE!")
    expect(plain.notice).toBeUndefined()

    const doc = yield* extractFile(
      "pictures.xlsx",
      workbook(
        [["Plan", `<row r="1">${error}<c r="B1" t="e" vm="1"><v>#VALUE!</v></c></row>`]],
        "",
        "",
        [],
        [
          [
            "xl/richData/rdrichvaluestructure.xml",
            '<rvStructures xmlns="http://schemas.microsoft.com/office/spreadsheetml/2017/richdata" count="1"><s t="_localImage"><k n="_rvRel:LocalImageIdentifier" t="i"/></s></rvStructures>',
          ],
        ],
      ),
    )
    expect(shown(doc, "Plan!A1")).toBe("#VALUE!")
    expect(shown(doc, "Plan!B1")).toBe("#VALUE!")
    expect(doc.notice).toContain(
      "In-cell pictures were not read. A #VALUE! error may represent a picture. Check the original workbook in Excel.",
    )
  }),
)

office("locates an omitted Excel drawing by its anchor even outside the used cells", () =>
  Effect.gen(function* () {
    const doc = yield* extractFile(
      "forecast.xlsx",
      workbook(
        [["Plan", '<row r="1"><c r="A1"><v>42</v></c></row>']],
        "",
        "",
        [],
        [
          ["xl/worksheets/_rels/sheet1.xml.rels", links([["drawing", "../drawings/drawing1.xml"]])],
          [
            "xl/drawings/drawing1.xml",
            '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><xdr:oneCellAnchor><xdr:from><xdr:col>3</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>5</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="1000000" cy="1000000"/><xdr:sp/><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>',
          ],
        ],
      ),
    )
    expect(doc.notice).toContain("Drawing objects not read (anchors in the original): Plan!D6")
  }),
)

office("reads the comments of a workbook with their cells", () =>
  Effect.gen(function* () {
    const main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    const threads = 'xmlns="http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"'
    const note = (cell: string, text: string) =>
      `<comment ref="${cell}" authorId="0"><text><r><rPr><b/></rPr><t>Analyst:</t></r><r><t xml:space="preserve">\n${text}</t></r></text></comment>`
    const doc = yield* extractFile(
      "comments.xlsx",
      workbook(
        [
          [
            "Model",
            '<row r="1"><c r="A1"><v>21</v></c><c r="C1"><v>5</v></c></row><row r="3" hidden="1"><c r="A3"><v>7</v></c></row>',
          ],
          ["Notes", ""],
          ["Plain", '<row r="1"><c r="A1"><v>1</v></c></row>'],
        ],
        "",
        "",
        [],
        [
          [
            "xl/worksheets/_rels/sheet1.xml.rels",
            links([
              ["comments", "../comments1.xml"],
              ["threadedComment", "/xl/threadedComments/threadedComment1.xml"],
            ]).replace(
              "http://schemas.openxmlformats.org/officeDocument/2006/relationships/threadedComment",
              "http://schemas.microsoft.com/office/2017/10/relationships/threadedComment",
            ),
          ],
          [
            "xl/comments1.xml",
            `<comments ${main}><authors><author>Analyst</author></authors><commentList>${note("A1", "Excludes $4m one-off litigation")}${note("B2", "Not received")}${note("C1", "[Threaded comment] Your version of Excel")}${note("A3", "Old case")}</commentList></comments>`,
          ],
          [
            "xl/threadedComments/threadedComment1.xml",
            `<ThreadedComments ${threads}><threadedComment ref="C1" id="{1}"><text>Is this audited?</text></threadedComment><threadedComment ref="C1" id="{2}" parentId="{1}"><text>Yes &amp; signed</text></threadedComment></ThreadedComments>`,
          ],
          ["xl/worksheets/_rels/sheet2.xml.rels", links([["comments", "../comments2.xml"]])],
          [
            "xl/comments2.xml",
            `<comments ${main}><commentList>${note("D4", "A sheet with nothing else")}</commentList></comments>`,
          ],
        ],
      ),
    )
    expect(doc.lines).toEqual([
      ["Model!A1", "21 [comment: Analyst: Excludes $4m one-off litigation]"],
      ["Model!C1", "5 [comment: Is this audited? / Yes & signed]"],
      ["Model!B2", "[comment: Analyst: Not received]"],
      ["[Hidden row] Model!A3", "7 [comment: Analyst: Old case]"],
      ["Notes!D4", "[comment: Analyst: A sheet with nothing else]"],
      ["Plain!A1", "1"],
    ])
    expect(doc.notice ?? "").not.toContain("Comments are omitted")
  }),
)

office("reads the tables and charts of a presentation, and names what it cannot read", () =>
  Effect.gen(function* () {
    const text = (value: string) => `<a:p><a:r><a:t>${value}</a:t></a:r></a:p>`
    const cell = (value: string, merge = "") =>
      `<a:tc${merge}><a:txBody><a:bodyPr/>${value && text(value)}</a:txBody></a:tc>`
    const row = (...cells: string[]) => `<a:tr h="1">${cells.join("")}</a:tr>`
    const table = `<a:tbl><a:tblPr/><a:tblGrid>${'<a:gridCol w="1"/>'.repeat(3)}</a:tblGrid>${row(cell("Segment"), cell("FY23"), cell("FY24"))}${row(cell("North", ' rowSpan="2"'), cell("10", ' gridSpan="2"'), cell("", ' hMerge="1"'))}${row(cell("", ' vMerge="1"'), cell(""), cell("12"))}</a:tbl>`
    const points = (values: ReadonlyArray<string | number | undefined>) =>
      values.map((value, i) => (value === undefined ? "" : `<c:pt idx="${i}"><c:v>${value}</c:v></c:pt>`)).join("")
    const numbers = (tag: string, values: ReadonlyArray<number | undefined>, format = "General") =>
      `<c:${tag}><c:numRef><c:f>S!A1</c:f><c:numCache><c:formatCode>${format}</c:formatCode>${points(values)}</c:numCache></c:numRef></c:${tag}>`
    const series = (name: string, content: string) =>
      `<c:ser><c:tx><c:strRef><c:f>S!A1</c:f><c:strCache>${points([name])}</c:strCache></c:strRef></c:tx>${content}</c:ser>`
    const chart = (plots: string, title = "") =>
      `<c:chartSpace SPACES><c:chart>${title && `<c:title><c:tx><c:rich>${text(title)}</c:rich></c:tx></c:title>`}<c:plotArea>${plots}</c:plotArea></c:chart></c:chartSpace>`
    const shown = (id: number) => frame(id + 1, "chart", `<c:chart r:id="rId${id}"/>`)
    const months = numbers("cat", [45292, 45323], "mmm-yy")
    const quarters = `<c:cat><c:multiLvlStrRef><c:multiLvlStrCache><c:lvl>${points(["H1", "H2", "H1"])}</c:lvl><c:lvl>${points(["2023", undefined, "2024"])}</c:lvl></c:multiLvlStrCache></c:multiLvlStrRef></c:cat>`
    const doc = yield* extractFile(
      "charts.pptx",
      presentation([
        { shapes: frame(2, "table", table) },
        {
          shapes: shown(1) + shown(2) + shown(3),
          shows: [
            [
              "chart",
              chart(
                `<c:barChart>${series("Revenue", months + numbers("val", [10.04, undefined], "0.0"))}</c:barChart><c:lineChart>${series("Margin", months + numbers("val", [0.2, 0.25], "0%"))}</c:lineChart>`,
                "Revenue and margin",
              ),
            ],
            ["chart", chart(`<c:barChart>${series("Sales", quarters + numbers("val", [1, 2, 3]))}</c:barChart>`)],
            [
              "chart",
              chart(
                `<c:scatterChart>${series("Peers", numbers("xVal", [1.5, 2.5]) + numbers("yVal", [8, 9]))}${series("Target", numbers("xVal", [3]) + numbers("yVal", [11]))}</c:scatterChart>`,
              ),
            ],
          ],
        },
        // A chart that keeps no figures, and one whose part is missing.
        { shapes: shown(1) + shown(2), shows: [["chart", chart(`<c:barChart>${series("Empty", "")}</c:barChart>`)]] },
        {
          shapes: frame(2, "diagram", '<dgm:relIds r:dm="rId1"/>'),
          shows: [
            [
              "diagramData",
              `<dgm:dataModel SPACES><dgm:ptLst><dgm:pt modelId="1"><dgm:t>${text("Seller")}</dgm:t></dgm:pt><dgm:pt modelId="2" type="pres"/><dgm:pt modelId="3"><dgm:t>${text("Holdco")}${text("100%")}</dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>`,
            ],
          ],
        },
        { hidden: true, shapes: frame(2, "table", table) },
        { shapes: frame(2, "table", table).replace("<p:cNvPr ", '<p:cNvPr hidden="1" ') },
      ]),
    )
    expect(doc.lines).toEqual([
      ["Slide 1 (table 1, row 1)", "Segment | FY23 | FY24"],
      ["Slide 1 (table 1, row 2)", "North | 10 | [merged with the cell to the left]"],
      ["Slide 1 (table 1, row 3)", "[merged with the cell above] |  | 12"],
      ["Slide 2 (chart 1)", "Revenue and margin"],
      ["Slide 2 (chart 1, row 1, header)", " | Revenue | Margin"],
      ["Slide 2 (chart 1, row 2)", "Jan-24 | 10.0 [stored: 10.04] | 20%"],
      ["Slide 2 (chart 1, row 3)", "Feb-24 |  | 25%"],
      ["Slide 2 (chart 2, row 1, header)", " | Sales"],
      ["Slide 2 (chart 2, row 2)", "2023 / H1 | 1"],
      ["Slide 2 (chart 2, row 3)", "2023 / H2 | 2"],
      ["Slide 2 (chart 2, row 4)", "2024 / H1 | 3"],
      ["Slide 2 (chart 3, row 1, header)", " | Peers"],
      ["Slide 2 (chart 3, row 2)", "1.5 | 8"],
      ["Slide 2 (chart 3, row 3)", "2.5 | 9"],
      ["Slide 2 (chart 3, row 4, header)", " | Target"],
      ["Slide 2 (chart 3, row 5)", "3 | 11"],
      ["Slide 4 (SmartArt 1)", "Seller"],
      ["Slide 4 (SmartArt 1)", "Holdco / 100%"],
    ])
    expect(doc.notice).toContain("Charts not read: Slide 3")
  }),
)

office("reads visible chart units and reports missing series caches by slide", () =>
  Effect.gen(function* () {
    const shapes = frame(2, "chart", '<c:chart r:id="rId1"/>')
    const title = (value: string) =>
      `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${value}</a:t></a:r></a:p></c:rich></c:tx></c:title>`
    const series = (index: number, name: string, cache: string) =>
      `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:v>${name}</c:v></c:tx><c:val><c:numRef><c:f>Sheet1!$${index ? "B" : "A"}$2</c:f>${cache}</c:numRef></c:val></c:ser>`
    const revenue = series(
      0,
      "Revenue",
      '<c:numCache><c:ptCount val="1"/><c:pt idx="0"><c:v>42000000</c:v></c:pt></c:numCache>',
    )
    const slide = (extra = "") => {
      const chart = [
        "<c:chartSpace SPACES><c:chart><c:plotArea>",
        '<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>',
        revenue,
        extra,
        '<c:axId val="1"/><c:axId val="2"/></c:barChart>',
        `<c:catAx><c:axId val="1"/><c:scaling/><c:delete val="1"/><c:axPos val="b"/>${title("Hidden label")}<c:crossAx val="2"/></c:catAx>`,
        `<c:valAx><c:axId val="2"/><c:scaling/><c:delete val="0"/><c:axPos val="l"/>${title("EUR millions")}<c:crossAx val="1"/>`,
        '<c:dispUnits><c:builtInUnit val="millions"/></c:dispUnits></c:valAx>',
        "</c:plotArea></c:chart></c:chartSpace>",
      ].join("")
      return { shapes, shows: [["chart", chart]] as const }
    }
    const missing = slide(series(1, "Expenses", ""))
    const doc = yield* extractFile("units.pptx", presentation([slide(), missing, { ...missing, hidden: true }]))
    expect(doc.lines).toContainEqual(["Slide 1 (chart 1, axis)", "EUR millions"])
    expect(doc.lines).toContainEqual(["Slide 2 (chart 1, axis)", "EUR millions"])
    expect(doc.lines).toContainEqual(["Slide 2 (chart 1, axis)", "Display units: millions"])
    expect(doc.lines.some(([label, value]) => label.startsWith("Slide 2") && value.includes("42000000"))).toBe(true)
    expect(JSON.stringify(doc.lines)).not.toContain("Hidden label")
    expect(JSON.stringify(doc.lines)).not.toContain("Slide 3")
    expect(doc.notice).toContain("Chart content incomplete: Slide 2")
  }),
)

office("names the slides with charts it cannot read, with neighbours together", () =>
  Effect.gen(function* () {
    // The part of each chart is missing.
    const chart = { shapes: frame(2, "chart", '<c:chart r:id="rId1"/>') }
    const cell = "<a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>Total</a:t></a:r></a:p></a:txBody></a:tc>"
    const text = { shapes: frame(2, "table", `<a:tbl><a:tblGrid/><a:tr h="1">${cell}</a:tr></a:tbl>`) }
    const doc = yield* extractFile("many.pptx", presentation([chart, chart, chart, text, chart, text, chart, chart]))
    expect(doc.notice).toEndWith("Charts not read: Slide 1–3, 5, 7–8")
  }),
)

office("shows a negative date or duration as its number, and reads around a stray far-away cell", () =>
  Effect.gen(function* () {
    const doc = yield* extractFixture(Environment.makeFiles(Environment.makeMemoryDriver()), "edges.xlsb")
    expect(doc.lines).toEqual([
      ["Dates!A1", "2024-01-01"],
      ["Dates!B1", "-1"],
      ["Dates!C1", "36:00:00"],
      ["Dates!D1", "-0.0625"],
      ["Data!A1", "Revenue"],
      ["Data!B1", "5000"],
      ["Data!GS1048576", "1"],
    ])
  }),
)

office("names every sheet of a binary workbook it could not read, however many", () =>
  Effect.gen(function* () {
    const doc = yield* extractFixture(Environment.makeFiles(Environment.makeMemoryDriver()), "lost-sheets.xlsb")
    expect(doc.lines).toEqual([
      ["Cover!A1", "Project X"],
      ["Cover!B1", "1"],
    ])
    expect(doc.notice).toStartWith(
      "Partial review of lost-sheets.xlsb: Sheets that could not be read, or only in part: Assumptions, P&L, Balance Sheet, Cash Flow, Debt, DCF, LBO, Comps, Returns, Sensitivities",
    )
  }),
)

office("names every place in a Word document it could not read, with neighbours together", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/contract.docx")
    const missing =
      '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>REF a</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
    const lost = new Set([1, 3, 4, 5, 6, 8, 10, 12, 13])
    const body = Array.from({ length: 14 }, (_, index) =>
      lost.has(index + 1) ? missing : `<w:p><w:r><w:t>Clause</w:t></w:r></w:p>`,
    )
    yield* files.write(file, word(body.join(""), []))
    const doc = yield* Documents.extract(proc, files, file, "contract.docx")
    expect(doc.notice).toBe(
      "Partial review of contract.docx: Cross-references or other fields without saved text: Paragraph 1, 3–6, 8, 10, 12–13",
    )
  }),
)

const savedDates = "TODAY() and NOW() are as of the last save"
const calculated = "Formulas show the app's own calculation, not Excel's saved results"
const cell = (at: string, text: string, value: number | string) =>
  `<c r="${at}"${typeof value === "string" ? ' t="str"' : ""}><f>${text}</f><v>${value}</v></c>`

office("shows what Excel saved for formulas that the engine reads differently", () =>
  Effect.gen(function* () {
    const sheets = [
      [
        "Model",
        '<row r="1"><c r="A1"><v>10</v></c><c r="B1"><v>20</v></c><c r="C1" t="inlineStr"><is><t>D</t></is></c></row>' +
          `<row r="2">${cell("A2", "INDEX(A1:B1,,2)", 20)}${cell("B2", "IFERROR(INDEX(A1:B1,,2),0)", 20)}</row>` +
          `<row r="3">${cell("A3", "TEXT(C1,)", "D")}${cell("B3", 'IF(A3="",0,A1*2)', 20)}${cell("C3", 'IF(A1&gt;5,"","x")', "")}</row>`,
      ],
    ] as const
    const doc = yield* extractWorkbook("model.xlsx", sheets)
    const formulas: (typeof doc.lines)[number][] = [
      ["Model!A2", "20 [formula =INDEX(A1:B1,,2); verify result]"],
      ["Model!B2", "20 [formula =IFERROR(INDEX(A1:B1,,2),0); verify result]"],
      ["Model!A3", "D [formula =TEXT(C1,); verify result]"],
      ["Model!B3", '20 [formula =IF(A3="",0,A1*2); verify result]'],
      ["Model!C3", '[empty] [formula =IF(A1>5,"","x"); verify result]'],
    ]
    expect(doc.lines.slice(3)).toEqual(formulas)
    expect(doc.notice).not.toContain(calculated)
    expect(doc.notice).not.toContain(savedDates)
    const full = yield* extractWorkbook("model.xlsx", sheets).pipe(
      Effect.provideService(Documents.WorkbookNumbers, "full"),
    )
    expect(full.lines.slice(3)).toEqual(formulas)
  }),
)

office("calculates a workbook that asks for it when it opens, and says so", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const read = (name: string, rows: string) =>
      Effect.gen(function* () {
        const file = AbsolutePath.make(`/${name}`)
        yield* files.write(file, workbook([["Model", rows]], "", '<calcPr calcId="124519" fullCalcOnLoad="1"/>'))
        return yield* Documents.extract(proc, files, file, name)
      })
    // XlsxWriter saves 0 for every formula.
    const written = yield* read("written.xlsx", `<row r="1"><c r="A1"><v>10</v></c>${cell("B1", "A1*2", 0)}</row>`)
    expect(shown(written, "Model!B1")).toBe("20 [formula =A1*2; verify result]")
    expect(written.notice).toStartWith(`Partial review of written.xlsx: ${calculated}`)
    expect(written.notice).not.toContain("Cached formula results")

    const plain = yield* read("plain.xlsx", '<row r="1"><c r="A1"><v>10</v></c></row>')
    expect(plain.notice).toBeUndefined()

    const loop = yield* read(
      "loop.xlsx",
      `<row r="1"><c r="A1"><v>10</v></c>${cell("B1", "A1+C1*0.5", 0)}${cell("C1", "B1*0.5", 0)}</row>`,
    )
    expect(shown(loop, "Model!B1")).toBe("0 [formula =A1+C1*0.5; verify result]")
    expect(loop.notice).toContain("The app could not calculate this workbook, so formulas show what the file holds")
    expect(loop.notice).not.toContain(calculated)
  }),
)

office("distinguishes stored inputs from calculated results alongside a rounded display", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/rounded.xlsx")
    yield* files.write(
      file,
      workbook(
        [["Model", '<row r="1"><c r="A1" s="1"><v>3.5449</v></c><c r="B1" s="1"><f>A1*2</f></c></row>']],
        "",
        "",
        ["0.0"],
      ),
    )
    const read = yield* Documents.read(proc, files, file, "rounded.xlsx", {})
    const search = yield* Documents.text(proc, files, file, "rounded.xlsx")
    if (read.output.type !== "text") throw new Error("Expected workbook text")
    for (const text of [read.output.content, search.values.toString()]) {
      expect(text).toContain("3.5 [stored: 3.5449]")
      expect(text).toContain("7.1 [calculated: 7.0898] [formula =A1*2; verify result]")
    }
    for (const notice of [read.notice, search.notice]) {
      expect(notice).toContain(calculated)
      expect(notice).not.toContain("Cached formula results")
    }
  }),
)

office("calculates a workbook in which a formula has no saved result, and says so", () =>
  Effect.gen(function* () {
    const doc = yield* extractWorkbook("model.xlsx", [
      ["Model", `<row r="1"><c r="A1"><v>10</v></c>${cell("B1", "A1*2", 20)}<c r="C1"><f>B1+1</f></c></row>`],
    ])
    expect(shown(doc, "Model!B1")).toBe("20 [formula =A1*2; verify result]")
    expect(shown(doc, "Model!C1")).toBe("21 [formula =B1+1; verify result]")
    expect(doc.notice).toContain(calculated)
  }),
)

office("excludes hidden debt from uncached subtotals and their dependent leverage", () =>
  Effect.gen(function* () {
    const rows =
      '<row r="1"><c r="A1"><v>155</v></c><c r="B1"><f>SUBTOTAL(109,A1:A2)</f></c></row>' +
      '<row r="2" hidden="1"><c r="A2"><v>70</v></c></row>' +
      '<row r="3"><c r="B3"><f>AGGREGATE(9,5,A1:A2)</f></c><c r="C3"><f>B1/40</f></c></row>'
    const doc = yield* extractWorkbook("debt.xlsx", [["Debt", rows]])
    expect(shown(doc, "Debt!B1")).toStartWith("155 ")
    expect(shown(doc, "Debt!B3")).toStartWith("155 ")
    expect(shown(doc, "Debt!C3")).toStartWith("3.875 ")
  }),
)

office("matches an escaped asterisk literally in vertical and horizontal lookups", () =>
  Effect.gen(function* () {
    const rows =
      '<row r="1"><c r="A1" t="inlineStr"><is><t>abc</t></is></c><c r="B1" t="inlineStr"><is><t>a*</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>a*</t></is></c><c r="B2"><v>22</v></c></row>' +
      '<row r="3"><c r="A3"><f>VLOOKUP("a~*",A1:B2,2,FALSE)</f></c><c r="B3"><f>HLOOKUP("a~*",A1:B2,2,FALSE)</f></c></row>'
    const doc = yield* extractWorkbook("lookup.xlsx", [["Keys", rows]])
    expect(shown(doc, "Keys!A3")).toStartWith("22 ")
    expect(shown(doc, "Keys!B3")).toStartWith("22 ")
  }),
)

office("shows the result Excel saved for circular cells", () =>
  Effect.gen(function* () {
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const full = Effect.provideService(Documents.WorkbookNumbers, "full")
    const display = yield* extractFixture(files, "circular.xlsx")
    expect(shown(display, "Debt!B1")).toMatch(
      /^102\.564\d* \[stored: 102\.56410256410257\] \[formula =A1\*0\.1\+C1\*0\.05; verify result\]$/,
    )
    expect(shown(display, "Debt!C1")).toMatch(/^51\.282\d* \[stored: 51\.282051282051285\] \[formula =B1\*0\.5;/)
    expect(shown(display, "Debt!D1")).toBe("2000 [formula =A1*2; verify result]")

    const exact = yield* full(extractFixture(files, "circular.xlsx"))
    expect(shown(exact, "Debt!B1")).toStartWith("102.56410256410257 ")
    expect(shown(exact, "Debt!C1")).toStartWith("51.282051282051285 ")
    expect(exact.lines).not.toEqual(display.lines)
    expect((yield* full(extractFixture(files, "circular.xlsm"))).lines).toEqual(exact.lines)

    const unsaved = yield* extractFixture(files, "circular-unsaved.xlsx")
    expect(shown(unsaved, "Debt!B1")).toBe("[result unresolved] [formula =A1*0.1+C1*0.05; verify result]")
  }),
)

office("takes every figure of a workbook with a circular reference from Excel's saved calculation", () =>
  Effect.gen(function* () {
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    // A debt model with interest on average debt. Recalculated, the loop settles at 0, so leverage was 0.0x, interest
    // cover #DIV/0! and equity value 1,600.0.
    const saved = " [formula ="
    const display = yield* extractFixture(files, "circular-model.xlsx")
    expect(shown(display, "Model!B6")).toBe(`895.2 [stored: 895.238095238095]${saved}B2-B5; verify result]`)
    expect(shown(display, "Model!B7")).toBe(`4.5x [stored: 4.47619047619048]${saved}B6/B1; verify result]`)
    expect(shown(display, "Model!B8")).toBe(`2.1x${saved}B1/B4; verify result]`)
    expect(shown(display, "Summary!B1")).toBe(`895.2 [stored: 895.238095238095]${saved}Model!B6; verify result]`)
    expect(shown(display, "Summary!B2")).toBe(
      `704.8 [stored: 704.761904761905]${saved}8*Model!B1-Model!B6; verify result]`,
    )
    expect(shown(display, "Summary!B3")).toBe('PASS [formula =IF(Model!B7<5,"PASS","BREACH"); verify result]')
    expect(shown(display, "Summary!B4")).toBe(`7.0 [stored: 7.04761904761905]${saved}B2/100; verify result]`)
    expect(display.notice).not.toContain("calculation")

    const full = yield* extractFixture(files, "circular-model.xlsx").pipe(
      Effect.provideService(Documents.WorkbookNumbers, "full"),
    )
    expect(shown(full, "Model!B7")).toStartWith("4.47619047619048 [display: 4.5x] [formula =")
    expect(shown(full, "Model!B8")).toStartWith("2.1 [display: 2.1x] [formula =")
    expect(shown(full, "Summary!B2")).toStartWith("704.761904761905 [display: 704.8] [formula =")
  }),
)

office("keeps text results and dates of a workbook with a circular reference as Excel saved them", () =>
  Effect.gen(function* () {
    const doc = yield* extractWorkbook("covenant.xlsx", [
      [
        "Debt",
        '<row r="1"><c r="A1"><f>100+B1*0.5</f><v>200</v></c><c r="B1"><f>A1*1</f><v>200</v></c><c r="C1"><v>5</v></c></row>',
      ],
      [
        "Tests",
        '<row r="1"><c r="A1" t="str"><f>IF(Debt!A1&lt;150,"PASS","BREACH")</f><v>BREACH</v></c><c r="B1"><f>TODAY()</f><v>45292</v></c><c r="C1"><f>Debt!C1*2</f><v>10</v></c></row>',
      ],
    ])
    expect(shown(doc, "Tests!A1")).toBe('BREACH [formula =IF(Debt!A1<150,"PASS","BREACH"); verify result]')
    expect(shown(doc, "Tests!B1")).toBe("45292 [formula =TODAY(); verify result]")
    expect(shown(doc, "Tests!C1")).toBe("10 [formula =Debt!C1*2; verify result]")
    expect(doc.notice).toContain(savedDates)
  }),
)

office("leaves formulas of a workbook with a circular reference unresolved when Excel saved no result", () =>
  Effect.gen(function* () {
    const doc = yield* extractWorkbook("unsaved.xlsx", [
      [
        "Debt",
        '<row r="1"><c r="A1"><v>1000</v></c><c r="B1"><f>A1*0.1+C1*0.05</f></c><c r="C1"><f>B1*0.5</f></c><c r="D1"><f>A1-B1</f></c></row>',
      ],
      [
        "Summary",
        '<row r="1"><c r="A1"><f>Debt!D1/100</f></c><c r="B1" t="str"><f>IF(Debt!B1&gt;1,"BREACH","PASS")</f></c><c r="C1"><v>7</v></c></row>',
      ],
    ])
    expect(doc.lines).toEqual([
      ["Debt!A1", "1000"],
      ["Debt!B1", "[result unresolved] [formula =A1*0.1+C1*0.05; verify result]"],
      ["Debt!C1", "[result unresolved] [formula =B1*0.5; verify result]"],
      ["Debt!D1", "[result unresolved] [formula =A1-B1; verify result]"],
      ["Summary!A1", "[result unresolved] [formula =Debt!D1/100; verify result]"],
      ["Summary!B1", '[result unresolved] [formula =IF(Debt!B1>1,"BREACH","PASS"); verify result]'],
      ["Summary!C1", "7"],
    ])
    expect(doc.notice).toContain(
      "Some formulas have no saved result and show [result unresolved]; calculate and save the workbook in Excel to fill them",
    )
  }),
)

office("reads every saved result of a large workbook with a circular reference, in row order", () =>
  Effect.gen(function* () {
    // 1,500 rows of 50 cells take more than one BetterOffice export.
    const rows = Array.from({ length: 1500 }, (_, i) => i + 1)
    const doc = yield* extractWorkbook("loops.xlsx", [
      ["Loop", '<row r="1"><c r="A1"><f>10+B1*0.5</f><v>20</v></c><c r="B1"><f>A1*1</f><v>20</v></c></row>'],
      [
        "Model",
        rows
          .map(
            (row) =>
              `<row r="${row}">${Array.from({ length: 49 }, (_, i) => `<c r="${column(i)}${row}"><v>${row * 100 + i}</v></c>`).join("")}<c r="AX${row}"><f>Loop!A1*A${row}</f><v>${row * 2000}</v></c></row>`,
          )
          .join(""),
      ],
    ])
    expect(doc.lines.slice(2)).toEqual(
      rows.flatMap((row) => [
        ...Array.from({ length: 49 }, (_, i) => [`Model!${column(i)}${row}`, String(row * 100 + i)] as const),
        [`Model!AX${row}`, `${row * 2000} [formula =Loop!A1*A${row}; verify result]`],
      ]),
    )
  }),
)

office("reads every cell of a workbook larger than one engine export, in row order", () =>
  Effect.gen(function* () {
    // 3,000 rows of 50 cells. One BetterOffice export of a workbook like this stopped at row 630.
    const rows = Array.from({ length: 3000 }, (_, i) => i + 1)
    const values = Array.from({ length: 48 }, (_, i) => i + 1)
    const doc = yield* extractWorkbook("model.xlsx", [
      [
        "Model",
        rows
          .map(
            (row) =>
              `<row r="${row}"><c r="A${row}" t="inlineStr"><is><t>Line ${row}</t></is></c>${values.map((col) => `<c r="${column(col)}${row}"><v>${row * 100 + col}</v></c>`).join("")}<c r="AX${row}"><f>B${row}*2</f></c></row>`,
          )
          .join(""),
      ],
    ])
    expect(doc.lines).toEqual(
      rows.flatMap((row) => [
        [`Model!A${row}`, `Line ${row}`],
        ...values.map((col) => [`Model!${column(col)}${row}`, String(row * 100 + col)] as const),
        [`Model!AX${row}`, `${(row * 100 + 1) * 2} [formula =B${row}*2; verify result]`],
      ]),
    )
    expect(doc.notice).not.toContain("Export stopped")
  }),
)

office("reads every sheet of a many-tab model in order", () =>
  Effect.gen(function* () {
    const tabs = Array.from({ length: 50 }, (_, i) => `Tab ${i + 1}`)
    const doc = yield* extractWorkbook(
      "tabs.xlsx",
      tabs.map(
        (tab, i) =>
          [
            tab,
            `<row r="1"><c r="A1" t="inlineStr"><is><t>${tab}</t></is></c><c r="B1"><v>${i + 1}</v></c></row>`,
          ] as const,
      ),
    )
    expect(doc.lines).toEqual(
      tabs.flatMap((tab, i) => [
        [`${tab}!A1`, tab],
        [`${tab}!B1`, String(i + 1)],
      ]),
    )
  }),
)

office("names a sheet that passes an export limit and reads the sheets after it", () =>
  Effect.gen(function* () {
    // One export lists at most 100,000 runs of hidden rows and other records besides cells.
    const doc = yield* extractWorkbook("hidden.xlsx", [
      ["First", '<row r="1"><c r="A1"><v>1</v></c></row>'],
      [
        "Ledger",
        '<row r="1" hidden="1"><c r="A1"><v>2</v></c></row>' +
          Array.from({ length: 100_000 }, (_, i) => `<row r="${2 * i + 3}" hidden="1"/>`).join("") +
          '<row r="200003"><c r="A200003"><v>2</v></c></row>',
      ],
      ["Last", '<row r="1"><c r="A1"><v>3</v></c></row>'],
    ])
    expect(doc.lines).toEqual([
      ["First!A1", "1"],
      ["Last!A1", "3"],
    ])
    expect(doc.notice).toStartWith(
      "Partial review of hidden.xlsx: Sheets that could not be read, or only in part: Ledger",
    )
  }),
)

office("reads a workbook with more defined names than one export lists", () =>
  Effect.gen(function* () {
    const names = Array.from({ length: 100_001 }, (_, i) => `<definedName name="old_${i}">#REF!</definedName>`)
    const doc = yield* extractWorkbook(
      "names.xlsx",
      [["Model", '<row r="1"><c r="A1"><v>1</v></c></row>']],
      names.join(""),
    )
    expect(doc.lines).toEqual([["Model!A1", "1"]])
  }),
)

office("extracts all cells beyond the old 16 MiB output limit", () =>
  Effect.gen(function* () {
    // 600 cells of 32,000 characters: more text than Core reads from the engine.
    const text = "x".repeat(32_000)
    const bytes = workbook([
      [
        "Notes",
        Array.from(
          { length: 600 },
          (_, i) =>
            `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${text}${i === 599 ? " LATE_MARKER" : ""}</t></is></c></row>`,
        ).join(""),
      ],
    ])
    const data = (yield* tmpdirScoped()).path
    const proc = yield* AppProcess.Service
    const open = () =>
      launch(data, ({ files, state, store }) =>
        Effect.gen(function* () {
          const file = AbsolutePath.make("/notes.xlsx")
          yield* files.write(file, bytes)
          const doc = yield* Documents.extract(proc, files, file, "notes.xlsx", { store, deal: "atlas" })
          expect(doc.lines.length).toBe(600)
          expect(doc.lines.at(-1)).toEqual(["Notes!A600", text + " LATE_MARKER"])
          expect(doc.notice ?? "").not.toContain("16 MiB text limit")
          return state.reads
        }),
      )
    expect(yield* open()).toBe(1)
    expect(yield* open()).toBe(0)
  }),
)

// Recalculates an invented workbook as the modeling tool's nested read does, and checks that the file stays as it was.
const recalculate = (
  sheets: Parameters<typeof workbook>[0],
  scenarios: ReadonlyArray<ReadonlyArray<readonly [string, string | number | boolean]>>,
  outputs: ReadonlyArray<string>,
  names?: string,
) =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/Model.xlsx")
    const bytes = workbook(
      sheets,
      names,
      sheets === debtModel ? '<calcPr iterate="1" iterateCount="1000" iterateDelta="1e-10"/>' : "",
    )
    yield* files.write(file, bytes)
    const { output } = yield* Documents.read(proc, files, file, "Model.xlsx", {}).pipe(
      Effect.provideService(Documents.Recalculation, { scenarios, outputs, changes: [] }),
    )
    const after = yield* files.read(file, { offset: 0, length: bytes.length + 1 })
    expect(Buffer.compare(after.bytes, bytes)).toBe(0)
    return JSON.parse(output.type === "text" ? output.content : "")
  })
const number = (cell: string, value: number) => `<c r="${cell}"><v>${value}</v></c>`
const formula = (cell: string, text: string, value: number | string) =>
  `<c r="${cell}"${typeof value === "string" ? ' t="str"' : ""}><f>${text}</f><v>${value}</v></c>`
const row = (index: number, ...cells: string[]) => `<row r="${index}">${cells.join("")}</row>`

// Interest is charged on the closing debt, which depends on the interest: debt = 600 + 10% of debt at the saved inputs.
const inputs = [
  "Inputs",
  row(1, number("B1", 1000)) + row(2, number("B2", 0.4)) + row(3, number("B3", 0.1)) + row(4, number("B4", 2)),
] as const
const debtModel = [
  inputs,
  ["Price cases", row(1, number("B1", 10), number("C1", 20), number("D1", 30))],
  [
    "Model",
    row(1, formula("B1", "Inputs!B1*Inputs!B2", 400), formula("C1", "INDEX('Price cases'!B1:D1,,Inputs!B4)", 20)) +
      row(2, formula("B2", "Inputs!B3*B4", 600 / 9), formula("C2", "TEXT(Inputs!A9,)&amp;C1", "20")) +
      row(3, formula("B3", "B1-B2", 400 - 600 / 9)) +
      row(4, formula("B4", "1000-B3", 6000 / 9)),
  ],
] as const

calc(
  "Calc reuses only the authorized unchanged live workbook and checks edits and continuations",
  () =>
    Effect.gen(function* () {
      const proc = yield* AppProcess.Service
      const manager = yield* Calc.make
      const bytes = workbook([["Inputs", row(1, number("B1", 10))]])
      let reads = 0
      let source = bytes
      const load = Effect.sync(() => {
        reads++
        return source
      })
      const live = { manager, id: "chat", source: "model", project: "deal", revision: "1", reset: false, replay: [] }
      const request = { scenarios: [], outputs: ["Inputs!B1"], changes: [], reuse: true, live }
      const run = (input: Calc.Request, stamp?: string) =>
        Calc.run(proc, ".xlsx", load, input, Effect.succeed(stamp)).pipe(Effect.map(JSON.parse))
      const first = yield* run(request, "one")
      expect(reads).toBe(1)
      yield* run({ ...request, expected: first.digest }, "one")
      expect(reads).toBe(1)
      yield* run({ ...request, reuse: false, expected: first.digest, changes: [["Inputs!B1", 11]] }, "one")
      expect(reads).toBe(2)
      yield* run({ ...request, expected: first.digest }, "two")
      expect(reads).toBe(3)
      yield* manager.close("chat")
      yield* run(
        { scenarios: [], outputs: [], changes: [], expected: first.digest, verifyOnly: true, pageStamp: "two" },
        "two",
      )
      expect(reads).toBe(3)
      yield* run(
        { scenarios: [], outputs: [], changes: [], expected: first.digest, verifyOnly: true, pageStamp: "two" },
        "three",
      )
      expect(reads).toBe(4)
      yield* run({ ...request, expected: first.digest }, "two")
      expect(reads).toBe(5)
      yield* run({ ...request, expected: first.digest }, undefined)
      expect(reads).toBe(6)
      // A queued read must inspect the stamp after it acquires the worker lock.
      yield* run({ ...request, expected: first.digest }, "two")
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const blocked = Calc.run(
        proc,
        ".xlsx",
        load,
        request,
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          return "two"
        }),
      )
      const firstRead = yield* blocked.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(entered)
      let queuedStamp = "two"
      const queued = yield* Calc.run(
        proc,
        ".xlsx",
        load,
        { ...request, expected: first.digest },
        Effect.sync(() => queuedStamp),
      ).pipe(Effect.forkChild({ startImmediately: true }))
      queuedStamp = "changed"
      source = workbook([["Inputs", row(1, number("B1", 12))]])
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(firstRead)
      expect((yield* Fiber.join(queued).pipe(Effect.flip)).message).toContain("source workbook has changed")
      expect(reads).toBe(8)
      // A different chat stalled on source bytes must not hold the manager lock.
      const loading = yield* Deferred.make<void>()
      const never = yield* Deferred.make<Uint8Array>()
      const slow = Calc.run(
        proc,
        ".xlsx",
        Effect.gen(function* () {
          yield* Deferred.succeed(loading, undefined)
          return yield* Deferred.await(never)
        }),
        { ...request, live: { ...live, id: "other" } },
        Effect.succeed("other"),
      )
      const pending = yield* slow.pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(loading)
      yield* manager.close("chat")
      yield* Fiber.interrupt(pending)
    }),
  120_000, // Two Calc launches authenticate the bundled runtime.
)

calc("Calc: recalculates a circular model for each scenario from the unchanged inputs", () =>
  Effect.gen(function* () {
    const result = yield* recalculate(
      debtModel,
      [[["Inputs!B1", 1100]], [["Inputs!$B$4", 3]], []],
      ["Model!B3:B4", "Model!C1", "'Price cases'!B1"],
    )
    expect(result).toMatchObject({ formulas: 6, matching: 6, different: { count: 0 }, notCalculated: { count: 0 } })
    expect(result.iteration).toMatchObject({ enabled: true, count: 1000, epsilon: 1e-10 })
    expect(result.outputs).toMatchObject([
      { cell: "Model!B3", saved: 400 - 600 / 9 },
      { cell: "Model!B4", saved: 6000 / 9 },
      { cell: "Model!C1", saved: 20 },
      { cell: "Price cases!B1", saved: 10 },
    ])
    expect(result.scenarios.map((scenario: { changes: unknown }) => scenario.changes)).toEqual([
      [{ cell: "Inputs!B1", from: 1000, to: 1100 }],
      [{ cell: "Inputs!B4", from: 2, to: 3 }],
      [],
    ])
    const [revenue, price, none] = result.scenarios.map((scenario: { results: unknown }) => scenario.results)
    expect(revenue["Model!B4"]).toBeCloseTo(5600 / 9, 6)
    expect(revenue["Model!B3"]).toBeCloseTo(440 - 560 / 9, 6)
    expect(revenue["Model!C1"]).toBe(20)
    expect(price["Model!C1"]).toBe(30)
    expect(price["Model!B4"]).toBeCloseTo(6000 / 9, 6)
    expect(none["Model!B4"]).toBeCloseTo(6000 / 9, 6)
  }),
)

calc("Calc: reports saved differences without hiding scenario values", () =>
  Effect.gen(function* () {
    const result = yield* recalculate(
      [
        inputs,
        [
          "Model",
          // B2 was saved as something its formula does not give. C1 has no saved result.
          row(1, formula("B1", "Inputs!B1*2", 2000), '<c r="C1"><f>B1</f></c>') +
            row(2, formula("B2", "Inputs!B1*3", 9000)) +
            row(3, formula("B3", "IF(B2&gt;0,B1,0)", 2000)),
        ],
      ],
      [[["Inputs!B1", 10]]],
      ["Model!B1", "Model!B2", "Model!B3", "Model!C1"],
    )
    expect(result).toMatchObject({
      formulas: 4,
      matching: 2,
      different: { count: 1, cells: [{ cell: "Model!B2", saved: 9000, calculated: 3000 }] },
      notCalculated: { count: 1, cells: ["Model!C1"] },
    })
    expect(result.outputs[1]).toMatchObject({
      cell: "Model!B2",
      saved: 9000,
      calculated: 3000,
      note: expect.stringMatching(/does not match|differ/i),
    })
    expect(result.warnings.join(" ")).toMatch(/unverified/i)
    expect(result.scenarios[0].results).toEqual({ "Model!B1": 20, "Model!B2": 30, "Model!B3": 20, "Model!C1": 20 })
  }),
)

calc("Calc: reading original formula results preserves an earlier what-if and the source workbook", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const manager = yield* Calc.make
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/Model.xlsx")
    // B1 holds a stale result for 100 units. C1 has no saved total.
    const bytes = workbook([
      ["Model", row(1, number("A1", 120), formula("B1", 'INDIRECT("A1")*2', 200), '<c r="C1"><f>B1*3</f></c>')],
    ])
    yield* files.write(file, bytes)
    const live = { manager, id: "chat", project: "deal", revision: "1", source: file, reset: false, replay: [] }
    const read = Effect.fnUntraced(function* (changes: Calc.Change[]) {
      const { output } = yield* Documents.read(proc, files, file, "Model.xlsx", {}).pipe(
        Effect.provideService(Documents.Recalculation, { live, outputs: ["Model!B1:C1"], changes, scenarios: [] }),
      )
      return JSON.parse(output.type === "text" ? output.content : "")
    })
    yield* read([["Model!A1", 150]])
    if (process.env.OPENDILIGENCE_OFFICE_ENGINE) {
      const doc = yield* Documents.extract(proc, files, file, "Model.xlsx")
      expect(doc.notice).toContain(calculated)
    }
    const check = yield* read([])
    expect(check.outputs).toMatchObject([
      { cell: "Model!B1", saved: 200, calculated: 240, value: 300 },
      { cell: "Model!C1", saved: null, calculated: 720, value: 900 },
    ])
    expect(check.changes).toEqual([{ cell: "Model!A1", from: 120, to: 150 }])
    expect((yield* files.read(file, { offset: 0, length: bytes.length + 1 })).bytes).toEqual(bytes)
  }),
)

calc("Calc: returns an independent result alongside an unsupported formula and its dependent", () =>
  Effect.gen(function* () {
    const result = yield* recalculate(
      [
        inputs,
        [
          "Model",
          row(
            1,
            formula("B1", "MacroIRR(Inputs!B1)", 0.2),
            formula("C1", "B1*2", 0.4),
            formula("D1", "Inputs!B1", 1000),
          ),
        ],
      ],
      [[["Inputs!B1", 10]]],
      ["Model!B1:D1"],
    )
    const scenario = result.scenarios[0]
    expect(scenario.results).toEqual({ "Model!B1": null, "Model!C1": null, "Model!D1": 10 })
    expect(scenario.errors).toEqual({ "Model!B1": expect.any(String), "Model!C1": expect.any(String) })
    expect(result.outputs[2]).not.toHaveProperty("problem")
  }),
)

calc("Calc: keeps independent results alongside Excel what-if tables", () =>
  Effect.gen(function* () {
    const result = yield* recalculate(
      [
        inputs,
        [
          "Model",
          row(
            1,
            formula("B1", "MacroIRR(Inputs!B1)", 0.2),
            formula("C1", "B1*2", 0.4),
            formula("D1", "Inputs!B1", 1000),
          ) +
            // A what-if data table: Excel saves its results without formulas.
            row(3, '<c r="B3"><f t="dataTable" ref="B3:C3" dt2D="0" dtr="1" r1="B1"/><v>5</v></c>', number("C3", 6)),
        ],
      ],
      [[["Inputs!B1", 10]]],
      ["Model!B1", "Model!C1", "Model!D1", "Model!C3"],
    )
    expect(result.outputs).toMatchObject([
      { cell: "Model!B1", saved: 0.2, problem: expect.stringContaining("#NAME?") },
      { cell: "Model!C1", saved: 0.4, problem: expect.stringContaining("#NAME?") },
      { cell: "Model!D1", saved: 1000, value: 1000 },
      { cell: "Model!C3", saved: 6, problem: expect.stringContaining("data table") },
    ])
    expect(result.outputs[2]).not.toHaveProperty("problem")
    expect(result.outputs[2]).not.toHaveProperty("unverified")
    expect(result.notCalculated.count).toBe(4)
    const scenario = result.scenarios[0]
    expect(scenario.results).toEqual({ "Model!B1": null, "Model!C1": null, "Model!D1": 10, "Model!C3": null })
    expect(scenario.errors).toEqual({
      "Model!B1": expect.stringContaining("#NAME?"),
      "Model!C1": expect.stringContaining("#NAME?"),
      "Model!C3": expect.stringContaining("data table"),
    })
  }),
)

// Formulas that the engine reads differently from Excel. The app writes them out before it calculates.
const label = (cell: string, text: string) => `<c r="${cell}" t="inlineStr"><is><t>${text}</t></is></c>`
const names = ["apple", "banana", "cherry", "date", "elder"]
const columns = ["A", "B", "C", "D", "E"]
const tables = [
  row(
    1,
    ...columns.map((at, i) => number(`${at}1`, (i + 1) * 10)),
    number("I1", 10),
    number("J1", 1.5),
    label("K1", "apple"),
    number("L1", 50),
  ),
  row(
    2,
    ...columns.map((at, i) => number(`${at}2`, i + 1.5)),
    number("I2", 20),
    number("J2", 2.5),
    label("K2", "banana"),
    number("L2", 40),
  ),
  row(
    3,
    ...columns.map((at, i) => number(`${at}3`, 50 - i * 10)),
    number("I3", 30),
    number("J3", 3.5),
    label("K3", "cherry"),
    number("L3", 30),
  ),
  row(
    4,
    ...columns.map((at, i) => label(`${at}4`, names[i]!)),
    number("I4", 40),
    number("J4", 4.5),
    label("K4", "date"),
    number("L4", 20),
  ),
  row(
    5,
    ...columns.map((at, i) => number(`${at}5`, [20, 20, 30, 30, 20][i]!)),
    number("I5", 50),
    number("J5", 5.5),
    label("K5", "elder"),
    number("L5", 10),
  ),
  row(
    20,
    number("B20", 20),
    label("C20", "banana"),
    number("D20", 3),
    number("E20", 1),
    label("F20", "$1,520.50"),
    label("G20", "one, two"),
    formula("H20", "B20*1", 20),
  ),
  row(21, formula("H21", "B20*1", 20)),
].join("")
const definitions =
  '<definedName name="PICK">INDEX(Data!$A$1:$E$1,0,Data!$D$20)</definedName><definedName name="FIND_B">MATCH("b*",Data!$K$1:$K$5,0)</definedName><definedName name="Odd?">INDEX(Data!$A$1:$E$1,0,2)</definedName>'
const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
// Each formula, what Excel saved at B20 = 20 and C20 = "banana", and its results after a change to 25, 5, "c*" and "?a*".
const misread: ReadonlyArray<readonly [string, ...(number | string | boolean)[]]> = [
  ["XLOOKUP(B20,A1:E1,A2:E2,)", 2.5, "#N/A", "#N/A", 2.5, 2.5],
  ["XLOOKUP(B20,A1:E1,A2:E2,,-1)", 2.5, 2.5, "#N/A", 2.5, 2.5],
  ["XLOOKUP(B20,A1:E1,A2:E2,,1)", 2.5, 3.5, 1.5, 2.5, 2.5],
  ["B20*_xlfn.XLOOKUP(B20,I1:I9,J1:J9,,-1)", 50, 62.5, "#N/A", 50, 50],
  ['XLOOKUP(B20,A1:E1,A2:E2,"none",-1,-1)', 2.5, 2.5, "none", 2.5, 2.5],
  ["XLOOKUP(B20,A1:E1,A2:E2,0,E20)", 2.5, 3.5, 1.5, 2.5, 2.5],
  ["XLOOKUP(B20,A3:E3,A2:E2,0,1,-2)", 4.5, 3.5, 5.5, 4.5, 4.5],
  ["XLOOKUP(20,A5:E5,A1:E1,0,0,-1)", 50, 50, 50, 50, 50],
  ['XLOOKUP(C20,A4:E4,A1:E1,"none",2)', 20, 20, 20, 30, 20],
  ["MATCH(C20,A4:E4,0)", 2, 2, 2, 3, 2],
  ['MATCH("*",A1:A9,0)', 4, 4, 4, 4, 4],
  ["XMATCH(C20,K:K,2)", 2, 2, 2, 3, 2],
  ["VLOOKUP(C20,K1:L5,2,FALSE)", 40, 40, 40, 30, 40],
  ["VLOOKUP(C20,CHOOSE({1,2},K1:K5,J1:J5),2,FALSE)", 2.5, 2.5, 2.5, 3.5, 2.5],
  ["VLOOKUP(C20,IF({1,0},K1:K5,J1:J5),2,FALSE)", 2.5, 2.5, 2.5, 3.5, 2.5],
  ["VLOOKUP(B20,_xlfn.HSTACK(I1:I5,J1:L5),4,FALSE)", 40, "#N/A", "#N/A", 40, 40],
  ["SUM(IF({1,0},I1:I5,J1:J5))", 167.5, 167.5, 167.5, 167.5, 167.5],
  ["HLOOKUP(C20,A4:E5,2,0)", 20, 20, 20, 30, 20],
  ['IF(B20*1.1=27.5,"OK","Error")', "Error", "OK", "Error", "Error", "Error"],
  ["B20*1.1>27.5", false, false, false, false, false],
  ["SUMPRODUCT((I1:I5/10*1.1=3.3)*J1:J5)", 3.5, 3.5, 3.5, 3.5, 3.5],
  ["AVERAGE(B20,,20)", 40 / 3, 15, 25 / 3, 40 / 3, 40 / 3],
  ["MIN(B20,)", 0, 0, 0, 0, 0],
  ["INDEX(A1:E1,0,D20)+INDEX(I1:I5,D20,0)", 60, 60, 60, 60, 60],
  ["SUM(CHOOSE({1,2},A1,B20))", 30, 35, 15, 30, 30],
  ["SUM(CHOOSE(IF(B20>20,2,1),A1:E1,A2:E2))", 150, 17.5, 150, 150, 150],
  ["INDEX(SORTBY(A4:E4,A3:E3),1)", "elder", "elder", "elder", "elder", "elder"],
  ['VALUE("1,520")+B20', 1540, 1545, 1525, 1540, 1540],
  // Microsoft's example: https://support.microsoft.com/en-us/office/value-function-257d0108-07dc-437d-ae1c-bc2d3953d8c2
  ['VALUE("$1,000")', 1000, 1000, 1000, 1000, 1000],
  ['VALUE("1$2")', "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!"],
  // F20 holds the text $1,520.50, and G20 one, two.
  ['F20*2+"1,000"', 4041, 4041, 4041, 4041, 4041],
  ["-F20", -1520.5, -1520.5, -1520.5, -1520.5, -1520.5],
  ["G20*2", "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!"],
  ['SEARCH("n*n",A4&B4)', 8, 8, 8, 8, 8],
  ['IF(ISNUMBER(SEARCH("b*n",B4)),"yes","no")', "yes", "yes", "yes", "yes", "yes"],
  ['SEARCH("b*x",B4)', "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!"],
  ['SEARCH("*"&B4&"*","a banana")', 1, 1, 1, 1, 1],
  ['SEARCH("a*n",B4,3)', 4, 4, 4, 4, 4],
  ['SEARCH("~*","2*3")', 2, 2, 2, 2, 2],
  ['SEARCH("*",B4,2)', 2, 2, 2, 2, 2],
  ['SEARCH("*",1/0)', "#DIV/0!", "#DIV/0!", "#DIV/0!", "#DIV/0!", "#DIV/0!"],
  ['SEARCH("*",B4,9)', "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!"],
  ['SEARCH("n?n",B4)', 3, 3, 3, 3, 3],
  ['SEARCH("a?a",B4,3)', 4, 4, 4, 4, 4],
  ['SEARCH("?",B4,9)', "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!", "#VALUE!"],
  ['SUMPRODUCT(ISNUMBER(SEARCH("a*e",K1:K5))*L1:L5)', 70, 70, 70, 70, 70],
  // Both the texts to find and those to look in are several cells.
  ["SUMPRODUCT(ISNUMBER(SEARCH(C20:D20,K1:K5))*L1:L5)", 40, 40, 40, 30, 60],
  ["ROUND(F20,0)", 1521, 1521, 1521, 1521, 1521],
  ['TEXT(F20,"0,000.0")', "1,520.5", "1,520.5", "1,520.5", "1,520.5", "1,520.5"],
  ["VLOOKUP(C20,CHOOSE({1,2},K1:K5,I1:J5),2,FALSE)", 2.5, 2.5, 2.5, 3.5, 2.5],
  ["SUM(IF(B20>20,CHOOSE(B20-23,A1:E1,A2:E2)))", 0, 17.5, 0, 0, 0],
  // Of a choice among ranges, functions get the whole range, and an error if it fails.
  ["SUM(IFNA(CHOOSE(IF(B20>20,NA(),2),A1:E1,A2:E2),0))", 17.5, 0, 17.5, 17.5, 17.5],
  ["SUM(IFERROR(CHOOSE(B20-19,A1:E1,A2:E2),7))", 150, 7, 7, 150, 150],
  ["SUMPRODUCT(--ISERROR(CHOOSE(B20-19,A1:E1,A2:E2)))", 0, 1, 1, 0, 0],
  ["COUNT(CHOOSE(B20-19,A1:E1,A2:E2))", 5, 0, 0, 5, 5],
  ["COUNTA(CHOOSE(B20-19,A1:E1,A2:D2))", 5, 1, 1, 5, 5],
  ["SUM(CHOOSE(B20-19,A1:E1,A2:E2))", 150, "#VALUE!", "#VALUE!", 150, 150],
  ["SUMPRODUCT(CHOOSE(IF(B20>20,2,1),A1:E1,A2:E2)*A3:E3)", 3500, 425, 3500, 3500, 3500],
  ["SUM(CHOOSE(IF(B20>20,2,1),A1:E1*2,A2:B2*2))", 300, 8, 300, 300, 300],
  ["SUM(CHOOSE(INDEX(A1:E1,2)/10,A1:E1,A2:E2))*B20", 350, 437.5, 87.5, 350, 350],
  [
    "_xlfn.LET(_xlpm.n,B20-18,_xlpm.x,CHOOSE(_xlpm.n,A1:E1,A2:E2),SUM(_xlpm.x))",
    17.5,
    "#VALUE!",
    "#VALUE!",
    17.5,
    17.5,
  ],
  ["IFERROR(INDEX(IF(B20>20,A1:E1,A2:E2),3),0)", 3.5, 30, 3.5, 3.5, 3.5],
  ["VLOOKUP(C20,IF(SUM(A1:E1)>B20,K1:L5,I1:J5),2,FALSE)", 40, 40, 40, 30, 40],
  ['SUMIF(IF(B20>20,K1:K5,K2:K6),"b*",IF(B20>20,I1:I5,J1:J5))', 1.5, 20, 1.5, 1.5, 1.5],
  ["SUM(OFFSET(CHOOSE(IF(B20>20,2,1),A1,A2),0,0,1,D20))", 60, 7.5, 60, 60, 60],
  ["SUM(A1:IF(B20>20,E1,C1))", 60, 150, 60, 60, 60],
  // Each value of a list picks its own.
  ["SUMPRODUCT(CHOOSE((A1:E1>B20)+1,A1:E1,A2:E2))", 43.5, 43.5, 17.5, 43.5, 43.5],
  ["SUMPRODUCT(CHOOSE(A5:E5/10-1,B20,C1))", 120, 135, 75, 120, 120],
  ['SUM(IF(K1:K5="cherry",I1:J5))+B20', 53.5, 58.5, 38.5, 53.5, 53.5],
  ["SUM(IF(A1:E1>B20,A1:E3,0))", 193.5, 193.5, 317.5, 193.5, 193.5],
  ['SUM(IF(K1:K5="cherry",I1:J5/(K1:K5="cherry"),0))', 33.5, 33.5, 33.5, 33.5, 33.5],
  // The range is wider than the tests, but shorter.
  ['COUNT(IF(K1:K3<>"cherry",I1:J2,0))', 6, 6, 6, 6, 6],
  ['SUM(IFERROR(IF(K1:K3<>"cherry",I1:J2,B20),0))', 74, 84, 44, 74, 74],
  ['SUM(IFERROR(IF(K1:K3<>"cherry",OFFSET(I1,0,0,2,2),B20),0))', 74, 84, 44, 74, 74],
  ["SUMPRODUCT(--(H20:H21>=A1:B2*1))", 4, 4, 2, 4, 4],
  // A list of places or keys gives a result for each.
  ["SUM(VLOOKUP(C20,K1:L5,{1,2,2},FALSE))", 80, 80, 80, 60, 80],
  ["SUM(HLOOKUP(C20,A4:E5,{2;2},FALSE))", 40, 40, 40, 60, 40],
  ["SUM(VLOOKUP(I1:I2,I1:L5,{1,2},FALSE))+B20", 54, 59, 39, 54, 54],
  ["SUM(IFERROR(VLOOKUP(10,I1:J5,{1,3},FALSE),0))+B20", 30, 35, 15, 30, 30],
  ["SUM(VLOOKUP(C20,CHOOSE({1,2,3},K1:K5,J1:J5,I1:I5),{2,3},FALSE))", 22.5, 22.5, 22.5, 33.5, 22.5],
  ["SUM(VLOOKUP(K1:K2,CHOOSE({1,2},K1:K5,L1:L5),2,FALSE))+B20", 110, 115, 95, 110, 110],
  ["SUM(LOOKUP({10,30},A1:E1,A2:E2))*B20", 100, 125, 25, 100, 100],
  ["SUM(LOOKUP({10,30},A1:E2))*B20", 100, 125, 25, 100, 100],
  ['SUM(MATCH({"a*",20},A1:A5,0))+B20', 29, 34, 14, 29, 29],
  ['SUM(MATCH({"?ate","b*"},K1:K5,0))+B20', 26, 31, 11, 26, 26],
  ['SUM(_xlfn.SWITCH(C20,"banana",A1:E1,"c*",A2:E2))', 150, 150, 150, 17.5, "#N/A"],
  // A list picks cell by cell, whatever its shape, and one cell counts for the whole column.
  ["SUM(CHOOSE({1;2},I1:I2,J1:J2))*B20", 250, 312.5, 62.5, 250, 250],
  ["SUM(IF({1;0},I1:I2,J1:J2))*B20", 250, 312.5, 62.5, 250, 250],
  ["SUM(CHOOSE({1;2},A1:C1,A2:C2))", 67.5, 67.5, 67.5, 67.5, 67.5],
  ["SUM(CHOOSE({1,2;2,1},A1:B2,A2:B3))", 65, 65, 65, 65, 65],
  ["SUM(IF({1,0;0,1},A1:B2,A2:B3))", 65, 65, 65, 65, 65],
  ["SUM(CHOOSE({1,2;2,2},A1,B20))", 70, 85, 25, 70, 70],
  ["SUM(CHOOSE({1,2},B20,J1:J5))", 117.5, 142.5, 42.5, 117.5, 117.5],
  ["SUM(CHOOSE({1,2},I1:I5*2,J1:J5))", 317.5, 317.5, 317.5, 317.5, 317.5],
  ["SUM(CHOOSE({1,2},ROUND(A1:B2,0),A2:B3))", 54.5, 54.5, 54.5, 54.5, 54.5],
  ["SUM(CHOOSE({1,2},{1,2;3,4},A2:B3))*B20", 930, 1162.5, 232.5, 930, 930],
  ["SUM(IF({1,0},I1:I5,))+B20", 170, 175, 155, 170, 170],
  ['VLOOKUP("x"&C20,CHOOSE({1,2},"x"&K1:K5,J1:J5),2,FALSE)', 2.5, 2.5, 2.5, 3.5, 2.5],
  ["VLOOKUP(C20,CHOOSE({1,2},TRIM(K1:K5),J1:J5),2,FALSE)", 2.5, 2.5, 2.5, 3.5, 2.5],
  ["VLOOKUP(C20,CHOOSE({1,2},INDEX(K1:L5,0,1),J1:J5),2,FALSE)", 2.5, 2.5, 2.5, 3.5, 2.5],
  ['MATCH(C20&"?0",K1:K5&L1:L5,0)', 2, 2, 2, 3, 2],
  // PICK is INDEX(Data!$A$1:$E$1,0,Data!$D$20) and FIND_B is MATCH("b*",Data!$K$1:$K$5,0).
  ["PICK+B20", 50, 55, 35, 50, 50],
  ["FIND_B", 2, 2, 2, 2, 2],
  // A name in LET hides the one of the workbook.
  ["_xlfn.LET(_xlpm.PICK,B20,_xlpm.PICK+1)", 21, 26, 6, 21, 21],
  ['TEXT(B20*1000000,"$#,##0.0,,")&"m"', "$20.0m", "$25.0m", "$5.0m", "$20.0m", "$20.0m"],
  // Two formulas that read their own column of a row, here B.
  ["IF(XLOOKUP(B20,A1:E1,A2:E2,,1)>3,A1:E1,0)", 0, 20, 0, 0, 0],
  ["IF(ISNUMBER(SEARCH(C20,B4)),A1:E1,0)", 20, 20, 20, 0, 20],
]
const value = (cell: string, text: string, saved: number | string | boolean) =>
  typeof saved === "string" && saved.startsWith("#")
    ? `<c r="${cell}" t="e"><f>${escaped(text)}</f><v>${saved}</v></c>`
    : typeof saved === "boolean"
      ? `<c r="${cell}" t="b"><f>${escaped(text)}</f><v>${Number(saved)}</v></c>`
      : formula(cell, escaped(text), saved)
const misreadAt = (index: number) => `B${index + 30}`

calc("Calc: calculates scenarios of formulas that the engine reads differently from Excel", () =>
  Effect.gen(function* () {
    // Single-cell array formulas evaluate each element of a range passed to a scalar operation.
    // Leave ordinary range arguments and B135–B136's implicit intersection in scalar mode.
    // https://learn.microsoft.com/en-us/office/vba/excel/concepts/cells-and-ranges/range-formula-vs-formula2
    // https://support.microsoft.com/en-us/excel/guidelines-and-examples-of-array-formulas
    // Array inputs are range arithmetic (88), IF tests (98–103), VLOOKUP keys (107, 110),
    // multiplication and ROUND (123, 124), and concatenation or TRIM before lookup (127, 128, 130).
    const arrays = new Set([88, 98, 99, 100, 101, 102, 103, 107, 110, 123, 124, 127, 128, 130])
    const rows = misread.map(([text, saved], i) => {
      const cell = misreadAt(i)
      // Store future function names as in MS-XLSX §2.2.2 and XlsxWriter's future function list (XMATCH).
      const encoded = text.replace(/(?<![.\w])(XLOOKUP|XMATCH|SORTBY|IFNA)\(/g, "_xlfn.$1(")
      const xml = value(cell, encoded, saved!)
      return row(i + 30, arrays.has(i + 30) ? xml.replace("<f>", `<f t="array" ref="${cell}">`) : xml)
    })
    const keys = misread.map((_, i) => `Data!${misreadAt(i)}`)
    const result = yield* recalculate(
      [["Data", tables + rows.join("")]],
      [[["Data!B20", 25]], [["Data!B20", 5]], [["Data!C20", "c*"]], [["Data!C20", "?a*"]]],
      keys,
      definitions,
    )
    // Six saved t="e" errors are deliberately counted as non-comparable by the baseline summary.
    // Check the actual value and error at each address, just as for the four changed states.
    expect(misread).toHaveLength(107)
    expect(result.outputs).toHaveLength(keys.length)
    expect(result.scenarios).toHaveLength(4)
    const outputs: { cell: string; value: unknown; problem?: string }[] = result.outputs
    const baseline = {
      results: Object.fromEntries(outputs.map((item) => [item.cell, item.value])),
      errors: Object.fromEntries(outputs.filter((item) => "problem" in item).map((item) => [item.cell, item.problem])),
    }
    const states: { results: Record<string, unknown>; errors?: Record<string, string | undefined> }[] = [
      baseline,
      ...result.scenarios,
    ]
    const failures: unknown[] = []
    states.forEach((state, index) => {
      expect(Object.keys(state.results).toSorted()).toEqual(keys.toSorted())
      const errors = new Set(Object.keys(state.errors ?? {}))
      misread.forEach(([text, ...expected], i) => {
        const key = keys[i]!
        const want = expected[index]!
        const got = state.results[key]
        const problem = state.errors?.[key]
        if (typeof want === "string" && want.startsWith("#")) {
          if (errors.delete(key) && got === null && problem?.includes(`at ${key} (${want},`)) return
        } else if (typeof got === "number" && typeof want === "number" ? Math.abs(got - want) < 1e-9 : got === want)
          return
        failures.push({ index, key, text, want, got, problem })
      })
      if (errors.size) failures.push({ index, unexpectedErrors: [...errors] })
    })
    expect({ failures, different: result.different.cells }).toEqual({ failures: [], different: [] })
  }),
)

calc("Calc: re-evaluates supported lookups and named inputs on each change", () =>
  Effect.gen(function* () {
    const result = yield* recalculate(
      [
        [
          "Data",
          tables + row(30, formula("B30", "_xlfn.XLOOKUP(B20,A1:E1,A2:E2,,-1)", 2.5), formula("C30", "PICK+B20", 50)),
        ],
      ],
      [[["Data!B20", 25]], [["Data!B20", 30]]],
      ["Data!B30:C30"],
      definitions,
    )
    expect(result.different.count).toBe(0)
    expect(result.scenarios.map((entry: { results: unknown }) => entry.results)).toEqual([
      { "Data!B30": 2.5, "Data!C30": 55 },
      { "Data!B30": 3.5, "Data!C30": 60 },
    ])
  }),
)

calc("Calc: gives 0 for a formula that ends by subtracting nearly the same amount, as Excel does", () =>
  Effect.gen(function* () {
    // The third is Microsoft's example, and brackets turn this off: https://learn.microsoft.com/en-us/troubleshoot/microsoft-365-apps/excel/floating-point-arithmetic-inaccurate-result
    const formulas = [
      ["B1*1.1-27.5", -5.5, 0],
      ['IF(B2=0,"OK","Error")', "Error", "OK"],
      ["1.333+1.225-1.333-1.225", 0, 0],
      ["(1.333+1.225-1.333-1.225)", -2.220446049250313e-16, -2.220446049250313e-16],
      // Not near enough.
      ["(28.552-27.399)-(27.399-26.246)", -3.552713678800501e-15, -3.552713678800501e-15],
    ] as const
    const result = yield* recalculate(
      [
        [
          "Data",
          row(1, number("B1", 20)) +
            formulas.map(([text, saved], i) => row(i + 2, value(`B${i + 2}`, text, saved))).join(""),
        ],
      ],
      [[["Data!B1", 25]]],
      ["Data!B2:B6"],
    )
    // Calc rounds two residuals below 4e-15 to zero. Check numeric precision and the dependent status.
    formulas.forEach(([, , expected], index) => {
      const actual = result.scenarios[0].results[`Data!B${index + 2}`]
      if (typeof expected === "number") expect(actual).toBeCloseTo(expected, 13)
      else expect(actual).toBe(expected)
    })
  }),
)

office("shows what Excel would calculate, with the formula from the file, in a workbook without results", () =>
  Effect.gen(function* () {
    // As openpyxl writes it: no formula has a result.
    const rows = misread.map(([text], i) => row(i + 30, `<c r="${misreadAt(i)}"><f>${escaped(text)}</f></c>`))
    const doc = yield* extractWorkbook("model.xlsx", [["Data", tables + rows.join("")]], definitions).pipe(
      Effect.provideService(Documents.WorkbookNumbers, "full"),
    )
    expect(doc.notice).toContain(calculated)
    misread.forEach(([text, saved], i) => {
      const result = shown(doc, `Data!${misreadAt(i)}`)!
      expect(result).toEndWith(` [formula =${text.replaceAll(/_xl(fn|pm)\./g, "")}; verify result]`)
      const got = result.slice(0, result.indexOf(" ["))
      if (typeof saved === "number") return expect(Number(got)).toBeCloseTo(saved, 9)
      expect(got).toBe(String(saved).replace(/^(true|false)$/, (value) => value.toUpperCase()))
    })
  }),
)

office("reads a name inside another one from the sheet or workbook that it belongs to", () =>
  Effect.gen(function* () {
    // Two sheets have their own CASE and PICK. The workbook has a CASE too, and PLUS, which adds 1 to that one.
    const own = (sheet: string, index: number) =>
      `<definedName name="CASE" localSheetId="${index}">${sheet}!$D$2</definedName><definedName name="PICK" localSheetId="${index}">INDEX(${sheet}!$A$1:$C$1,0,CASE)</definedName>`
    const names = `<definedName name="CASE">Other!$D$2</definedName><definedName name="PLUS">CASE+1</definedName>${own("One", 0)}${own("Two", 1)}`
    const formulas = ["One!PICK", "Two!PICK", "PLUS"]
    const rows = (first: number, chosen: number) =>
      row(1, number("A1", first) + number("B1", first + 1) + number("C1", first + 2)) +
      row(2, number("D2", chosen)) +
      row(3, formulas.map((text, i) => `<c r="${"ABC"[i]}3"><f>${text}</f></c>`).join(""))
    const doc = yield* extractWorkbook(
      "model.xlsx",
      [
        ["One", rows(10, 3)],
        ["Two", rows(20, 2)],
        ["Other", rows(30, 1)],
      ],
      names,
    )
    ;["One", "Two", "Other"].forEach((sheet) =>
      expect(["A3", "B3", "C3"].map((cell) => shown(doc, `${sheet}!${cell}`)?.split(" ")[0])).toEqual([
        "12",
        "21",
        "2",
      ]),
    )
  }),
)

office("reads a whole row as the cell in the formula's own column, but not in an array formula", () =>
  Effect.gen(function* () {
    const cases = [
      ["SEARCH(C20,A4:E4)", 1],
      ["IF(ISNUMBER(SEARCH(C20,A4:E4)),A1:E1,0)", 20],
      ['IF(ISNUMBER(SEARCH("b*",A4:E4)),A1:E1,0)', 20],
      ['IF(ISNUMBER(SEARCH("ap*",A4:E4)),A1:E1,0)', 0],
      ['IF(SUM(--ISNUMBER(SEARCH("*an*",K1:K5)))=1,VLOOKUP(A4:E4,K1:L5,2,FALSE),0)', 40],
      ['SUM(IF(ISNUMBER(SEARCH("*a*",A4:E4)),A1:E1,0))', 70, 't="array" ref="B35"'],
    ] as const
    const rows = cases.map(([text, , kind = ""], i) => row(i + 30, `<c r="B${i + 30}"><f ${kind}>${text}</f></c>`))
    const doc = yield* extractWorkbook("model.xlsx", [["Data", tables + rows.join("")]])
    expect(cases.map(([text], i) => [text, shown(doc, `Data!B${i + 30}`)?.split(" ")[0]])).toEqual(
      cases.map(([text, value]) => [text, String(value)]),
    )
  }),
)

office("calculates with every value of a list, also where a function takes one", () =>
  Effect.gen(function* () {
    const cases = [
      ['OR(C20={"apple","banana"})', "TRUE"],
      ['AND(C20<>{"apple","banana"})', "FALSE"],
      ['XOR(C20={"apple","banana","cherry"},TRUE)', "FALSE"],
      // Texts in a list don't count.
      ['AND({TRUE,"x"})', "TRUE"],
      ['OR({"x",FALSE,TRUE})', "TRUE"],
      ['XOR({TRUE,"x",TRUE,TRUE})', "TRUE"],
      ['OR({"x","y"},C20="banana")', "TRUE"],
      ['AND({"x","y"},K1:K5,{1,0})', "FALSE"],
      ['OR({"x","y"})', "#NUM!"],
      ['IF(OR(ISNUMBER(SEARCH({"app","ban"},C20))),A1:E1,0)', 20],
      ["SUM(INDEX(A1:E1,{1,3}))", 40],
      ['SUM(INDEX(I1:I5,MATCH({"apple","date"},K1:K5,0)))', 50],
      ["INDEX(A1:E1*2,3)", 60],
      ["SUMPRODUCT(SUBTOTAL(9,OFFSET(I1,ROW(I1:I5)-ROW(I1),0)))", 150],
      ['SUMPRODUCT(SUBTOTAL(103,OFFSET(K1,ROW(K1:K5)-ROW(K1),0))*(K1:K5="banana"))', 1],
      ['SUM(SUMIF(OFFSET(A1,0,0,1,{1,3}),">0"))', 70],
      ['SUMPRODUCT(SUMIF(INDIRECT({"A","C"}&"1"),">0"))', 40],
      ["SUM(N(OFFSET(A1,0,{0,2})))", 40],
      ["ROUND(SUM(PMT(0.1,{1,2},{100;200})),2)", -502.86],
      ["SUM(SWITCH({10,30},10,1,2))", 3],
      ['SUM(DAYS({"2024-03-01","2024-03-05"},"2024-02-28"))', 8],
      ["SUMPRODUCT(NETWORKDAYS(45000,{45000,45006}))", 6],
      ["SUM(AGGREGATE(14,6,I1:I5,{1,2}))", 90],
      ['COUNTA({"a","b","c"})', 3],
      ["COUNTA(IF(1/0,A1:A2,B1:B2))", 1],
      ['TEXTJOIN(",",TRUE,{"a","b"})', "a,b"],
      ['CONCATENATE(A4:E4,"x")', "bananax"],
      ["SUM(LOOKUP({10,30},OFFSET(A1,0,0,2,5)))", 5],
      ['SEARCH("a*","banana",2.5)', 2],
      ["IF(OR(INDEX(A1:E1,{1,3})=30),A1:E1,0)", 20],
      // Next to a list, a whole row is still the cell in the formula's own column.
      ["IF(COUNTA({1,2})=2,BITAND(A1:E1,28),0)", 20],
      ["IF(COUNTA({1,2})=2,SUBTOTAL(9,OFFSET(I1,A1:E1/10,0)),0)", 30],
      // The engine can't do these, and not even one of the values may show instead.
      ["SUM(OFFSET(A1,0,{0,2}))", "#VALUE!"],
      ["SUM(INDEX(A1:E2,0,{1,3}))", "#VALUE!"],
      ["VLOOKUP({1,2})", "#VALUE!"],
      ["SUM(SERIESSUM(2,0,1,{1,2,3}))", "#VALUE!"],
    ] as const
    const rows = cases.map(([text], i) => row(i + 30, `<c r="B${i + 30}"><f>${escaped(text)}</f></c>`))
    const doc = yield* extractWorkbook("model.xlsx", [["Data", tables + rows.join("")]])
    expect(cases.map(([text], i) => [text, shown(doc, `Data!B${i + 30}`)?.split(" ")[0]])).toEqual(
      cases.map(([text, value]) => [text, String(value)]),
    )
  }),
)

office("leaves out the prefixes that Excel saves with a formula, but not those in its texts", () =>
  Effect.gen(function* () {
    const text = 'IF(B1=1,"_xlfn.a",_xlfn.XLOOKUP(B1,B1:B2,C1:C2,,-1))'
    const doc = yield* extractWorkbook("model.xlsx", [
      ["Data", row(1, `<c r="A1"><f>${text}</f></c>`, number("B1", 1), number("C1", 2))],
    ])
    expect(shown(doc, "Data!A1")).toBe(`_xlfn.a [formula =${text.replace("_xlfn.X", "X")}; verify result]`)
  }),
)

office("reads a workbook whose formula chains many comparisons", () =>
  Effect.gen(function* () {
    const cells = Array.from({ length: 40 }, (_, i) => `A${i + 1}`)
    const rows = cells.map((cell, i) => row(i + 1, `<c r="${cell}"><f>${i}*1</f></c>`))
    const chain = cells.join("=")
    const doc = yield* extractWorkbook("model.xlsx", [
      ["Data", `${rows.join("")}<row r="41"><c r="A41"><f>${chain}</f></c></row>`],
    ])
    // Written out for the engine it gets too long, which has to show.
    expect(shown(doc, "Data!A41")).toBe(`#VALUE! [formula =${chain}; verify result]`)
  }),
)

office("looks up a list of places in tables as large as those of a model", () =>
  Effect.gen(function* () {
    // Each cell of the data holds its row times 1000 and its column: 40 rows of 60 columns, the first 3 of 256, and column 1 to 3
    // down to row 256.
    const letters = (column: number): string =>
      column > 26
        ? letters(Math.floor((column - 1) / 26)) + letters(((column - 1) % 26) + 1)
        : String.fromCharCode(64 + column)
    const data = Array.from({ length: 256 }, (_, i) => {
      const width = i < 3 ? 256 : i < 40 ? 60 : 3
      return row(
        i + 1,
        ...Array.from({ length: width }, (_, j) => number(`${letters(j + 1)}${i + 1}`, (i + 1) * 1000 + j + 1)),
      )
    })
    const table = "Data!$A$1:$BH$40"
    const cases = [
      [`SUM(VLOOKUP(3001,${table},{2,12},FALSE))`, 6014],
      [`SUM(VLOOKUP(B1,${table},{2,12},FALSE))`, 6014],
      [`SUM(VLOOKUP(3001,${table},{2,40},FALSE))`, 6042],
      [`SUM(VLOOKUP(B1,${table},{2;40},FALSE))`, 6042],
      [`SUM(VLOOKUP(3500,${table},{2,40}))`, 6042],
      ["SUM(VLOOKUP(B1,Data!$A$1:$IV$3,{2,255},FALSE))", 6257],
      ["VLOOKUP(B1,Data!$A$1:$IV$3,{255},FALSE)", 3255],
      [`SUMPRODUCT(VLOOKUP(B1,${table},E1:F1,FALSE))`, 6042],
      [`SUMPRODUCT(VLOOKUP(B1,${table},COLUMN(B1:M1),FALSE))`, 36090],
      [`SUMPRODUCT(VLOOKUP(B1:B2,${table},{2,40},FALSE))`, 14084],
      [`SUM(HLOOKUP(1002,${table},{2,12},FALSE))`, 14004],
      [`SUM(HLOOKUP(C1,${table},{2,40},FALSE))`, 42004],
      ["SUM(HLOOKUP(C1,Data!$A$1:$C$256,{2,255},FALSE))", 257004],
      [`SUMPRODUCT(HLOOKUP(C1,${table},E1:F1,FALSE))`, 42004],
      [`SUMPRODUCT(VLOOKUP(B1:B2,${table},COLUMN(B1:M1),FALSE))`, 84180],
    ] as const
    const given = [
      row(1, number("B1", 3001), number("C1", 1002), number("E1", 2), number("F1", 40)),
      row(2, number("B2", 4001)),
      ...cases.map(([text], i) => row(i + 3, `<c r="A${i + 3}"><f>${text}</f></c>`)),
    ]
    const doc = yield* extractWorkbook("model.xlsx", [
      ["Data", data.join("")],
      ["Model", given.join("")],
    ])
    expect(cases.map(([text], i) => [text, shown(doc, `Model!A${i + 3}`)?.split(" ")[0]])).toEqual(
      cases.map(([text, value]) => [text, String(value)]),
    )
  }),
)

calc("Calc: returns newly populated cells in sparse ranges and keeps text literal", () =>
  Effect.gen(function* () {
    const result = yield* recalculate(
      debtModel,
      [[["Inputs!B9", 1]], [["Inputs!B1", "=2*3"]]],
      ["Inputs!B1:B9", "Model!Z1:Z9", "Inputs!C9"],
    )
    expect(result.outputs.map((item: { cell: string }) => item.cell)).toEqual([
      "Inputs!B1",
      "Inputs!B2",
      "Inputs!B3",
      "Inputs!B4",
      "Inputs!C9",
    ])
    const unchanged = { "Inputs!B2": 0.4, "Inputs!B3": 0.1, "Inputs!B4": 2, "Inputs!C9": "" }
    expect(result.scenarios[0].results).toEqual({ ...unchanged, "Inputs!B1": 1000, "Inputs!B9": 1 })
    expect(result.scenarios[1].results).toEqual({ ...unchanged, "Inputs!B1": "=2*3" })
  }),
)

calc("Calc: rejects invalid cell addresses", () =>
  Effect.gen(function* () {
    const refused = (cell: string) =>
      recalculate(debtModel, [[[cell, 1]]], ["Model!B1"]).pipe(
        Effect.flip,
        Effect.map((error) => String(error.message)),
      )
    expect(yield* refused("Input!B1")).toContain('No sheet "Input"')
    expect(yield* refused("B1")).toContain("Sheet!A1")
  }),
)

calc("Calc: solves a circular model again after a typed value replaces a formula in the circle", () =>
  Effect.gen(function* () {
    const result = yield* recalculate(debtModel, [[["Model!B2", 50]]], ["Model!B4"])
    expect(result.scenarios).toEqual([
      { changes: [{ cell: "Model!B2", from: 600 / 9, to: 50, replacedFormula: true }], results: { "Model!B4": 650 } },
    ])
  }),
)

calc("Calc: says so when a changed circular model does not settle", () =>
  Effect.gen(function* () {
    // At a rate of 300%, each round moves the debt further away.
    const result = yield* recalculate(debtModel, [[["Inputs!B3", 3]], [["Inputs!B1", 1100]]], ["Model!B4", "Model!C1"])
    expect(result.scenarios[0]).toEqual({
      changes: [{ cell: "Inputs!B3", from: 0.1, to: 3 }],
      problem: expect.stringMatching(/#NUM!|did not settle|code 503/),
      results: { "Model!B4": null, "Model!C1": 20 },
      errors: { "Model!B4": expect.any(String) },
    })
    expect(result.scenarios[1].errors).toBeUndefined()
    expect(result.scenarios[1].results["Model!B4"]).toBeCloseTo(5600 / 9, 6)
  }),
)

calc("Calc: handles 60 sums across 200,000 rows", () =>
  Effect.gen(function* () {
    // Historical regression. The previous engine refused this model as too large.
    const cells = Array.from({ length: 200_000 }, (_, i) => row(i + 1, number(`A${i + 1}`, 1))).join("")
    const totals = Array.from({ length: 60 }, (_, i) =>
      row(i + 1, formula(`A${i + 1}`, "SUM(Data!A1:A200000)", 200_000)),
    )
    const result = yield* recalculate(
      [
        ["Data", cells],
        ["Model", totals.join("")],
      ],
      [[["Data!A1", 2]]],
      ["Model!A1"],
    )
    expect(result.matching).toBe(60)
    expect(result.scenarios[0].results["Model!A1"]).toBe(200001)
  }),
)

// Reads a generated PDF and says which of its pages came back as an attachment, by the words on them.
const readPdf = (bytes: Uint8Array, input: Parameters<typeof Documents.read>[4]) =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/deal.pdf")
    yield* files.write(file, bytes)
    const doc = yield* Documents.read(proc, files, file, "deal.pdf", input)
    const attached = doc.output.type === "media" ? doc.output : doc.attachment
    return {
      ...doc,
      text: doc.output.type === "text" ? doc.output : undefined,
      attached: attached && (yield* Effect.promise(() => Pdf.pageCount(attached.bytes))),
      attachedBytes: attached?.bytes,
    }
  })

it.live("attaches only the pages of a long PDF that have more than text", () =>
  Effect.gen(function* () {
    const scans = [3, 77, 140]
    const pdf = pdfOf(150, (page) => (scans.includes(page) ? undefined : `Clause ${page}`))
    const doc = yield* readPdf(pdf, {})
    expect(doc.text?.content).toContain("Page 2: Clause 2")
    expect(doc.attached).toBe(3)
    expect(doc.notice).toContain("Attached: pages 3, 77, 140, in that order")

    expect(
      (yield* readPdf(
        pdfOf(150, (page) => `Clause ${page}`),
        {},
      )).attached,
    ).toBeUndefined()
  }),
)

it.live("attaches a long scan 100 pages at a time and names the pages left out", () =>
  Effect.gen(function* () {
    const pdf = pdfOf(150)
    const first = yield* readPdf(pdf, {})
    expect(first.attached).toBe(100)
    expect(first.notice).toContain("Not reviewed visually: pages 101–150")

    const rest = yield* readPdf(pdf, { pages: "101-150" })
    expect(rest.attached).toBe(50)
    expect(rest.notice).toContain("Attached: pages 101–150")
    expect(rest.notice).not.toContain("Not reviewed visually")
    // Page 101 is the first of the attachment, by the rectangle drawn on it.
    const { task, OPS } = yield* Effect.promise(() => Pdf.open(rest.attachedBytes!))
    const box = yield* Effect.promise(async () => {
      const page = await (await task.promise).getPage(1)
      const ops = await page.getOperatorList()
      await task.destroy()
      return ops.argsArray[ops.fnArray.indexOf(OPS.constructPath)]
    })
    expect(JSON.stringify(box)).toContain("101")

    const short = pdfOf(100)
    expect(Buffer.from((yield* readPdf(short, {})).attachedBytes!).equals(short)).toBe(true)
  }),
)

// Reads a PDF for a model that is shown its pages by a reader, and says what the reader was given each time.
const readerOf = (
  bytes: Uint8Array,
  look: PageReader.Interface = (_, pages) => Effect.succeed(pages.map((page) => [page, `Seen\n${page}`] as const)),
) =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const data = (yield* tmpdirScoped()).path
    const file = AbsolutePath.make("/deal.pdf")
    const asked: { readonly pages: readonly number[]; readonly known: readonly number[]; readonly given?: number }[] =
      []
    const reader: PageReader.Interface = (pdf, pages, known) =>
      Effect.promise(() => Pdf.pageCount(pdf)).pipe(
        Effect.tap((given) => Effect.sync(() => asked.push({ pages, known, given }))),
        Effect.andThen(look(pdf, pages, known)),
      )
    // Every read is a new run of the app, so only saved text is found again.
    const open = <A, E, R>(use: (files: Environment.Files, saved: Documents.Saved) => Effect.Effect<A, E, R>) =>
      launch(data, ({ files, store }) =>
        files.write(file, bytes).pipe(Effect.andThen(use(files, { store, deal: "atlas" }))),
      )
    const together = (inputs: readonly Documents.PageInput[]) =>
      open((files, saved) =>
        Effect.forEach(
          inputs,
          (input) =>
            Documents.read(proc, files, file, "deal.pdf", input, saved, reader).pipe(
              Effect.map((doc) => ({ ...doc, text: doc.output.type === "text" ? doc.output.content : undefined })),
            ),
          { concurrency: "unbounded" },
        ),
      )
    return {
      asked,
      data,
      together,
      read: (input: Documents.PageInput) => together([input]).pipe(Effect.map((docs) => docs[0]!)),
      search: open((files, saved) => Documents.text(proc, files, file, "deal.pdf", saved)),
    }
  })

// Page 1 has native text. Page 2 contains only a grayscale image of “Revenue 84250”.
const revenueScan = Effect.promise(() => Bun.file(new URL("../fixture/revenue-scan.pdf", import.meta.url)).bytes())

it.live("local OCR reads only the requested pages and leaves search and ordinary reads unchanged", () =>
  Effect.gen(function* () {
    const app = yield* readerOf(yield* revenueScan)
    const result = yield* app.read({ ocr: true, pages: "2-3" })
    expect(result.text).toBe("Page 2: Revenue 84250")
    expect(result.attachment).toBeUndefined()
    expect(app.asked).toEqual([])
    expect(Documents.lines((yield* app.search).values)).toEqual(["Annual Report"])
    expect((yield* app.read({})).text).toBe(`Page 1: Annual Report\nPage 2: ${PageReader.mark} Seen 2`)
  }),
)

it.live("local OCR reads every page even after a visual reader found a page illegible", () =>
  Effect.gen(function* () {
    const app = yield* readerOf(yield* revenueScan, () => Effect.succeed([[2, "[illegible]"]] as const))
    const original = yield* app.read({})
    expect(original.text).toContain("[illegible]")
    expect((yield* app.read({ ocr: true })).text).toBe("Page 1: Annual Report\nPage 2: Revenue 84250")
    expect((yield* app.read({})).text).toBe(original.text)
    expect(app.asked).toHaveLength(1)
  }),
)

it.live("local OCR reports missing pages and pages without recognizable text", () =>
  Effect.gen(function* () {
    const pdf = pdfOf(2, (page) => (page === 1 ? "Annual Report" : undefined))
    const failure = (pages: string) => readPdf(pdf, { ocr: true, pages }).pipe(Effect.flip)
    expect((yield* failure("3")).message).toContain("The last page is 2")
    expect((yield* failure("2")).message).toContain("OCR found no readable text")
    const mixed = yield* readPdf(pdf, { ocr: true })
    expect(mixed.text?.content).toBe("Page 1: Annual Report\nPage 2: [No text recognized]")
    expect(mixed.attached).toBeUndefined()
  }),
)

it.live("truncated local OCR points to the next PDF page", () =>
  Effect.gen(function* () {
    const result = yield* readPdf(yield* revenueScan, { ocr: true, limit: 1 })
    expect(result.text?.content).toBe("Page 1: Annual Report")
    expect(result.continuation).toBe('ocr=true and pages="2"')
  }),
)

it.live("adds what a reader sees on scans and pictures to the document's text, once", () =>
  Effect.gen(function* () {
    // Page 2 is a scan. Page 3 has text and a picture.
    const app = yield* readerOf(
      pdfOf(
        3,
        (page) => (page === 2 ? undefined : `Clause ${page}`),
        (page) => page === 3,
      ),
    )
    const doc = yield* app.read({})
    const text = `Page 1: Clause 1\nPage 2: ${PageReader.mark} Seen 2\nPage 3: Clause 3 ${PageReader.mark} Seen 3`
    expect(doc.text).toBe(text)
    expect(doc.attachment).toBeUndefined()
    expect(doc.notice).toBeUndefined()
    const found = yield* app.search
    expect(Documents.lines(found.values)[1]).toBe(`${PageReader.mark} Seen 2`)
    // Every page was seen, so a search no longer calls the document partly unread.
    expect(found.warnings).toEqual([])
    expect((yield* app.read({})).text).toBe(text)
    expect((yield* app.read({ offset: 2, limit: 1 })).text).toBe(`Page 2: ${PageReader.mark} Seen 2`)
    expect(app.asked).toEqual([{ pages: [2, 3], known: [3], given: 2 }])
  }),
)

it.live("shows a reader ten pages at a time and names the pages left out", () =>
  Effect.gen(function* () {
    const app = yield* readerOf(pdfOf(25))
    const first = yield* app.read({})
    expect(first.text?.split("\n")).toHaveLength(10)
    expect(first.notice).toContain(
      "Not reviewed visually: pages 11–25. Read them with the pages option, up to 10 pages",
    )
    expect((yield* app.search).warnings).toContain("No readable text on pages 1–25")
    expect((yield* app.read({ pages: "21-25" })).text).toStartWith(`Page 21: ${PageReader.mark} Seen 21\n`)
    const rest = yield* app.read({ pages: "11-20" })
    expect(rest.text).toStartWith(`Page 11: ${PageReader.mark} Seen 11\n`)
    expect(rest.notice).toBeUndefined()
    expect(Documents.lines((yield* app.search).labels)).toEqual(
      Array.from({ length: 25 }, (_, index) => `Page ${index + 1}`),
    )
    expect(app.asked.map((item) => item.given)).toEqual([10, 5, 10])
  }),
)

it.live("keeps what reads at the same time saw, each page once", () =>
  Effect.gen(function* () {
    const all = yield* Deferred.make<void>()
    const app = yield* readerOf(pdfOf(4), (_, pages) =>
      Effect.gen(function* () {
        if (app.asked.length === 3) yield* Deferred.succeed(all, undefined)
        yield* Deferred.await(all)
        return pages.map((page) => [page, `Seen ${page}`] as const)
      }),
    )
    yield* app.together([{ pages: "1-2" }, { pages: "2-3" }, { pages: "4" }])
    const found = yield* app.search
    expect(Documents.lines(found.values)).toEqual([1, 2, 3, 4].map((page) => `${PageReader.mark} Seen ${page}`))
    expect(found.visual).toEqual([])
  }),
)

it.live("gives what a reader saw even if it can't be saved", () =>
  Effect.gen(function* () {
    const app = yield* readerOf(pdfOf(1))
    yield* app.search
    // A folder in its place keeps the database from opening.
    const [saved] = [...new Bun.Glob("**/*.db").scanSync(app.data)].map((file) => path.join(app.data, file))
    yield* Effect.promise(() => fs.rm(saved!).then(() => fs.mkdir(saved!)))
    const doc = yield* app.read({})
    expect(doc.text).toBe(`Page 1: ${PageReader.mark} Seen 1`)
    expect(doc.notice).toBeUndefined()
  }),
)

it.live("names the file and pages that a reader could not see", () =>
  Effect.gen(function* () {
    const refuse: PageReader.Interface = () => Effect.fail({ message: "North file upload failed (HTTP 403)." })
    const problem = (pages: string) =>
      `Not reviewed visually: ${pages} of deal.pdf. North file upload failed (HTTP 403). Tell the user.`
    const scan = yield* readerOf(pdfOf(2), refuse)
    expect((yield* scan.read({}).pipe(Effect.flip)).message).toBe(problem("pages 1–2"))
    expect((yield* scan.read({ pages: "2" }).pipe(Effect.flip)).message).toBe(problem("page 2"))

    const mixed = yield* readerOf(
      pdfOf(2, (page) => (page === 2 ? undefined : "Clause 1")),
      refuse,
    )
    const doc = yield* mixed.read({})
    expect(doc.text).toBe("Page 1: Clause 1")
    expect(doc.notice).toContain(problem("page 2"))

    const half = yield* readerOf(pdfOf(2), () => Effect.succeed([[1, "Signed"]]))
    const partial = yield* half.read({})
    expect(partial.text).toBe(`Page 1: ${PageReader.mark} Signed`)
    expect(partial.notice).toContain("Not reviewed visually: page 2 of deal.pdf. Nothing came back. Tell the user.")
  }),
)

it.live("reads a PDF by its real page numbers", () =>
  Effect.gen(function* () {
    const pdf = pdfOf(150, (page) => (page % 50 === 0 ? undefined : `Clause ${page}`))
    const doc = yield* readPdf(pdf, { pages: "99-102" })
    expect(doc.text?.content).toBe("Page 99: Clause 99\nPage 101: Clause 101\nPage 102: Clause 102")
    expect(doc.text?.next).toBeUndefined()
    expect(doc.attached).toBe(1)
    expect(doc.notice).toContain("Attached: page 100")
    expect((yield* readPdf(pdf, { pages: "7" })).text?.content).toBe("Page 7: Clause 7")
    expect((yield* readPdf(pdf, { pages: "100" })).attached).toBe(1)

    const failure = (input: Parameters<typeof readPdf>[1]) =>
      readPdf(pdf, input).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      )
    expect(yield* failure({ pages: "200-210" })).toContain("no pages 200-210")
    expect(yield* failure({ pages: "9-3" })).toContain('such as "12" or "12-40"')
    expect((yield* readPdf(pdf, { pages: "99-102", offset: 2, limit: 1 })).text?.content).toBe("Page 101: Clause 101")
  }),
)

it.live("searches and reads PDF text after page 2000", () =>
  Effect.gen(function* () {
    const pdf = pdfOf(2001, (page) => (page === 1 ? undefined : `Clause ${page}`))
    const extracted = yield* extractFile("long.pdf", pdf)
    expect(shown(extracted, "Page 2001")).toBe("Clause 2001")
    expect(extracted.warnings.join(" ")).not.toContain("Extraction limit")
    const later = yield* readPdf(pdf, { pages: "2001" })
    expect(later.text?.content).toBe("Page 2001: Clause 2001")
    expect(later.text?.next).toBeUndefined()
    expect(later.notice).toBeUndefined()
  }),
)

it.live("range excerpts do not send pages to a visual reader", () =>
  Effect.gen(function* () {
    const app = yield* readerOf(
      pdfOf(
        2,
        (page) => (page === 1 ? undefined : "Clause 2"),
        (page) => page === 2,
      ),
    )
    yield* app.search
    const result = yield* app.read({ pages: "2", offset: 1, limit: 1 })
    expect(result.text).toBe("Page 2: Clause 2")
    expect(result.attachment).toBeUndefined()
    expect(app.asked).toEqual([])
    expect(result.notice).not.toContain("page 1")
  }),
)

it.live("cached PDF range reads do not reread the source", () =>
  Effect.gen(function* () {
    const data = (yield* tmpdirScoped()).path
    yield* launch(data, ({ files, state, store }) =>
      Effect.gen(function* () {
        const proc = yield* AppProcess.Service
        const file = AbsolutePath.make("/cached.pdf")
        yield* files.write(
          file,
          pdfOf(2, (page) => (page === 1 ? undefined : "Clause 2")),
        )
        const saved = { store, deal: "atlas" }
        yield* Documents.text(proc, files, file, "cached.pdf", saved)
        yield* Documents.read(proc, files, file, "cached.pdf", { pages: "2", offset: 1 }, saved)
        yield* Documents.read(proc, files, file, "cached.pdf", { pages: "2", offset: 1 }, saved)
        expect(state.reads).toBe(1)
      }),
    )
  }),
)

it.live("does not cache an incomplete Office stream", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const proc = yield* AppProcess.Service
      const files = Environment.makeFiles(Environment.makeMemoryDriver())
      const file = AbsolutePath.make("/incomplete.xlsx")
      yield* files.write(file, new TextEncoder().encode("fixture"))
      let attempts = 0
      const runStream: AppProcess.Interface["runStream"] = () => {
        attempts++
        if (attempts === 1) return Stream.make(JSON.stringify(["row", "Sheet!A1", "prefix"]))
        if (attempts === 2)
          return Stream.concat(
            Stream.make(JSON.stringify(["row", "Sheet!A1", "prefix"]), JSON.stringify(["end", [], false])),
            Stream.fail(new AppProcess.AppProcessError({ command: "engine", exitCode: 1 })),
          )
        return Stream.make(JSON.stringify(["row", "Sheet!A1", "complete"]), JSON.stringify(["end", [], false]))
      }
      const engine = { ...proc, runStream }
      const failure = yield* Documents.extract(engine, files, file, "incomplete.xlsx").pipe(Effect.flip)
      expect(failure.message).toContain("incomplete or invalid stream")
      yield* Documents.extract(engine, files, file, "incomplete.xlsx").pipe(Effect.flip)
      expect((yield* Documents.extract(engine, files, file, "incomplete.xlsx")).lines).toEqual([
        ["Sheet!A1", "complete"],
      ])
      expect(attempts).toBe(3)
    }),
  ),
)

it.live("starts an Office read at its source location", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const proc = yield* AppProcess.Service
      const files = Environment.makeFiles(Environment.makeMemoryDriver())
      const file = AbsolutePath.make("/location.xlsx")
      yield* files.write(file, new TextEncoder().encode("fixture"))
      const runStream: AppProcess.Interface["runStream"] = () =>
        Stream.make(
          JSON.stringify(["row", "Missing FY!A1", "wrong missing sheet"]),
          JSON.stringify(["row", "Sheet!A100!B2", "wrong sheet"]),
          JSON.stringify(["row", "Sheet!2026!A1", "other"]),
          JSON.stringify(["row", "Sheet!A1", "first"]),
          JSON.stringify(["row", "[Hidden row] Sheet!A100", "target"]),
          JSON.stringify(["end", [], false]),
        )
      const doc = yield* Documents.read({ ...proc, runStream }, files, file, "location.xlsx", {
        location: "Sheet!A100",
        limit: 1,
      })
      expect(doc.output.type).toBe("text")
      if (doc.output.type === "text") expect(doc.output.content).toContain("target")
      const sheet = yield* Documents.read({ ...proc, runStream }, files, file, "location.xlsx", {
        location: "Sheet",
        limit: 1,
      })
      if (sheet.output.type !== "text") throw new Error("Expected text")
      expect(sheet.output.content).toContain("first")
      const hidden = yield* Documents.read({ ...proc, runStream }, files, file, "location.xlsx", {
        location: "[Hidden row] Sheet!A100",
      })
      if (hidden.output.type !== "text") throw new Error("Expected text")
      expect(hidden.output.content).toContain("target")
      expect(hidden.output.content).not.toContain("wrong sheet")
      const missingSheet = yield* Documents.read({ ...proc, runStream }, files, file, "location.xlsx", {
        location: "Missing",
        limit: 1,
      }).pipe(Effect.flip)
      expect(missingSheet.message).toContain("No extracted location")
      const deck = AbsolutePath.make("/location.pptx")
      const deckFiles = Environment.makeFiles(Environment.makeMemoryDriver())
      yield* deckFiles.write(deck, new TextEncoder().encode("fixture"))
      const slides: AppProcess.Interface["runStream"] = () =>
        Stream.make(
          JSON.stringify(["row", "Slide 40 (table 1, row 1)", "table marker"]),
          JSON.stringify(["row", "Slide 40", "later shape"]),
          JSON.stringify(["row", "Slide 40 notes", "notes marker"]),
          JSON.stringify(["end", [], false]),
        )
      const slide = yield* Documents.read({ ...proc, runStream: slides }, deckFiles, deck, "location.pptx", {
        location: "Slide 40",
        limit: 1,
      })
      if (slide.output.type !== "text") throw new Error("Expected text")
      expect(slide.output.content).toContain("table marker")
      expect(slide.output.content).not.toContain("later shape")
    }),
  ),
)

it.live("pages compact Office text and returns an honest tail beyond EOF", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const proc = yield* AppProcess.Service
      const files = Environment.makeFiles(Environment.makeMemoryDriver())
      const file = AbsolutePath.make("/pages.docx")
      yield* files.write(file, new TextEncoder().encode("fixture"))
      const runStream: AppProcess.Interface["runStream"] = () =>
        Stream.fromIterable([
          ...Array.from({ length: 150 }, (_, i) => JSON.stringify(["row", `Paragraph ${i + 1}`, `value ${i + 1}`])),
          JSON.stringify(["end", [], false]),
        ])
      const engine = { ...proc, runStream }
      const page = yield* Documents.read(engine, files, file, "pages.docx", { offset: 100, limit: 2 })
      if (page.output.type !== "text") throw new Error("Expected text")
      expect(page.output.offset).toBe(100)
      expect(page.output.next).toBe(102)
      expect(page.output.content).toContain("Paragraph 101: value 101")
      const whole = yield* Documents.read(engine, files, file, "pages.docx", {}).pipe(
        Effect.provideService(Documents.WholeText, true),
      )
      if (whole.output.type !== "text") throw new Error("Expected text")
      expect(whole.output.lineCount).toBe(150)
      expect(whole.output.content).toEndWith("Paragraph 150: value 150")
      const negative = yield* Documents.read(engine, files, file, "pages.docx", { offset: -2, limit: 2 })
      if (negative.output.type !== "text") throw new Error("Expected text")
      expect(negative.output.offset).toBe(149)
      expect(negative.output.content).toContain("Paragraph 150: value 150")
      const tail = yield* Documents.read(engine, files, file, "pages.docx", { offset: 999, limit: 2 })
      if (tail.output.type !== "text") throw new Error("Expected text")
      expect(tail.output.offset).toBe(149)
      expect(tail.output.next).toBeUndefined()
      expect(tail.output.content).toContain("Paragraph 150: value 150")
      const missing = yield* Documents.read(engine, files, file, "pages.docx", { location: "Paragraph 999" }).pipe(
        Effect.flip,
      )
      expect(missing.message).toContain("No extracted location")
    }),
  ),
)

it.live("continues an oversized Office row at its source label", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const proc = yield* AppProcess.Service
      const files = Environment.makeFiles(Environment.makeMemoryDriver())
      const file = AbsolutePath.make("/long-row.docx")
      yield* files.write(file, new TextEncoder().encode("fixture"))
      const runStream: AppProcess.Interface["runStream"] = () =>
        Stream.make(
          JSON.stringify(["row", "Paragraph 1", "é".repeat(60_000) + "ENDMARK"]),
          JSON.stringify(["row", "Paragraph 2", "next"]),
          JSON.stringify(["end", [], false]),
        )
      const engine = { ...proc, runStream }
      const first = yield* Documents.read(engine, files, file, "long-row.docx", {})
      if (first.output.type !== "text") throw new Error("Expected text")
      expect(first.output.next).toBe(2)
      const later = yield* Documents.read(engine, files, file, "long-row.docx", { offset: 3 })
      if (later.output.type !== "text") throw new Error("Expected text")
      expect(later.output.content).toContain("Paragraph 1: ")
      expect(later.output.content).toContain("ENDMARK")
      expect(later.output.content).toContain("Paragraph 2: next")
    }),
  ),
)

it.live("keeps the complete streamed Office text across a restart", () =>
  withEnv({ OPENDILIGENCE_OFFICE_ENGINE: import.meta.path }, () =>
    Effect.gen(function* () {
      const data = (yield* tmpdirScoped()).path
      const proc = yield* AppProcess.Service
      let runs = 0
      const value = "x".repeat(32_000)
      const runStream: AppProcess.Interface["runStream"] = () => {
        runs++
        return Stream.fromIterable([
          ...Array.from({ length: 600 }, (_, i) =>
            JSON.stringify(["row", `Notes!A${i + 1}`, i === 599 ? "LATE_MARKER" : value]),
          ),
          JSON.stringify(["end", [], false]),
        ])
      }
      const open = () =>
        launch(data, ({ files, store }) =>
          Effect.gen(function* () {
            const file = AbsolutePath.make("/large.xlsx")
            yield* files.write(file, new TextEncoder().encode("fixture"))
            const doc = yield* Documents.read(
              { ...proc, runStream },
              files,
              file,
              "large.xlsx",
              { location: "Notes!A600" },
              { store, deal: "atlas" },
            )
            if (doc.output.type !== "text") throw new Error("Expected text")
            expect(doc.output.content).toContain("LATE_MARKER")
            expect(doc.notice ?? "").not.toContain("16 MiB")
          }),
        )
      yield* open()
      yield* open()
      expect(runs).toBe(1)
    }),
  ),
)

it.live("North original is excluded for an Office location read", () =>
  Effect.sync(() => {
    expect(northOriginalAllowed({})).toBe(true)
    expect(northOriginalAllowed({ location: "Slide 40" })).toBe(false)
    expect(northOriginalAllowed({ location: "Notes!A600", limit: 1 })).toBe(false)
  }),
)

office(
  "continues after a wide workbook row and preserves comments",
  () =>
    Effect.gen(function* () {
      const column = (n: number) => {
        let name = ""
        while (n) {
          n--
          name = String.fromCharCode(65 + (n % 26)) + name
          n = Math.floor(n / 26)
        }
        return name
      }
      const cells = Array.from(
        { length: 16_000 },
        (_, i) => `<c r="${column(i + 1)}1" t="inlineStr"><is><t>CELL${i + 1}_${"x".repeat(1400)}</t></is></c>`,
      ).join("")
      const comments = [1, 12_000, 16_000]
        .map((n) => `<comment ref="${column(n)}1" authorId="0"><text><t>COMMENT${n}</t></text></comment>`)
        .join("")
      const doc = yield* extractFile(
        "wide.xlsx",
        workbook(
          [
            [
              "Wide",
              `<row r="1">${cells}</row><row r="2"><c r="A2" t="inlineStr"><is><t>SECOND_ROW_MARKER</t></is></c></row>`,
            ],
          ],
          "",
          "",
          [],
          [
            ["xl/worksheets/_rels/sheet1.xml.rels", links([["comments", "../comments1.xml"]])],
            [
              "xl/comments1.xml",
              `<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>fixture</author></authors><commentList>${comments}</commentList></comments>`,
            ],
          ],
        ),
      )
      expect(doc.lines.length).toBe(16_001)
      expect(doc.lines.at(-1)).toEqual(["Wide!A2", "SECOND_ROW_MARKER"])
      for (const n of [1, 12_000, 16_000]) expect(doc.lines[n - 1]![1]).toContain(`COMMENT${n}`)
      expect(doc.notice ?? "").not.toContain("incomplete")
    }),
  120_000,
)
