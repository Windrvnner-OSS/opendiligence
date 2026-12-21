export * as FinancialModelTool from "./financial-model.js"

import { ToolFailure } from "@opencode/ai/effect"
import { CodeMode } from "@opencode/codemode"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import { Database } from "../../database/database.js"
import { Documents } from "../../diligence/documents.js"
import { Diligence } from "../../diligence/scope.js"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"
import { ToolOutput } from "../../tool-output.js"
import { ReadToolFileSystem } from "../read-filesystem.js"
import { toolFailure } from "../runtime.js"

const name = "financial_model"
const Input = Schema.Struct({
  code: Schema.NonEmptyString.check(Schema.isMaxLength(32_768)),
  source: Schema.optional(Schema.NonEmptyString),
})
const text = Schema.decodeUnknownEffect(ReadToolFileSystem.TextContent)
const json = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))
const incomplete = () =>
  new ToolFailure({
    message:
      "Choose a complete input: a document with up to 16 MiB of extracted text, or a text file that fits one read page.",
  })

// Only the host performs a read. Use this session's real tool snapshot, including its read permissions and limits.
// A document arrives whole; a plain text file must still fit one read page.
const data = Effect.fn("FinancialModel.data")(function* (call: Tool.Context, source: string) {
  const file = yield* call.tool
    .call("read", { path: source })
    .pipe(Effect.provideService(Documents.WorkbookNumbers, "full"), Effect.provideService(Documents.WholeText, true))
  const page = yield* text(file.output).pipe(Effect.mapError(incomplete))
  if (file.metadata?.truncated || page.next !== undefined) return yield* incomplete()
  const input = /\.json$/i.test(source)
    ? yield* json(page.content).pipe(
        Effect.mapError(() => new ToolFailure({ message: "The selected source contains invalid JSON." })),
      )
    : page.content
  const notice = typeof file.metadata?.extractionNotice === "string" ? file.metadata.extractionNotice : undefined
  const approximate = !!notice || !(/\.(json|csv|tsv)$/i.test(source) || Documents.workbook(source))
  return {
    input,
    provenance: approximate ? { source, approximate, partial: !!notice, ...(notice && { notice }) } : undefined,
  }
})

// Code Mode's JSON boundary converts NaN and infinities to null. Check the actual serialized
// values inside the same confined run so an explicit null still means missing data.
function checkedCalculation(code: string) {
  return `return JSON.parse(JSON.stringify(await (async () => {
${code}
  })(), (key, value) => {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("Non-finite calculation result. Check the inputs and denominators.")
    return value
  }) ?? "null")`
}

export const Plugin = {
  id: "opencode.tool.financial-model",
  effect: Effect.fn("FinancialModel.Plugin")(function* (ctx: Context) {
    if (!Diligence.desktop || !(yield* Flag.enabled("financial_modeling"))) return
    const db = (yield* Database.Service).db
    const permission = yield* Permission.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          input: Input,
          description: [
            "Run a read-only financial calculation in OpenCode Code Mode. Write JavaScript using Math, arrays and loops, then return a compact JSON result.",
            "Optional source is a selected relative file. A workbook, PDF, Word or PowerPoint file arrives whole, up to 16 MiB of extracted text with one cell, page, paragraph or slide per line. A CSV, JSON or other text file must fit one read page (2,000 lines or 50 KB). The program receives input as parsed JSON for .json, otherwise as text. Without source, input is null.",
            "For workbooks (.xlsx, .xlsm, .xltx, .xltm, .xls, .xlsb), numeric cells look like Sheet!A1: 1234.6 [display: 1,235]. Use parseFloat on the value after the cell label. Check units, dates and formula notes.",
            "Estimates are returned as {source, approximate, partial, notice, result}. Label derived figures approximate and report any coverage notice.",
            "To total, compare or check figures across a large workbook, pass it as source here instead of paging through it with read.",
            "For larger inputs, use a smaller selected input or verified figures. Cite inputs and label assumptions.",
            "Each run starts fresh with no files, imports, tools, shell, credentials or network.",
          ].join(" "),
          execute: (args, call) =>
            Effect.gen(function* () {
              const scope = yield* Diligence.check(db, call.sessionID)
              if (call.automation || call.codemode || (!scope.files.length && !scope.folders.length))
                return yield* new ToolFailure({ message: "Choose inputs in Project Settings before modeling." })
              yield* permission.assert({
                action: name,
                resources: [args.source ?? "inline"],
                ...Permission.invocation(call),
              })
              const source = args.source ? yield* data(call, args.source) : undefined
              if (!(yield* Diligence.isCurrent(db, scope))) return yield* Effect.interrupt
              // Never use the coding agent's tool catalog, extensions or persistent REPL for a deal.
              const result = yield* CodeMode.execute({
                code: checkedCalculation(args.code),
                bindings: { input: source?.input ?? null },
                tools: {},
                extensions: [],
                limits: { timeoutMs: 10_000, maxOutputBytes: ToolOutput.MAX_BYTES, maxToolCalls: 0 },
              })
              if (!(yield* Diligence.isCurrent(db, scope))) return yield* Effect.interrupt
              if (!result.ok) return yield* new ToolFailure({ message: result.error.message.slice(0, 1000) })
              if (result.value === null)
                return yield* new ToolFailure({
                  message: "No calculation result. Return a finite number or JSON data.",
                })
              const content = JSON.stringify(
                source?.provenance ? { ...source.provenance, result: result.value } : result.value,
              )
              if (result.truncated || Buffer.byteLength(content) > ToolOutput.MAX_BYTES)
                return yield* new ToolFailure({
                  message: "The calculation output was too large. Return fewer results.",
                })
              return { content, metadata: source?.provenance }
            }).pipe(Effect.mapError(toolFailure("Check the selected input and permissions before modeling."))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
