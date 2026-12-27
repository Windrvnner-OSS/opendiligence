export * as DealChangesTool from "./deal-changes.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect } from "effect"
import { Database } from "../../database/database.js"
import { leftOut } from "../../diligence/archive.js"
import { DealChanges } from "../../diligence/changes.js"
import { Diligence } from "../../diligence/scope.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { toolFailure } from "../runtime.js"
import { ToolSearch } from "../search.js"

const name = "deal_changes"

export const Plugin = {
  id: "opencode.tool.deal_changes",
  effect: Effect.fn("DealChangesTool.Plugin")(function* (ctx: Context) {
    if (!Diligence.desktop) return
    const location = yield* Location.Service
    const environment = yield* Environment.Service
    if (location.workspaceID || environment.id !== Environment.localID || location.project.id.startsWith("scratch-"))
      return
    const db = (yield* Database.Service).db
    const permission = yield* Permission.Service
    const access = yield* FileAccess.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description:
            "List up to 100 current files for deal-wide questions, newest first. Use date created (default) for arrivals on this drive or modified for revisions. Filter by local YYYY-MM-DD dates, since inclusive and before exclusive. Drive dates do not establish upload or first access. Report omissions.",
          input: DealChanges.Input,
          execute: (input, call) =>
            Effect.gen(function* () {
              const scope = yield* Diligence.check(db, call.sessionID)
              if (
                call.automation ||
                call.codemode ||
                location.project.id !== scope.projectId ||
                location.project.directory !== scope.root
              )
                return yield* new ToolFailure({ message: "Only the current deal is available on request." })
              const requester = Permission.invocation(call)
              yield* permission.assert({ action: name, resources: ["*"], ...requester })
              if (input.since && input.before && input.since >= input.before)
                return yield* new ToolFailure({ message: "Use a before date later than since." })
              const checked = yield* DealChanges.scan(scope)
              const readable = ToolSearch.readable(access, permission, scope, requester)
              const entries = yield* Effect.filter(checked.entries, (item) => readable(item.path))
              const missing = yield* Effect.filter(checked.missing, readable)
              const unread = yield* Effect.filter(checked.unread, readable)
              const links = yield* Effect.filter(checked.links, readable)
              const archives = yield* Effect.filter(checked.archives, readable)
              const latest = yield* Diligence.check(db, call.sessionID)
              if (latest.revision !== scope.revision || latest.root !== scope.root) return yield* Effect.interrupt
              const recent = DealChanges.recent(entries, input)
              const restricted =
                entries.length + unread.length + links.length + archives.length + missing.length <
                checked.entries.length +
                  checked.unread.length +
                  checked.links.length +
                  checked.archives.length +
                  checked.missing.length
              const notes = [
                ...recent.notes,
                ...(restricted ? [ToolSearch.unpermitted] : []),
                ...missing.map(ToolSearch.unavailable),
                ...unread.map(ToolSearch.unreadable),
                ...ToolSearch.linked(links),
                ...leftOut(archives),
              ]
              const summary =
                restricted || missing.length || unread.length || links.length
                  ? "Some files not checked"
                  : recent.truncated
                    ? "Recent file list shortened"
                    : recent.notes.length
                      ? "Some dates unknown"
                      : "Archive folders not checked"
              return {
                content: JSON.stringify({ ...recent, notes }),
                metadata: {
                  truncated: recent.truncated,
                  ...(notes.length && { warning: { summary, details: notes } }),
                },
              }
            }).pipe(Effect.mapError(toolFailure("Could not list recent files for this deal."))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
