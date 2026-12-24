export * as SaveFailure from "./save-failure.js"

import { EffectFlock } from "@opencode/util/effect-flock"
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import { Cause } from "effect"
import { isSqlError } from "effect/sql/SqlError"
import { StorageFailure } from "../database/storage-failure.js"
import { Installation } from "./installation.js"

/** Why a login couldn't be saved. `unchanged` says whether the connection saved before still stands. */
export function explain(error: unknown, unchanged: boolean) {
  const found = reason(error)
  if (found.message === Installation.restore) return new Error(found.message)
  return new Error(
    [found.message, ...(unchanged ? ["Your saved connection was not changed."] : []), found.advice].join(" "),
  )
}

/** The cause, without the login: a failed query's own text lists its parameters. */
export function reason(error: unknown): { message: string; advice: string } {
  if (error instanceof EffectFlock.LockTimeoutError)
    return { message: "Another copy of the app is changing the connection.", advice: "Try again in a moment." }
  if (error instanceof EffectDrizzleQueryError || isSqlError(error)) {
    const storage = StorageFailure.message(Cause.fail(error))
    return {
      message: `${storage ?? "The app's storage refused the login"}.`,
      advice: storage?.includes("another process")
        ? "Try again in a moment."
        : "Check that this computer's disk has free space and can be written to, then try again.",
    }
  }
  if (error instanceof Error && error.cause instanceof Error) return reason(error.cause)
  const message = error instanceof Error ? error.message : ""
  if (message === Installation.restore) return { message, advice: "" }
  return { message: `The login couldn't be saved.${message ? ` (${message})` : ""}`, advice: "Try again." }
}
