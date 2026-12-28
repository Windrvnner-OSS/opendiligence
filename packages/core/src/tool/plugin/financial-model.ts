export * as FinancialModelTool from "./financial-model.js"

import path from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import { CodeMode } from "@opencode/codemode"
import type { Context } from "@opencode/plugin/effect/plugin"
import { comparablePathKey } from "@opencode/util/path"
import { Project } from "@opencode/schema/project"
import type { Tool } from "@opencode/schema/tool"
import { Effect, Schema, Stream } from "effect"
import { Bus } from "../../bus.js"
import { SessionEvent } from "../../session/event.js"
import { Database } from "../../database/database.js"
import { Calc } from "../../diligence/calc.js"
import { Documents } from "../../diligence/documents.js"
import { Diligence } from "../../diligence/scope.js"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { KV } from "../../kv.js"
import { Permission } from "../../permission.js"
import { ToolOutput } from "../../tool-output.js"
import { ReadToolFileSystem } from "../read-filesystem.js"
import { toolFailure } from "../runtime.js"

const name = "calculator"
const Input = Schema.Struct({
  code: Schema.NonEmptyString.check(Schema.isMaxLength(32_768)),
  source: Schema.optional(Schema.NonEmptyString),
})
const recalculate = "financial_model"
const Cell = Schema.NonEmptyString.check(Schema.isMaxLength(300))
const Literal = Schema.Union([Schema.Finite, Schema.String, Schema.Boolean])
const Change = Schema.Struct({ cell: Cell, value: Literal })
const edits = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ cell: Cell, to: Literal })))
const Changes = Schema.Array(Change).check(Schema.isMinLength(1))
const RecalculateInput = Schema.Struct({
  source: Schema.NonEmptyString,
  action: Schema.optional(Schema.Literals(["open", "read", "set", "reset", "close"])),
  outputs: Schema.optional(Schema.Array(Cell)),
  continuation: Schema.optional(Schema.NonEmptyString),
  changes: Schema.optional(Changes),
  scenarios: Schema.optional(Schema.Array(Changes)),
})
const State = Schema.Struct({
  source: Schema.String,
  revision: Schema.String,
  digest: Schema.String,
  changes: Schema.Array(Change),
})
const modelLock = KeyedMutex.makeUnsafe<string>()
const pairs = (changes: readonly (typeof Change.Type)[]) => changes.map((c) => [c.cell, c.value] as const)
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
    warning: file.metadata?.warning,
    provenance: approximate || notice ? { source, approximate, partial, ...(notice && { notice }) } : undefined,
  }
})

const Recalculated = Schema.StructWithRest(Schema.Struct({ digest: Schema.String }), [
  Schema.Record(Schema.String, Schema.Json),
])
const recalculated = Schema.decodeUnknownEffect(Schema.fromJsonString(Recalculated))

