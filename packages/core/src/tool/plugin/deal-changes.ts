export * as DealChangesTool from "./deal-changes.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import path from "node:path"
import { Database } from "../../database/database.js"
import { leftOut } from "../../diligence/archive.js"
import { DealChanges } from "../../diligence/changes.js"
import { Diligence } from "../../diligence/scope.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Location } from "../../location.js"
import { Permission } from "../../permission.js"
import { NonNegativeInt } from "../../schema.js"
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
    const refresh = yield* DealChanges.track(location.project)
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description:
            "Only when asked for changes, list the last locally observed change per path since tracking began. Times are observations, including offline changes detected on reopening. Use next as offset for another page. Newly accessible files may predate access. Verify revisions by reading current evidence. Tell the user what the notes say.",
          input: Schema.Struct({ offset: Schema.optional(NonNegativeInt) }),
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
              const checked = yield* refresh
              // Decided from the path alone, so it also works for files that are missing and for links.
              const readable = Effect.fnUntraced(function* (file: string) {
                const absolute = path.resolve(scope.root, file)
                const source = yield* access.resolve({ path: absolute })
                if (
                  source.environment.id !== Environment.localID ||
                  source.absolute !== absolute ||
                  source.externalDirectory
                )
                  return false
                return yield* permission.allows({ action: "read", resources: [source.resource], ...requester })
              })
              const entries = checked.entries.filter((entry) => entry.change).sort((a, b) => b.at - a.at)
              const offset = input.offset ?? 0
              const page = entries.slice(offset, offset + 100)
              const changes = (yield* Effect.filter(page, (item) => readable(item.path))).map((item) => ({
                path: item.path,
                change: item.change,
                observedAt: new Date(item.at).toISOString(),
              }))
              const unread = yield* Effect.filter(checked.unread, readable)
              const links = yield* Effect.filter(checked.links, readable)
              const next = offset + page.length
              const archives = leftOut(
                yield* Effect.promise((signal) => DealChanges.count(scope, checked.archives, signal)),
              )
              const first = (at: string) => `This deal was first checked ${at}. What changed before then isn't known.`
              const since = checked.since === undefined ? undefined : new Date(checked.since)
              const left = [
                ...(unread.length
                  ? [`Not checked, because they are missing or can't be read: ${unread.join(", ")}.`]
                  : []),
                ...ToolSearch.linked(links),
                ...archives,
              ]
              // The user reads the time on their own clock.
              const details = [
                ...(since
                  ? [first(`on ${since.toLocaleString("en-GB", { dateStyle: "long", timeStyle: "short" })}`)]
                  : []),
                ...left,
              ]
              const summary =
                unread.length || links.length
                  ? "Some files not checked"
                  : archives.length
                    ? "Archive folders not checked"
                    : undefined
              return {
                content: JSON.stringify({
                  notes: [...(since ? [first(`at ${since.toISOString()}`)] : []), ...left],
                  changes,
                  next: next < entries.length ? next : undefined,
                }),
                metadata: details.length
                  ? {
                      // Every check says since when changes are known, so that alone is a minor note.
                      warning: summary
                        ? { summary, details }
                        : { summary: "Earlier changes not known", details, minor: true },
                    }
                  : undefined,
              }
            }).pipe(Effect.mapError(toolFailure("Could not list changes for this deal."))),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
