import { Search } from "../../diligence/search.js"
import { Environment } from "../../environment/index.js"
import { Diligence } from "../../diligence/scope.js"
export * as GrepTool from "./grep.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import path from "path"
import { Config } from "../../config.js"
import { FileSystem } from "../../filesystem.js"
import { Location } from "../../location.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { Ripgrep } from "../../ripgrep.js"
import { ToolOutput } from "../../tool-output.js"
import { RelativePath } from "../../schema.js"
import { ToolSearch } from "../search.js"

export const name = "grep"

export const Input = Schema.Struct({
  pattern: FileSystem.GrepInput.fields.pattern
    .check(Schema.isMinLength(1, { message: "Pattern must not be empty" }))
    .annotate({
      description: "Regular expression or literal text to match in file contents.",
    }),
  path: Schema.optionalKey(RelativePath).annotate({
    description: "File or directory to search. Defaults to the current working directory.",
  }),
  include: FileSystem.GrepInput.fields.include.annotate({
    description: 'Glob pattern to filter files (for example, "*.js" or "*.{ts,tsx}")',
  }),
  literal: FileSystem.GrepInput.fields.literal.annotate({
    description:
      "Treat `pattern` as exact text instead of a regular expression (default: false). When true, alternation (`|`) and other regex operators are matched literally; omit `literal` for regex searches.",
  }),
  caseSensitive: FileSystem.GrepInput.fields.caseSensitive.annotate({
    description: "Use case-sensitive matching (default: true).",
  }),
  limit: FileSystem.GrepInput.fields.limit.annotate({
    description: `Maximum number of matching lines to return (default: ${FileSystem.DEFAULT_SEARCH_LIMIT})`,
  }),
})

export const Output = Schema.Array(FileSystem.Match)
type EncodedOutput = typeof Output.Encoded

// A line longer than the limit is previewed as a window around its first match, which can hide the others.
const note = (match: EncodedOutput[number]) => {
  const count = match.submatches.length
  if (count < 2 || match.text.length <= Ripgrep.MAX_LINE_CHARS) return ""
  return ` (${count < Ripgrep.MAX_SUBMATCHES ? count : `${count}+`} matches, showing the first)`
}

const notice = (shown: number) =>
  `(Results are truncated: showing first ${shown} results. Consider using a more specific path or pattern.)`

// Shows whole matches up to the tool output byte limit, leaving room for the truncation notice.
const render = (matches: EncodedOutput, truncated: boolean, maxBytes = ToolOutput.MAX_BYTES) => {
  const lines = matches.length === 0 ? ["No matches found"] : [`Found ${matches.length} matches`]
  const budget = maxBytes - Buffer.byteLength(`\n\n${notice(matches.length)}`)
  let bytes = Buffer.byteLength(lines[0]!)
  let current = ""
  let shown = 0
  for (const match of matches) {
    const next = current === match.entry.path ? [] : [...(current ? [""] : []), `${match.entry.path}:`]
    next.push(`  Line ${match.line}${note(match)}: ${match.text}`)
    const size = next.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0)
    if (bytes + size > budget) break
    bytes += size
    lines.push(...next)
    current = match.entry.path
    shown++
  }
  const cut = truncated || shown < matches.length
  if (cut) lines.push("", notice(shown))
  return { content: lines.join("\n"), truncated: cut }
}

/** Format raw search matches into concise model content. */
export const toModelContent = (matches: EncodedOutput, truncated = false) => render(matches, truncated).content

/** Grep leaf that defaults its filesystem root to the active Location. */
export const Plugin = {
  id: "opencode.tool.grep",
  effect: Effect.fn("GrepTool.Plugin")(function* (ctx: Context) {
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const scoped = yield* Diligence.access
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description:
            "Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with `path` or `include`. Returns matching file paths, line numbers, and line previews.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const scope = scoped && (yield* scoped(context.sessionID))
              const target = yield* access.resolve({ path: scope?.root ?? input.path ?? "." })
              if (scope && (target.environment.id !== Environment.localID || target.absolute !== scope.root))
                return yield* new ToolFailure({ message: "Only selected local files are available." })
              yield* ToolSearch.available(target.environment)
              yield* access.authorizeExternal([target], context)
              yield* permission.assert({
                action: name,
                resources: [input.pattern],
                save: ["*"],
                metadata: {
                  root: ".",
                  path: input.path,
                  include: input.include,
                  literal: input.literal,
                  caseSensitive: input.caseSensitive,
                  limit: input.limit,
                },
                ...Permission.invocation(context),
              })
              if (scope && scoped) {
                yield* scoped(context.sessionID)
                const result = yield* ToolSearch.bounded(input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT, (limit) =>
                  Search.grep({ ...input, scope, rg: ripgrep, environment: target.environment, limit }),
                )
                yield* scoped(context.sessionID)
                return {
                  matches: result.items,
                  truncated: result.truncated,
                  maxBytes: Config.latest(yield* config.entries(), "tool_output")?.max_bytes,
                }
              }
              const root = target.absolute
              const type = yield* ToolSearch.pathType(target.environment.files, root, input.path ?? ".")
              const cwd = type === "directory" ? root : path.dirname(root)
              const result = yield* ToolSearch.bounded(input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT, (limit) =>
                ripgrep.grep({
                  environment: target.environment,
                  cwd,
                  pattern: input.pattern,
                  file: type === "file" ? path.basename(root) : undefined,
                  include: input.include,
                  literal: input.literal,
                  caseSensitive: input.caseSensitive,
                  limit,
                }),
              )
              return {
                matches: result.items.map((match) =>
                  FileSystem.Match.make({
                    ...match,
                    entry: FileSystem.Entry.make({
                      ...match.entry,
                      path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, match.entry.path))),
                    }),
                  }),
                ),
                truncated: result.truncated,
                maxBytes: Config.latest(yield* config.entries(), "tool_output")?.max_bytes,
              }
            }).pipe(
              Effect.map((result) => {
                const rendered = render(
                  scoped
                    ? result.matches
                    : result.matches.map((match) => ({
                        ...match,
                        entry: { ...match.entry, path: path.resolve(location.directory, match.entry.path) },
                      })),
                  result.truncated,
                  result.maxBytes,
                )
                return {
                  output: result.matches,
                  content: rendered.content,
                  metadata: { matches: result.matches.length, truncated: rendered.truncated },
                }
              }),
              Effect.mapError((error) => {
                if (error instanceof ToolFailure) return error
                if (error instanceof Ripgrep.InvalidGlobError)
                  return new ToolFailure({ message: `Invalid glob in include ${error.message}` })
                if (error instanceof Ripgrep.InvalidPatternError)
                  return new ToolFailure({ message: `Invalid regex pattern: ${error.message}` })
                return new ToolFailure({ message: `Unable to grep for ${input.pattern}`, error })
              }),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
