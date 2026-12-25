export * as WorkbookEngine from "./engine.js"

import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import type { AppProcess } from "@opencode/util/process"
import { Effect, Schema } from "effect"
import { PlatformError } from "effect/PlatformError"
import { ChildProcess } from "effect/process"
import { Ole } from "../ole.js"
import { Workbook } from "./log.js"

// Set when the installed backend is packaged with the workbook helper.
declare const OPENDILIGENCE_WORKBOOK_SHA256: string
export const enabled = typeof OPENDILIGENCE_WORKBOOK_SHA256 === "string" && OPENDILIGENCE_WORKBOOK_SHA256 !== ""
export const unavailableMessage = "The workbook component is missing. Reinstall OpenDiligence before editing."
const unavailable = () => new ToolFailure({ message: unavailableMessage })
const refusal = (reason: string) =>
  new ToolFailure({
    message: `${reason}. The workbook is unchanged. If you change it in Excel, inspect it again.`,
  })
const large =
  "This workbook is too large for the app. In Excel, delete the rows and columns that aren't used, or move the log to a separate workbook"
const stopped = () => new ToolFailure({ message: "The workbook component stopped unexpectedly. Try again." })
const slow = () =>
  new ToolFailure({
    message:
      "Reading the workbook took too long. Try again. If this keeps happening, the workbook may be too large for the app.",
  })
async function resolve() {
  const file = path.join(
    path.dirname(await realpath(process.execPath)),
    "engines",
    "office",
    process.platform === "darwin" ? "OpenCode Office Engine.app/Contents/MacOS" : "OpenCode Office Engine",
    process.platform === "win32" ? "opencode-workbook.exe" : "opencode-workbook",
  )
  if (!enabled || !(await stat(file)).isFile()) throw unavailable()
  return file
}
export const checkAvailable = () => Effect.tryPromise({ try: resolve, catch: unavailable }).pipe(Effect.asVoid)
export type Batch = ReturnType<typeof Workbook.prepare> & { sheet: string }
export const run = Effect.fn("WorkbookEngine.run")(function* (
  proc: AppProcess.Interface,
  bytes: Buffer,
  batch?: Batch,
) {
  const file = yield* Effect.tryPromise({ try: resolve, catch: unavailable })
  // The helper gives one error for everything it can't open.
  if (Ole.locked(bytes))
    return yield* new ToolFailure({
      message: "The workbook is password protected. Remove the password in Excel, then try again.",
    })
  if (Ole.is(bytes))
    return yield* new ToolFailure({
      message: "The workbook is in the old .xls format. In Excel, save it as an .xlsx file, then choose that file.",
    })
  const result = yield* proc
    .run(ChildProcess.make(file, [], { cwd: path.dirname(file), extendEnv: false }), {
      stdin: Buffer.concat([Buffer.from(encode(batch) + "\n"), bytes]),
      maxOutputBytes: 20 << 20,
      maxErrorBytes: 512,
    })
    .pipe(
      Effect.mapError((error) =>
        error.cause instanceof PlatformError &&
        (error.cause.reason._tag === "NotFound" || error.cause.reason._tag === "PermissionDenied")
          ? unavailable()
          : stopped(),
      ),
      Effect.timeoutOrElse({ duration: "60 seconds", orElse: () => Effect.fail(slow()) }),
    )
  if (result.exitCode || result.stdoutTruncated || !result.stdout.length) {
    const refused = result.stdoutTruncated ? large : reason(result.stderr.toString())
    if (refused) return yield* refusal(refused)
    // The helper exits with 1 when it refuses a file. A crash gives 101, or a much larger code on Windows.
    if (result.exitCode > 100) return yield* stopped()
    return yield* new ToolFailure({
      message: batch
        ? "The app couldn't make this change. The workbook is unchanged. Inspect it again, or make the change in Excel."
        : "The workbook couldn't be read. It may be damaged. Open it in Excel, save a new copy and try again.",
    })
  }
  return result.stdout
})
// The helper marks the refusals that are meant for the banker.
export const reason = (stderr: string) => /^Error: Refused: (.+)$/su.exec(stderr.trim())?.[1]
// The helper takes and gives dates as days since 1970-01-01.
export const encode = (batch?: Batch) =>
  JSON.stringify(batch ? { ...batch, notes: undefined } : null, (_key, v) =>
    typeof v?.date === "string" ? { days: Date.parse(v.date) / 86400000 } : v,
  )
const decode = Schema.decodeUnknownSync(Schema.Array(Workbook.Sheet))
export function sheets(data: Buffer) {
  return decode(
    JSON.parse(data.toString("utf8"), (_key, v) =>
      v && typeof v.days === "number" ? new Date(v.days * 86400000).toISOString().slice(0, 10) : v,
    ),
  )
}
