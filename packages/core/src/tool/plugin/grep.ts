import { AppProcess } from "@opencode/util/process"
import { Flag } from "../../flag.js"
import { Documents } from "../../diligence/documents.js"
import { inArchive } from "../../diligence/archive.js"
import { Environment } from "../../environment/index.js"
import { Diligence } from "../../diligence/scope.js"
export * as GrepTool from "./grep.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Clock, Effect, Option, Schema } from "effect"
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
    description: Diligence.desktop
      ? 'Glob pattern to filter selected files, for example "*.txt".'
      : 'Glob pattern to filter files (for example, "*.js" or "*.{ts,tsx}")',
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
const note = (match: EncodedOutput[number], width = Ripgrep.MAX_LINE_CHARS) => {
  const count = match.submatches.length
  if (count < 2 || match.text.length <= width) return ""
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
    const proc = scoped && Option.getOrThrow(yield* Effect.serviceOption(AppProcess.Service))
    const flags = scoped && Option.getOrThrow(yield* Effect.serviceOption(Flag.Service))
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service

    const selected = Effect.fn("GrepTool.selected")(function* (
      scope: Diligence.Scope,
      context: FileAccess.Invocation,
      options: Ripgrep.GrepInput,
      notices: string[],
      limits: string[],
    ) {
      if (!options.targets?.length) return []
      if (!proc || !scoped) return []
      const extract = flags?.current().document_readers.enabled
      // Enumerate the same selection once. Never grep raw Office archives or PDF streams.
      const start = yield* Clock.currentTimeMillis
      const cap = 2000
      const entries = yield* ripgrep.glob({
        environment: options.environment,
        cwd: options.cwd,
        targets: options.targets,
        exclude: inArchive,
        hidden: true,
        pattern: options.include ?? "**/*",
        limit: cap + 1,
      })
      if (entries.length > cap) limits.push("Partial search: first 2000 files only. Narrow path or include.")
      // Explicit rg targets can be replaced by symlinks while another document is being parsed.
      // Recheck at dispatch and discard results if a path was redirected during the search.
      const validate = (paths: string[]) =>
        Effect.tryPromise({
          try: () => Promise.all(paths.map((file) => Diligence.resolveRead(scope, file, "file"))),
          catch: () => new ToolFailure({ message: "Selected files changed during search. Search again." }),
        })
      const check = Effect.fnUntraced(function* (file: string) {
        const absolute = yield* Effect.promise(() => Diligence.resolveRead(scope, file, "file").catch(() => undefined))
        if (!absolute) return
        const source = yield* access.resolve({ path: absolute })
        if (source.environment.id !== Environment.localID || source.absolute !== absolute) return
        const allowed = yield* permission.allows({
          action: "read",
          resources: [source.resource],
          ...Permission.invocation(context),
        })
        if (!allowed) {
          notices.push("Partial search: read permission unavailable for one or more files.")
          return
        }
        return { file, source }
      })
      const files = entries.slice(0, cap)
      const hits: FileSystem.Match[] = []
      const documents: { file: string; source: FileAccess.Target }[] = []
      let searched = 0
      // Leave time for cleanup and the final scope check before ToolSearch's hard deadline. Whatever
      // was found by then is returned, so a slow share gives partial results instead of none.
      const remaining = FileSystem.DEFAULT_SEARCH_TIMEOUT_MS - 5000 - ((yield* Clock.currentTimeMillis) - start)
      const done = yield* Effect.gen(function* () {
        // Check a batch of files at once, since on a share each check waits on the server, and
        // search its text files before checking the next. Text hits come before slow documents.
        for (let i = 0; i < files.length && hits.length < options.limit; i += 64) {
          yield* scoped(context.sessionID)
          const batch = yield* Effect.forEach(files.slice(i, i + 64), (entry) => check(entry.path), {
            concurrency: 16,
          })
          const allowed = batch.filter((entry) => entry !== undefined)
          const targets = allowed
            .filter((entry) => !extract || !Documents.supports(entry.file))
            .map((e) => "./" + e.file)
          documents.push(...allowed.filter((entry) => extract && Documents.supports(entry.file)))
          if (targets.length) {
            yield* validate(targets)
            const found = yield* ripgrep.grep({
              ...options,
              include: undefined,
              targets,
              limit: options.limit - hits.length,
            })
            yield* validate(targets)
            hits.push(...found)
          }
          searched += targets.length
        }
        if (!documents.length || hits.length >= options.limit) return
        // Read several documents at once and keep their matches in selection order.
        const found: FileSystem.Match[][] = []
        yield* Effect.forEach(
          documents,
          ({ file, source }, index) =>
            Effect.gen(function* () {
              if (hits.length + found.flat().length >= options.limit) return
              yield* scoped(context.sessionID)
              yield* validate([file])
              const doc = yield* Documents.extract(proc, source.environment.files, source.absolute, file).pipe(
                Effect.result,
              )
              yield* validate([file])
              searched++
              if (doc._tag === "Failure") {
                notices.push(doc.failure.message)
                return
              }
              if (doc.success.notice) notices.push(doc.success.notice)
              const lines = doc.success.lines
              if (!lines.length) return
              const stdin = new TextEncoder().encode(lines.map((line) => line[1]).join("\n") + "\n")
              const matches = yield* ripgrep.grep({
                ...options,
                targets: undefined,
                include: undefined,
                file,
                stdin,
                limit: options.limit - hits.length,
              })
              found[index] = matches.map((match) => ({
                ...match,
                text:
                  lines[match.line - 1]![0] + note(match, Ripgrep.DOCUMENT_PREVIEW_CHARS) + ": " + match.text.trimEnd(),
              }))
            }),
          { concurrency: 4, discard: true },
        ).pipe(Effect.ensuring(Effect.sync(() => hits.push(...found.flat()))))
      }).pipe(Effect.timeoutOption(Math.max(0, remaining)))
      if (Option.isNone(done))
        limits.push(
          `Partial search: time limit reached after searching ${searched} of ${files.length} files. Narrow path or include.`,
        )
      return hits
    })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: flags?.current().document_readers.enabled
            ? "Search selected text, CSV, PDF, Word, Excel and PowerPoint contents with ripgrep regex or literal text. Use path or include to narrow. Cite the file and source location in each match. Searches PDF text only."
            : scoped
              ? "Search selected files by regular expression or literal text. Narrow by path or include. Returns matching paths, lines and previews."
              : "Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with `path` or `include`. Returns matching file paths, line numbers, and line previews.",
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
              if (scoped) yield* scoped(context.sessionID)
              const targets = scope
                ? yield* Effect.promise(() => Diligence.searchTargets(scope, input.path ?? ".", input.include))
                : undefined
              const root = target.absolute
              const type = scope
                ? "directory"
                : yield* ToolSearch.pathType(target.environment.files, root, input.path ?? ".")
              const cwd = type === "directory" ? root : path.dirname(root)
              const notices: string[] = []
              // Search limits skip whole files. Keep them distinct from individual unreadable documents.
              const limits: string[] = []
              const result = yield* ToolSearch.bounded(input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT, (limit) => {
                const options = {
                  environment: target.environment,
                  cwd,
                  targets,
                  file: type === "file" ? path.basename(root) : undefined,
                  include: input.include,
                  pattern: input.pattern,
                  literal: input.literal,
                  caseSensitive: input.caseSensitive,
                  limit,
                }
                return scope ? selected(scope, context, options, notices, limits) : ripgrep.grep(options)
              })
              if (scoped) yield* scoped(context.sessionID)
              return {
                notices,
                limits,
                matches: result.items.map((match) =>
                  FileSystem.Match.make({
                    ...match,
                    entry: FileSystem.Entry.make({
                      ...match.entry,
                      path: scoped
                        ? match.entry.path
                        : RelativePath.make(path.relative(location.directory, path.resolve(cwd, match.entry.path))),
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
                  content: [
                    ...result.limits,
                    ...new Set(result.notices.slice(0, 10)),
                    ...(result.notices.length > 10 ? ["Additional files unreviewed."] : []),
                    rendered.content,
                  ].join("\n"),
                  metadata: {
                    matches: result.matches.length,
                    truncated: rendered.truncated || result.limits.length > 0,
                  },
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