// Large responses are fragments of the same JSON result. Neither volatile workbooks nor edits
// can be replayed to reconstruct the next page. Reserve room for JSON escaping the fragment.
function page(content: string, id: string, offset = 0) {
  const remaining = content.slice(offset)
  const overhead = JSON.stringify({ fragment: "", next: id + ":" + content.length })
  const budget = Math.floor((ToolOutput.MAX_BYTES - Buffer.byteLength(overhead)) / 2)
  const length = new TextEncoder().encodeInto(remaining, new Uint8Array(budget)).read
  return JSON.stringify({
    fragment: remaining.slice(0, length),
    next: length < remaining.length ? id + ":" + (offset + length) : undefined,
  })
}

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
    const kv = yield* KV.Service
    const manager = yield* Calc.make
    const results = new Map<string, { owner: string; digest: string; content: string }>()
    yield* Effect.addFinalizer(() => Effect.sync(() => results.clear()))
    const bus = yield* Bus.Service
    yield* bus.subscribe(Project.Event.Updated).pipe(
      Stream.runForEach(({ data }) =>
        data.selection ? manager.revoke(data.id, data.selection.revision) : Effect.void,
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* bus.subscribe(SessionEvent.Deleted).pipe(
      Stream.runForEach(({ data }) => manager.close("calc.session." + data.sessionID)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const start = Effect.fnUntraced(function* (action: string, source: string | undefined, call: Tool.Context) {
      const scope = yield* Diligence.check(db, call.sessionID)
      if (call.automation || call.codemode || (source !== undefined && !scope.files.length && !scope.folders.length))
        return yield* new ToolFailure({ message: "Choose inputs in Project Settings before modeling a file." })
      yield* permission.assert({ action, resources: [source ?? "inline"], ...Permission.invocation(call) })
      return scope
    })
    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name,
          options: { codemode: false },
          input: Input,
          description: [
            "Calculate from numbers in the conversation or a selected input. No file is needed for chat figures. Write JavaScript using Math, arrays and loops, then return a compact JSON result.",
            "Optional source is a selected relative file. It arrives whole, up to 16 MiB of text. A workbook, PDF, Word or PowerPoint file has one cell, page, paragraph or slide per line. A CSV, JSON or other text file arrives as it is. The program receives input as parsed JSON for .json, otherwise as text. Without source, input is null.",
            "For workbooks (.xlsx, .xlsm, .xltx, .xltm, .xls, .xlsb), numeric cells look like Sheet!A1: 1234.6 [display: 1,235]. Use parseFloat on the value after the cell label. Check units, dates and formula notes.",
            "Estimates are returned as {source, approximate, partial, notice, result}. Label derived figures approximate and report any coverage notice.",
            "To total, compare or check figures across a large workbook or CSV, pass it as source here instead of paging through it with read.",
            "For larger inputs, use a smaller selected input or verified figures. Cite inputs and label assumptions.",
            "Each run starts fresh with no files, imports, tools, shell, credentials or network.",
          ].join(" "),
          execute: (args, call) =>
            Effect.gen(function* () {
              yield* start(name, args.source, call)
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
              const content = JSON.stringify(
                source?.provenance ? { ...source.provenance, result: result.value } : result.value,
              )
              if (result.truncated || Buffer.byteLength(content) > ToolOutput.MAX_BYTES)
                return yield* new ToolFailure({
                  message: "The calculation output was too large. Return fewer results.",
                })
              return {
                content,
                metadata: { ...source?.provenance, ...(source?.warning !== undefined && { warning: source.warning }) },
              }
            }).pipe(Effect.mapError(toolFailure("Check the selected input and permissions before modeling."))),
        })
        editor.add({
          name: recalculate,
          options: { codemode: false },
          input: RecalculateInput,
          description: [
            "Work on private copies of selected Excel models with local LibreOffice Calc. The original is never modified.",
            "source is a selected relative .xlsx, .xlsm, .xltx or .xltm. Open or read with outputs like Sheet!A1 or Sheet!A1:C5 to see values and formulas. Omit outputs for a workbook overview.",
            "Use set with changes to recalculate typed assumptions. Use fractions for percentages and Excel serials for dates. Changes persist separately for each workbook in this conversation. Literal text stays text. Disclose replaced formulas. For multi-cell arrays supply the entire array. Reset or close discards only this workbook’s changes.",
            "For independent comparisons pass scenarios instead of changes. Each starts from the unchanged source and leaves the working copy alone. If the response contains a fragment, pass only source and the next token as continuation until complete. Join the fragments in order to read one JSON result.",
            "Check the baseline and model checks. Independently verify outputs marked unverified, including spill-dependent totals. Investigate warnings, saved differences and errors before drawing conclusions. Disclose material issues and uncertainty. A returned number alone does not verify the result. Never treat a failed output as zero. Report assumptions and identify Calc as the engine.",
          ].join(" "),
          execute: (args, call) =>
            Effect.gen(function* () {
              if (!/\.(xlsx|xlsm|xltx|xltm)$/i.test(args.source))
                return yield* new ToolFailure({
                  message:
                    "Only .xlsx, .xlsm, .xltx and .xltm workbooks can be recalculated. Save it as .xlsx in Excel first.",
                })
              const source = path.normalize(args.source)
              const action = args.action ?? (args.changes ? "set" : "read")
              const batch = !!args.scenarios?.length
              if ((action === "set") !== !!args.changes || (batch && action !== "read"))
                return yield* new ToolFailure({ message: "Use set with changes, or pass independent scenarios alone." })
              // Closing discards only this workbook, even after a move or loss of access.
              const scope = yield* start(recalculate, action === "close" ? undefined : source, call)
              const session = "calc.session." + call.sessionID
              const identity = comparablePathKey(path.resolve(scope.root, source))
              const key = session + ":" + identity
              const owner = JSON.stringify([key, scope.revision])
              if (args.continuation) {
                const [id, cursor] = args.continuation.split(":")
                const snapshot = id && results.get(id)
                const offset = Number(cursor)
                if (
                  !snapshot ||
                  snapshot.owner !== owner ||
                  !Number.isSafeInteger(offset) ||
                  offset < 1 ||
                  offset >= snapshot.content.length
                )
                  return yield* new ToolFailure({
                    message: "This calculation page is unavailable. Read the workbook again.",
                  })
                if (action !== "read" || batch || args.outputs)
                  return yield* new ToolFailure({ message: "Pass only source and continuation to read the next page." })
                // The normal nested read still authorizes the source and checks its digest.
                const file = yield* call.tool.call("read", { path: source }).pipe(
                  Effect.provideService(Documents.Recalculation, {
                    scenarios: [],
                    outputs: [],
                    changes: [],
                    expected: snapshot.digest,
                    verifyOnly: true,
                  }),
                )
                yield* text(file.output).pipe(Effect.flatMap((response) => recalculated(response.content)))
                yield* Documents.keep(id)
                return { content: page(snapshot.content, id, offset) }
              }
              if (action === "close") {
                yield* manager.close(session, identity)
                yield* kv.remove(key)
                return { content: JSON.stringify({ closed: true, notice: "Working copy discarded." }) }
              }
              const saved = batch || action === "reset" ? undefined : yield* kv.get(key)
              const current = Schema.is(State)(saved) ? saved : undefined
              if (current && scope.revision !== current.revision)
                return yield* new ToolFailure({
                  message: "File access changed. Reset the working copy before continuing.",
                })
              const file = yield* call.tool.call("read", { path: source }).pipe(
                Effect.provideService(Documents.Recalculation, {
                  scenarios: args.scenarios?.map(pairs) ?? [],
                  outputs: args.outputs ?? [],
                  changes: pairs(args.changes ?? []),
                  progress: call.progress,
                  expected: current?.digest,
                  live: batch
                    ? undefined
                    : {
                        manager,
                        id: session,
                        replay: pairs(current?.changes ?? []),
                        source: identity,
                        project: scope.projectId,
                        revision: scope.revision,
                        reset: action === "reset",
                      },
                }),
              )
              const result = yield* text(file.output).pipe(Effect.flatMap((page) => recalculated(page.content)))
              const content = JSON.stringify({
                warnings: result.warnings,
                ...result,
                digest: undefined,
                source,
                notice: "Calculated locally by LibreOffice Calc. The original file was not changed.",
              })
              // Keep only typed edits. A cold worker replays them against the same authorized source.
              // Commit after the worker and read permissions have both succeeded.
              if (action === "set") {
                const changes = (yield* edits(result.changes)).map((edit) => ({ cell: edit.cell, value: edit.to }))
                yield* db.transaction(
                  () =>
                    Effect.gen(function* () {
                      if ((yield* Diligence.check(db, call.sessionID)).revision !== scope.revision)
                        return yield* new ToolFailure({ message: "File access changed. No assumptions were retained." })
                      yield* kv.set(key, { source, revision: scope.revision, digest: result.digest, changes })
                    }),
                  { behavior: "immediate" },
                )
              }
              if (action === "reset") yield* kv.remove(key)
              if (Buffer.byteLength(content) <= ToolOutput.MAX_BYTES) return { content }
              const id = crypto.randomUUID()
              results.set(id, { owner, digest: result.digest, content })
              yield* Documents.keep(id, {
                size: content.length * 2,
                drop: Effect.sync(() => {
                  results.delete(id)
                }),
              })
              return { content: page(content, id) }
            }).pipe(
              Effect.onError(() => manager.close("calc.session." + call.sessionID)),
              modelLock.withLock(call.sessionID),
              Effect.mapError(toolFailure("Check the selected workbook and permissions before recalculating.")),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}
