export * as SettingsFile from "./settings-file.js"

import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"

/** Replaces the file in one step, so a full disk or a crash can't leave half of it. */
export const save = Effect.fn("SettingsFile.save")(function* (fs: FSUtil.Interface, file: string, text: string) {
  // A rename would also replace a file that the user made read-only.
  if (yield* fs.exists(file)) yield* fs.access(file, { writable: true })
  const temporary = `${file}.${crypto.randomUUID()}.tmp`
  yield* fs.writeWithDirs(temporary, text).pipe(
    Effect.andThen(fs.rename(temporary, file)),
    Effect.onError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
  )
})

/** Why the file wasn't saved, for the user. */
export function reason(error: FSUtil.Error) {
  const cause = error._tag === "PlatformError" ? error.reason.cause : error.cause
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined
  if (code === "ENOSPC" || code === "EDQUOT") return "The disk is full."
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "The settings file or its folder is read-only."
  return typeof code === "string"
    ? `The settings file could not be written (${code}).`
    : "The settings file could not be written."
}
