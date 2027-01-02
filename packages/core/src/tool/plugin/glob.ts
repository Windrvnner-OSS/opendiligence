import { Environment } from "../../environment/index.js"
import { historicalSource } from "../../diligence/archive.js"
import { Diligence } from "../../diligence/scope.js"
export * as GlobTool from "./glob.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import path from "path"
import { toolFailure } from "../runtime.js"
import { ToolSearch } from "../search.js"
import { FileSystem } from "../../filesystem.js"
import { Location } from "../../location.js"
import { FileAccess } from "../../file-access.js"
import { Ripgrep } from "../../ripgrep.js"
import { RelativePath } from "../../schema.js"
import { Permission } from "../../permission.js"

export const name = "glob"

export const Input = Schema.Struct({
  fresh: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Set true when the user asks for the latest or live files or contents; otherwise the prepared inventory may be used.",
  }),
  pattern: FileSystem.GlobInput.fields.pattern.annotate({ description: "Glob pattern to match files against" }),
  path: Schema.optionalKey(RelativePath).annotate({
    description: "Directory to search. Defaults to the current working directory.",
  }),
  hidden: FileSystem.GlobInput.fields.hidden.annotate({
    description: "Include hidden files and directories (default: false).",
  }),
  limit: FileSystem.GlobInput.fields.limit.annotate({
    description: `Maximum number of matching files to return (default: ${FileSystem.DEFAULT_SEARCH_LIMIT})`,
  }),
})

export const Output = Schema.Array(FileSystem.Entry)
type EncodedOutput = typeof Output.Encoded

/** Format raw search results into the concise line-oriented output models expect. */
export const toModelContent = (entries: EncodedOutput, truncated = false) => {
  const lines = entries.length === 0 ? ["No files found"] : entries.map((item) => item.path)
  if (truncated)
    lines.push(
      "",
      `(Results are truncated: showing first ${entries.length} results. Consider using a more specific path or pattern.)`,
    )
  return lines.join("\n")
}

/** Glob leaf that defaults its filesystem root to the active Location. */
export const Plugin = {
  id: "opencode.tool.glob",
  effect: Effect.fn("GlobTool.Plugin")(function* (ctx: Context) {
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const scoped = yield* Diligence.access
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: scoped
            ? 'Search selected paths (set path inside an Archive for historical files) by glob pattern, for example "**/*.txt".'
            : 'Search file paths using a glob pattern (examples: "**/*.ts", "src/**/*.tsx").',
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const searchPath = input.path ?? "."
              const scope = scoped && (yield* scoped(context.sessionID))
              const target = yield* access.resolve({ path: scope?.root ?? input.path ?? ".", kind: "directory" })
              if (scope && (target.environment.id !== Environment.localID || target.absolute !== scope.root))
                return yield* new ToolFailure({ message: "Only selected local files are available." })
              yield* ToolSearch.available(target.environment)
              yield* access.authorizeExternal([target], context)
              yield* permission.assert({
                action: name,
                resources: [input.pattern],
                save: ["*"],
                metadata: {
                  root: searchPath,
                  path: input.path,
                  hidden: input.hidden,
                  limit: input.limit,
                },
                ...Permission.invocation(context),
              })
              const latest = scoped && (yield* scoped(context.sessionID))
              const root = target.absolute
              const limit = input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT
              if (latest && scoped) {
                const canRead = ToolSearch.readable(access, permission, latest, Permission.invocation(context))
                const selected = yield* ToolSearch.selected(
                  latest,
                  canRead,
                  ripgrep,
                  target.environment,
                  searchPath,
                  input.pattern,
                  input.hidden ?? false,
                  input.fresh,
                )
                const current = yield* scoped(context.sessionID)
                if (current.revision !== latest.revision || current.root !== latest.root) return yield* Effect.interrupt
                const notices = [
                  ...selected.general,
                  ...selected.missing.map(ToolSearch.unavailable),
                  ...selected.closed.map(ToolSearch.unreadable),
                ]
                return {
                  notices: [...notices, ...selected.archives],
                  partial: !!notices.length,
                  entries: selected.entries.slice(0, limit).map(ToolSearch.nativeEntry),
                  truncated: selected.entries.length > limit,
                }
              }
              const type = yield* ToolSearch.pathType(target.environment.files, root, searchPath)
              if (type !== "directory")
                return yield* Effect.fail(new ToolFailure({ message: "Search path is not a directory: " + searchPath }))
              const result = yield* ToolSearch.bounded(limit, (limit) =>
                ripgrep.glob({
                  environment: target.environment,
                  cwd: root,
                  pattern: input.pattern,
                  hidden: input.hidden,
                  limit,
                }),
              )
              return {
                notices: [],
                partial: false,
                entries: result.items.map((entry) =>
                  FileSystem.Entry.make({
                    ...entry,
                    path: RelativePath.make(path.relative(location.directory, path.resolve(root, entry.path))),
                  }),
                ),
                truncated: result.truncated,
              }
            }).pipe(
              Effect.map((result) => ({
                output: result.entries,
                content: [
                  ...result.notices,
                  toModelContent(
                    scoped
                      ? result.entries
                      : result.entries.map((entry) => ({
                          ...entry,
                          path: path.resolve(location.directory, entry.path),
                        })),
                    result.truncated,
                  ),
                ].join("\n"),
                metadata: {
                  count: result.entries.length,
                  truncated: result.truncated,
                  ...(result.notices.length && {
                    warning: {
                      summary: result.partial
                        ? "Some files not listed"
                        : result.notices.includes(historicalSource)
                          ? "Historical sources"
                          : "Archive folders not listed",
                      details: result.notices,
                    },
                  }),
                },
              })),
              Effect.mapError((error) =>
                error instanceof Ripgrep.InvalidGlobError
                  ? new ToolFailure({ message: `Invalid glob in pattern ${error.message}` })
                  : toolFailure(`Unable to find files matching ${input.pattern}`)(error),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
