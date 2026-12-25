export * as FinancialModelTool from "./financial-model.js"

import { ToolFailure } from "@opencode/ai/effect"
import { CodeMode } from "@opencode/codemode"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import { Database } from "../../database/database.js"
import { Documents } from "../../diligence/documents.js"
import { Rebuilt } from "../../diligence/rebuilt.js"
import { Diligence } from "../../diligence/scope.js"
import { DealSearch } from "../../diligence/search.js"
import { Permission } from "../../permission.js"
import { ToolOutput } from "../../tool-output.js"
import { ReadToolFileSystem } from "../read-filesystem.js"
import { toolFailure } from "../runtime.js"

const name = "financial_model"
const Input = Schema.Struct({
  code: Schema.NonEmptyString.check(Schema.isMaxLength(32_768)),
  source: Schema.optional(Schema.NonEmptyString),
})
const recalculate = "recalculate_workbook"
const Cell = Schema.NonEmptyString.check(Schema.isMaxLength(300))
const Change = Schema.Struct({ cell: Cell, value: Schema.Union([Schema.Finite, Schema.String, Schema.Boolean]) })
const RecalculateInput = Schema.Struct({
  source: Schema.NonEmptyString,
  outputs: Schema.Array(Cell).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
  scenarios: Schema.Array(Schema.Array(Change).check(Schema.isMinLength(1), Schema.isMaxLength(20))).check(
    Schema.isMaxLength(50),
  ),
})
const text = Schema.decodeUnknownEffect(ReadToolFileSystem.TextContent)
const json = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))
const incomplete = () =>
  new ToolFailure({
    message: "Choose a complete input: a document or text file with up to 16 MiB of text.",
  })

// Only the host performs a read. Use this session's real tool snapshot, including its read permissions and limits.
// A document or text file arrives whole.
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
  // The notice of a text file is about its letters. It is still complete.
  const partial = !!notice && Documents.supports(source)
  const approximate = partial || !(/\.(json|csv|tsv)$/i.test(source) || Documents.workbook(source))
  return {
    input,
    warning: DealSearch.passed(file.metadata),
    provenance: approximate || notice ? { source, approximate, partial, ...(notice && { notice }) } : undefined,
  }
})

