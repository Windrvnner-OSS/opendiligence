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

it.live("checks physical text and Slack lines on every click and skips the reader's past-EOF tail", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/Slack.txt")
    yield* files.write(file, new TextEncoder().encode("one\r\n\r\nthree\r\n"))
    expect(yield* Documents.locate(proc, files, file, "L2")).toBe(true)
    expect(yield* Documents.locate(proc, files, file, "L3")).toBe(true)
    expect(yield* Documents.locate(proc, files, file, "L4")).toBe(false)
    expect(yield* Documents.locate(proc, files, file, "L0")).toBe(false)
    yield* files.write(file, new TextEncoder().encode("one"))
    expect(yield* Documents.locate(proc, files, file, "L3")).toBe(false)
    expect(yield* Documents.locate(proc, files, file, "L1")).toBe(true)
  }),
)

it.live("checks PDF page numbers against the current PDF, independent of extraction lines", () =>
  Effect.gen(function* () {
    const proc = yield* AppProcess.Service
    const files = Environment.makeFiles(Environment.makeMemoryDriver())
    const file = AbsolutePath.make("/Memo.pdf")
    yield* files.write(file, longPdf())
    expect(yield* Documents.locate(proc, files, file, "Page 1")).toBe(true)
    expect(yield* Documents.locate(proc, files, file, "Page 2")).toBe(false)
    expect(yield* Documents.locate(proc, files, file, "L1")).toBe(false)
    yield* files.write(file, new TextEncoder().encode("Unreadable"))
    expect(yield* Documents.locate(proc, files, file, "Page 1")).toBe(false)
  }),
)
