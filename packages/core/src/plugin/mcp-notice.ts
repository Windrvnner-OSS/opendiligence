export * as McpNoticePlugin from "./mcp-notice.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import { Mcp } from "../mcp/index.js"
import { Session } from "../session.js"

// The servers a chat was last told about, kept with the message that said so.
const decode = Schema.decodeUnknownOption(Schema.Struct({ mcp: Schema.Record(Schema.String, Schema.String) }))

/** Tells the user and the assistant, once per change, when a message is sent while an enabled server isn't connected. */
export const Plugin = define({
  id: "opencode.mcp.notice",
  effect: Effect.fn(function* (ctx) {
    const mcp = yield* Mcp.Service
    const sessions = yield* Session.Service
    yield* ctx.session.hook("experimental.step", (event) =>
      Effect.gen(function* () {
        if (!event.first) return
        // A server that is starting again after a failure hasn't changed for the user.
        const down = (yield* mcp.servers()).flatMap(({ name, status }) => {
          if (status.status === "needs_auth") return [{ name, state: "sign-in", reason: "you need to sign in" }]
          if (status.status === "pending") return [{ name, state: "down", reason: "it hasn't started yet" }]
          return status.status === "failed" ? [{ name, state: "down", reason: "it couldn't connect" }] : []
        })
        const told = yield* sessions.messages({ sessionID: event.sessionID, type: "synthetic", order: "desc" })
        const last = Option.getOrUndefined(Option.firstSomeOf(told.map((item) => decode(item.metadata))))?.mcp ?? {}
        const added = down.filter((item) => last[item.name] !== item.state)
        const back = Object.keys(last).filter((name) => !down.some((item) => item.name === name))
        if (!added.length && !back.length) return
        const text = added.map((item) => `Tools of "${item.name}" aren't available: ${item.reason}.`).join(" ")
        event.messages.push({
          text: [text, ...back.map((name) => `The notice about "${name}" no longer applies.`)].filter(Boolean).join(" "),
          ...(text ? { description: `${text} See Settings > Extensions.` } : {}),
          metadata: { mcp: Object.fromEntries(down.map((item) => [item.name, item.state])) },
        })
      }).pipe(Effect.orDie),
    )
  }),
})
