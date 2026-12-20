export * as FinancialModelTool from "./financial-model.js"

import { ToolFailure } from "@opencode/ai/effect"
import { CodeMode } from "@opencode/codemode"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import { Database } from "../../database/database.js"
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
const incomplete = () => new ToolFailure({ message: "Choose a complete text input that fits one read page." })

// Only the host performs a read. Use this session's real tool snapshot, including its read permissions and limits.
const data = Effect.fn("FinancialModel.data")(function* (call: Tool.Context, source: string) {
  const file = yield* call.tool.call("read", { path: source })
  const page = yield* text(file.output).pipe(Effect.mapError(incomplete))
  if (file.metadata?.truncated || page.next !== undefined) return yield* incomplete()
  if (!/\.json$/i.test(source)) return page.content
  return yield* json(page.content).pipe(
    Effect.mapError(() => new ToolFailure({ message: "The selected source contains invalid JSON." })),
  )
})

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
            "Optional source is a selected relative file that fits one read page. The program receives input as parsed JSON for .json, otherwise as text. Without source, input is null.",
            "For large files, inspect the needed values with read first and put those values in code. Cite the inputs and label assumptions.",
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
              const input = args.source ? yield* data(call, args.source) : null
              if (!(yield* Diligence.isCurrent(db, scope))) return yield* Effect.interrupt
              // Never use the coding agent's tool catalog, extensions or persistent REPL for a deal.
              const result = yield* CodeMode.execute({
                code: args.code,
                bindings: { input },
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
              const content = JSON.stringify(result.value)
              if (result.truncated || Buffer.byteLength(content) > ToolOutput.MAX_BYTES)
                return yield* new ToolFailure({
                  message: "The calculation output was too large. Return fewer results.",
                })
              return { content }
            }).pipe(Effect.mapError(toolFailure("Check the selected input and permissions before modeling."))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