const Recalculated = Schema.StructWithRest(Schema.Struct({ circular: Schema.Array(Schema.String) }), [
  Schema.Record(Schema.String, Schema.Json),
])
const recalculated = Schema.decodeUnknownEffect(Schema.fromJsonString(Recalculated))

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
    if (!Diligence.desktop) return
    const db = (yield* Database.Service).db
    const permission = yield* Permission.Service
    const start = Effect.fnUntraced(function* (action: string, source: string, call: Tool.Context) {
      const scope = yield* Diligence.check(db, call.sessionID)
      if (call.automation || call.codemode || (!scope.files.length && !scope.folders.length))
        return yield* new ToolFailure({ message: "Choose inputs in Project Settings before modeling." })
      yield* permission.assert({ action, resources: [source], ...Permission.invocation(call) })
    })
    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name,
          options: { codemode: false },
          input: Input,
          description: [
            "Run a read-only financial calculation in OpenCode Code Mode. Write JavaScript using Math, arrays and loops, then return a compact JSON result.",
            "Optional source is a selected relative file. It arrives whole, up to 16 MiB of text. A workbook, PDF, Word or PowerPoint file has one cell, page, paragraph or slide per line. A CSV, JSON or other text file arrives as it is. The program receives input as parsed JSON for .json, otherwise as text. Without source, input is null.",
            "For workbooks (.xlsx, .xlsm, .xltx, .xltm, .xls, .xlsb), numeric cells look like Sheet!A1: 1234.6 [display: 1,235]. Use parseFloat on the value after the cell label. Check units, dates and formula notes.",
            "If you rebuild a workbook's formulas here, also return your results for the unchanged inputs as unchanged, by cell, such as {unchanged: {'Model!B4': 3570}, ...}. The app compares them with the workbook's results and returns warnings. Tell the user about every difference before giving a figure that depends on it.",
            "Estimates are returned as {source, approximate, partial, notice, result}. Label derived figures approximate and report any coverage notice.",
            "To total, compare or check figures across a large workbook or CSV, pass it as source here instead of paging through it with read.",
            "For larger inputs, use a smaller selected input or verified figures. Cite inputs and label assumptions.",
            "Each run starts fresh with no files, imports, tools, shell, credentials or network.",
          ].join(" "),
          execute: (args, call) =>
            Effect.gen(function* () {
              yield* start(name, args.source ?? "inline", call)
              const source = args.source ? yield* data(call, args.source) : undefined
              // Never use the coding agent's tool catalog, extensions or persistent REPL for a deal.
              const result = yield* CodeMode.execute({
                code: checkedCalculation(args.code),
                bindings: { input: source?.input ?? null },
                tools: {},
                extensions: [],
                limits: { timeoutMs: 10_000, maxOutputBytes: ToolOutput.MAX_BYTES, maxToolCalls: 0 },
              })
              if (!result.ok) return yield* new ToolFailure({ message: result.error.message.slice(0, 1000) })
              if (result.value === null)
                return yield* new ToolFailure({
                  message: "No calculation result. Return a finite number or JSON data.",
                })
              const warning =
                args.source && typeof source?.input === "string" && Documents.workbook(args.source)
                  ? Rebuilt.warning(
                      source.input,
                      result.value,
                      // The Office engine's note on a file that it had to calculate.
                      source.provenance?.notice?.includes("the app's own calculation"),
                    )
                  : undefined
              const about =
                source?.provenance || warning
                  ? {
                      ...(warning && { warnings: warning.details }),
                      ...(source?.provenance ?? { source: args.source }),
                    }
                  : undefined
              const content = JSON.stringify(about ? { ...about, result: result.value } : result.value)
              if (result.truncated || Buffer.byteLength(content) > ToolOutput.MAX_BYTES)
                return yield* new ToolFailure({
                  message: "The calculation output was too large. Return fewer results.",
                })
              const left = DealSearch.joined([warning, source?.warning])
              return { content, metadata: left ? { ...source?.provenance, warning: left } : source?.provenance }
            }).pipe(Effect.mapError(toolFailure("Check the selected input and permissions before modeling."))),
        })
        editor.add({
          name: recalculate,
          options: { codemode: false },
          input: RecalculateInput,
          description: [
            "Change inputs of a selected Excel model and recalculate the whole workbook in memory, with its own formulas. Use it for sensitivities and what-if questions on a model instead of rebuilding its logic in financial_model. The file is never changed.",
            "source is a selected relative .xlsx, .xlsm, .xltx or .xltm file. Each scenario lists the cells it changes as Sheet!A1 and starts again from the unchanged model. outputs are the cells or ranges to report, up to 200 filled cells.",
            "Read the model first to find the input and output cells. Give numbers in the cell's own units, percentages as fractions (5% is 0.05) and dates as Excel serial numbers. Put all scenarios in one call. Without scenarios it only checks the model.",
            "The unchanged model is recalculated first and compared with the results Excel saved. An output with a problem has no scenario results: say why, and never estimate them. Report how many formulas matched if any did not, and any note. A null result could not be calculated.",
            "In every answer, state each changed input with its old and new value, and that the figures are the app's recalculation, not Excel's.",
          ].join(" "),
          execute: (args, call) =>
            Effect.gen(function* () {
              if (!/\.(xlsx|xlsm|xltx|xltm)$/i.test(args.source))
                return yield* new ToolFailure({
                  message:
                    "Only .xlsx, .xlsm, .xltx and .xltm workbooks can be recalculated. Save it as .xlsx in Excel first.",
                })
              yield* start(recalculate, args.source, call)
              const file = yield* call.tool
                .call("read", { path: args.source })
                .pipe(
                  Effect.provideService(Documents.Recalculation, [
                    args.scenarios.map((changes) => changes.map((change) => [change.cell, change.value] as const)),
                    args.outputs,
                  ]),
                )
              const result = yield* text(file.output).pipe(Effect.flatMap((page) => recalculated(page.content)))
              const notice = [
                "Recalculated by the app in memory, not by Excel. The file was not changed.",
                /m$/i.test(args.source) && "Macros were not run, so cells they fill keep their saved values.",
                result.circular.length &&
                  "Circular references were solved by repeating the calculation from the saved values. If more than one answer is possible, Excel can settle on another.",
              ]
              const content = JSON.stringify({
                source: args.source,
                notice: notice.filter(Boolean).join(" "),
                ...result,
              })
              if (Buffer.byteLength(content) > ToolOutput.MAX_BYTES)
                return yield* new ToolFailure({
                  message: "The recalculation output was too large. Ask for fewer outputs or scenarios.",
                })
              return { content }
            }).pipe(Effect.mapError(toolFailure("Check the selected workbook and permissions before recalculating."))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
