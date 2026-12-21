export * as Renewal from "./renewal.js"

import { randomUUID } from "node:crypto"
import { Hash } from "@opencode/util/hash"

/**
 * Replaces a North token the deployment no longer accepts. Only the desktop can sign in again, in its own North
 * browser, so Core announces the renewal on the installation (`installation.renewal`) and holds the rejected
 * request until the desktop saves a new token, gives up, or runs out of time.
 */
type State =
  | {
      readonly type: "idle"
      /** The last token whose renewal ended without a new one. Only a message asks for it again. */
      readonly abandoned?: string
    }
  | {
      readonly type: "waiting"
      readonly id: string
      readonly token: string
      readonly done: Promise<boolean>
      readonly finish: (renewed: boolean) => void
    }

// A company sign-in with a second factor takes a while. North requests time out after five minutes.
const limit = 3 * 60 * 1000
let state: State = { type: "idle" }

export const current = () => (state.type === "waiting" ? state.id : undefined)

/** Joins the renewal in progress or starts one. `background` never repeats a renewal that already failed. */
export function begin(key: string, background: boolean) {
  if (state.type === "waiting") return { started: false, done: state.done }
  const token = Hash.sha256(key)
  if (background && state.abandoned === token) return { started: false, done: Promise.resolve(false) }
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => settle(false), limit)
  timer.unref?.()
  state = {
    type: "waiting",
    id: "renewal_" + randomUUID(),
    token,
    done: promise,
    finish: (renewed) => {
      clearTimeout(timer)
      resolve(renewed)
    },
  }
  return { started: true, done: promise }
}

export function settle(renewed: boolean) {
  if (state.type !== "waiting") return
  const waiting = state
  state = { type: "idle", ...(!renewed && { abandoned: waiting.token }) }
  waiting.finish(renewed)
}

/** The user closed the sign-in, or the desktop could not finish it. */
export function cancel(id: string) {
  if (current() !== id) return false
  settle(false)
  return true
}
