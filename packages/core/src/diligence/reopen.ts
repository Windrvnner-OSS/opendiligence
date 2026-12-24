export * as Reopen from "./reopen.js"

import { fileURLToPath } from "node:url"
import { Effect, Option, Schema } from "effect"
import type { Bus } from "../bus.js"
import type { Database } from "../database/database.js"
import { SessionEvent } from "../session/event.js"
import type { SessionInbox } from "../session/inbox.js"
import { SessionPrompt } from "../session/prompt.js"
import type { SessionSchema } from "../session/schema.js"
import type { SessionStore } from "../session/store.js"
import { Diligence } from "./scope.js"

// The app shows a notice on one line, and all of it on hover.
const helper = "A helper agent's work was dropped: a file or folder was removed."
export const helperDropped = { text: helper, description: helper }

/**
 * Moves an idle lead chat to the current selection after a file or folder was removed from its deal. `stopped` says
 * that the removal ended a running turn. Waiting messages stay, except what was read under the old selection.
 */
export const make = (deps: {
  readonly db: Database.Interface["db"]
  readonly bus: Bus.Interface
  readonly inbox: SessionInbox.Interface
  readonly store: SessionStore.Interface
}) =>
  Effect.fn("Reopen.reopen")(function* (sessionID: SessionSchema.ID, stopped = false) {
    yield* deps.inbox.serialized(
      sessionID,
      Effect.gen(function* () {
        if (yield* Diligence.scopeFor(deps.db, sessionID)) return
        const scope = yield* Diligence.scopeFor(deps.db, sessionID, "chat")
        if (!scope) return
        const say = (text: string, description = text) =>
          deps.bus.publish(SessionEvent.Synthetic, { sessionID, text, description })
        if (stopped) yield* say("Stopped: a file or folder was removed. Write again to use the files still selected.")
        for (const item of yield* deps.inbox.list(sessionID)) {
          const report = item.type === "synthetic" && item.payload.metadata?.source === "subagent"
          if (!report && !(item.type === "user" && usesRemoved(scope, item.payload))) continue
          yield* deps.bus.publish(SessionEvent.InboxCancelled, { sessionID, inboxID: item.id })
          if (report) {
            yield* say(helper)
            continue
          }
          const text = "A waiting message was not sent, because it uses a removed file"
          yield* say(text + ".", `${text}: ${item.payload.text}`)
        }
        // A prior turn may have stopped before acknowledging its restart claim.
        yield* deps.store.release(sessionID)
        yield* Diligence.reopen(deps.db, sessionID, scope)
      }),
    )
  })

// Attachments and quotes hold the file's contents. A path in the text is checked when the assistant reads it.
function usesRemoved(scope: Diligence.Scope, message: SessionInbox.UserPayload) {
  const refs = Option.getOrUndefined(Schema.decodeUnknownOption(SessionPrompt.References)(message.metadata ?? {}))
  return [
    ...(message.files ?? []).flatMap((file) => (file.source.type === "uri" ? [fileURLToPath(file.source.uri)] : [])),
    ...(refs?.comments ?? []).flatMap((ref) =>
      "type" in ref && ref.type === "quote" && ref.source ? [ref.source.subject] : [],
    ),
  ].some((file) => !Diligence.selects(scope, file))
}
