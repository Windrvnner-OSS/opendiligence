export * as WorkbookEngine from "./engine.js"

import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { ToolFailure } from "@opencode/ai/effect"
import type { AppProcess } from "@opencode/util/process"
import { DateTime, Effect, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { Workbook } from "./log.js"

// The installed backend trusts only the bundled executable with this digest.
declare const OPENDILIGENCE_WORKBOOK_SHA256: string
const pin = typeof OPENDILIGENCE_WORKBOOK_SHA256 === "string" ? OPENDILIGENCE_WORKBOOK_SHA256 : ""
export const enabled = /^[a-f0-9]{64}$/.test(pin)
export const unavailableMessage =
  "The workbook component is missing or does not match this installation. Reinstall OpenDiligence before editing."
const unavailable = () => new ToolFailure({ message: unavailableMessage })
async function resolve() {
  const file = path.join(
    path.dirname(await realpath(process.execPath)),
    "engines",
    "office",
    process.platform === "darwin" ? "OpenCode Office Engine.app/Contents/MacOS" : "OpenCode Office Engine",
    process.platform === "win32" ? "opencode-workbook.exe" : "opencode-workbook",
  )
  if (!enabled || (await realpath(file)) !== file || !(await stat(file)).isFile()) throw unavailable()
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (hash.digest("hex") !== pin) throw unavailable()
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
  const now = DateTime.setZone(yield* DateTime.now, DateTime.zoneMakeLocal())
  const result = yield* proc
    .run(ChildProcess.make(file, [], { cwd: path.dirname(file), extendEnv: false }), {
      stdin: Buffer.concat([Buffer.from(encode(now, batch) + "\n"), bytes]),
      timeout: "30 seconds",
      maxOutputBytes: 20 << 20,
      maxErrorBytes: 512,
    })
    .pipe(Effect.mapError(unavailable))
  if (result.exitCode || result.stdoutTruncated || !result.stdout.length) {
    const refused = reason(result.stderr.toString())
    if (refused)
      return yield* new ToolFailure({
        message: `${refused}. The workbook is unchanged. Change it in Excel, then inspect it again.`,
      })
    return yield* new ToolFailure({
      message: batch
        ? `The workbook component could not safely apply ${batch.sheet}!${batch.changes
            .slice(0, 8)
            .map((change) => change.cell)
            .join(
              ", ",
            )}${batch.changes.length > 8 ? " and other proposed cells" : ""}. The file is unchanged. Check the target cells and table boundaries in Excel, then inspect the workbook again.`
        : "The workbook component could not complete the inspection. Close the workbook in Excel and confirm the selected file opens before inspecting again.",
    })
  }
  return result.stdout
})
// The refusals that name what is wrong in the workbook.
export const reason = (stderr: string) =>
  /^Error: (Unexpected change in .+|.+ is (?:hidden, merged or linked|outside the log's table or filter\. .+|a formula)|.+ holds an array formula that this save would change|.+ would become #.+)$/u.exec(
    stderr.trim(),
  )?.[1]
// The helper takes and gives dates as days since 1970-01-01. It needs the banker's local time for TODAY().
export const encode = (now: DateTime.Zoned, batch?: Batch) =>
  JSON.stringify(batch ? { ...batch, now: DateTime.toDate(now).getTime() / 86400000 } : null, (_key, v) =>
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
