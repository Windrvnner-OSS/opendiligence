export * as Documents from "./documents.js"

import path from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import { AppProcess } from "@opencode/util/process"
import { Effect, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { Environment } from "../environment/index.js"
import { Pdf } from "../pdf.js"
import { AbsolutePath } from "../schema.js"
import { ReadToolFileSystem } from "../tool/read-filesystem.js"

const formats = new Set([".xlsx", ".docx", ".pptx", ".pdf", ".csv"])
const unsupported = new Set([".xls", ".xlsb", ".xlsm", ".doc", ".docm", ".ppt", ".pptm"])
export function supports(file: string) {
  const ext = path.extname(file).toLowerCase()
  return formats.has(ext) || unsupported.has(ext)
}

const Row = Schema.Tuple([Schema.String, Schema.String])
const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Tuple([Schema.Array(Row), Schema.Array(Schema.String)])),
)
type Row = typeof Row.Type
type Export = readonly [readonly Row[], readonly string[]]

const office = Effect.fn("Documents.office")(function* (proc: AppProcess.Interface, ext: string, bytes: Uint8Array) {
  const bin = process.env.OPENDILIGENCE_OFFICE_ENGINE
  if (!bin || !path.isAbsolute(bin))
    return yield* new ToolFailure({ message: "Office engine unavailable. Restart the Rune background service after engine installation." })
  // Same local 1900-system serial as Rune's office registry. No filenames or shell commands.
  const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
  const serial = (now - new Date(now).getTimezoneOffset() * 60_000) / 86_400_000 + 25_569
  const result = yield* proc.run(
    ChildProcess.make(bin, ["--extract", ext, String(serial)], { cwd: path.dirname(bin), extendEnv: false }),
    {
      stdin: bytes,
      timeout: "20 seconds",
      maxOutputBytes: 16 * 1024 * 1024,
      maxErrorBytes: 0,
    },
  )
  if (result.exitCode || result.stdoutTruncated)
    return yield* new ToolFailure({ message: "Locked, unreadable or too large for Office extraction." })
  return yield* decode(result.stdout.toString("utf8"))
})

async function pdf(bytes: Uint8Array, signal: AbortSignal): Promise<Export> {
  const { resolvePDFJS } = await import("pdfjs-serverless")
  const { getDocument } = await resolvePDFJS()
  const task = getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    useWorkerFetch: false,
    stopAtErrors: true,
    verbosity: 0,
  })
  try {
    const doc = await task.promise
    const rows: Row[] = []
    const warnings: string[] = []
    let size = 0
    for (let number = 1; number <= doc.numPages; number++) {
      signal.throwIfAborted()
      if (number > 2000 || size >= 8 * 1024 * 1024) {
        warnings.push(`Unreviewed from page ${number} of ${doc.numPages}`)
        break
      }
      const page = await doc.getPage(number)
      const content = await page.getTextContent()
      const text = content.items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? " " : "") : ""))
        .join("")
        .trim()
      const annotations = await page.getAnnotations()
      if (annotations.some((annotation) => annotation.subtype !== "Link"))
        warnings.push(`Unreviewed annotations on page ${number}`)
      page.cleanup()
      if (!text) warnings.push(`No readable text on page ${number}`)
      else {
        rows.push([`Page ${number}`, text])
        size += text.length
      }
    }
    return [rows, warnings]
  } finally {
    await task.destroy()
  }
}

// Keep the original CSV fields, including escaped quotes. Newlines in quoted fields do not start a row.
function csv(bytes: Uint8Array): Export {
  if (bytes.includes(0)) throw new Error("Binary CSV")
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const rows: Row[] = []
  let quoted = false
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (rows.length >= 100_000) return [rows, ["CSV truncated after 100000 rows"]]
    if (text[i] === '"') quoted = !quoted
    if (quoted || (text[i] !== "\n" && text[i] !== "\r")) continue
    rows.push([`Row ${rows.length + 1}`, text.slice(start, i)])
    if (text[i] === "\r" && text[i + 1] === "\n") i++
    start = i + 1
  }
  if (start < text.length && !quoted) rows.push([`Row ${rows.length + 1}`, text.slice(start)])
  return [rows, quoted ? ["Unclosed CSV field, last row omitted"] : []]
}

// Only called after local scope and permissions have been checked. Both tools consume this same snapshot.
export const extract = Effect.fn("Documents.extract")(
  function* (proc: AppProcess.Interface, files: Environment.Files, absolute: AbsolutePath, resource: string) {
    const ext = path.extname(absolute).toLowerCase()
    if (unsupported.has(ext)) return yield* new ToolFailure({ message: "Unsupported Office format." })
    const limit = ReadToolFileSystem.MAX_MEDIA_INGEST_BYTES
    const info = yield* files.stat(absolute)
    if (info.size > limit) return yield* new ToolFailure({ message: "Exceeds 20 MiB ingestion limit." })
    const { bytes } = yield* files.read(absolute, { offset: 0, length: limit + 1 })
    if (bytes.length !== info.size) return yield* new ToolFailure({ message: "Incomplete read." })
    if (ext === ".pdf" && (yield* Effect.try(() => Pdf.needsPassword(bytes))))
      return yield* new ToolFailure({ message: "Password protected PDF." })
    const [rows, warnings] =
      ext === ".pdf"
        ? yield* Effect.tryPromise((signal) => pdf(bytes, signal))
        : ext === ".csv"
          ? yield* Effect.try(() => csv(bytes))
          : yield* office(proc, ext, bytes)
    if (!rows.length) return yield* new ToolFailure({ message: "No readable text." })
    const lines = rows.map(([label, value]) => [label.replace(/[\r\n]/g, " "), value.replace(/[\r\n]+/g, " ")] as const)
    const notice = warnings.length
      ? `Partial review of ${resource}: ${warnings.slice(0, 8).join(", ")}${warnings.length > 8 ? "…" : ""}`
      : undefined
    return { lines, notice }
  },
  (effect, _proc, _files, _absolute, resource) =>
    effect.pipe(
      Effect.mapError(
        (error) =>
          new ToolFailure({
            message: `Unreviewed ${resource}: ${error instanceof ToolFailure ? error.message : "Unreadable or unsupported document."}`,
          }),
      ),
    ),
)

export const read = Effect.fn("Documents.read")(function* (
  proc: AppProcess.Interface,
  files: Environment.Files,
  absolute: AbsolutePath,
  resource: string,
  page: ReadToolFileSystem.PageInput,
) {
  const doc = yield* extract(proc, files, absolute, resource)
  const text = doc.lines.map(([label, value]) => `${label}: ${value}`).join("\n")
  const memory = Environment.makeFiles(Environment.makeMemoryDriver())
  const file = AbsolutePath.make("/document")
  yield* memory.write(file, new TextEncoder().encode(text))
  const output = yield* ReadToolFileSystem.read(memory, file, resource, page)
  return { output, notice: doc.notice }
})
