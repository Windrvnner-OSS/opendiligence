import { AppProcess } from "@opencode/util/process"
import { Flag } from "../../flag.js"
import { Documents } from "../../diligence/documents.js"
import { SavedText } from "../../diligence/saved-text.js"
import { ignored } from "../../diligence/archive.js"
import { Environment } from "../../environment/index.js"
import { Diligence } from "../../diligence/scope.js"
export * as GrepTool from "./grep.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { Tool } from "@opencode/schema/tool"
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

interface Extracted {
  readonly file: RelativePath
  /** The copy of a text file has none. Its lines are shown as they are. */
  readonly labels?: Buffer
  readonly values: Buffer
}

/** Grep leaf that defaults its filesystem root to the active Location. */
export const Plugin = {
  id: "opencode.tool.grep",
  effect: Effect.fn("GrepTool.Plugin")(function* (ctx: Context) {
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const scoped = yield* Diligence.access
    const proc = scoped && Option.getOrThrow(yield* Effect.serviceOption(AppProcess.Service))
    const flags = scoped && Option.getOrThrow(yield* Effect.serviceOption(Flag.Service))
    const saved = scoped && Option.getOrThrow(yield* Effect.serviceOption(SavedText.Service))
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service

    const selected = Effect.fn("GrepTool.selected")(function* (
      scope: Diligence.Scope,
      context: Tool.Context,
      options: Ripgrep.GrepInput,
      notices: string[],
    ) {
      if (!proc || !scoped || !saved) return []
      const extract = flags?.current().document_readers.enabled
      const onUnreadable = Effect.sync(() => void notices.push(ToolSearch.partial))
      // Enumerate the same selection once. Never grep raw Office archives or PDF streams.
      const entries = yield* ripgrep.glob({
        environment: options.environment,
        cwd: options.cwd,
        targets: options.targets,
        exclude: ignored,
        hidden: true,
        pattern: options.include ?? "**/*",
        limit: Number.POSITIVE_INFINITY,
        onUnreadable,
      })
      // ripgrep lists files in a different order each time, and the first matches are the ones that are shown.
      const files = entries.map((entry) => entry.path).toSorted()
      const hits: FileSystem.Match[] = []
      const progress = { searched: 0, reportedAt: yield* Clock.currentTimeMillis }
      // Only a search that takes a while says how far it is.
      const advance = Effect.fnUntraced(function* (count: number) {
        progress.searched += count
        const now = yield* Clock.currentTimeMillis
        if (now - progress.reportedAt < 1_000) return
        progress.reportedAt = now
        yield* context.progress({ searched: progress.searched, total: files.length })
      })
      const resolve = (file: string) =>
        Effect.promise(() => Diligence.resolveRead(scope, file, "file").catch(() => undefined))
      const changed = (file: string) => notices.push(ToolSearch.unavailable(file))
      const check = Effect.fnUntraced(function* (file: string) {
        const absolute = yield* resolve(file)
        if (!absolute) {
          changed(file)
          return
        }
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
        return source
      })
      // A path can be replaced by a link while it is read or searched. Leave out what came from such a file.
      const unchanged = Effect.fnUntraced(function* (file: string) {
        if (yield* resolve(file)) return true
        changed(file)
        return false
      })

      const texts = Effect.fnUntraced(function* (batch: string[]) {
        const readable = yield* Effect.filter(batch, (file) => check(file).pipe(Effect.map((source) => !!source)), {
          concurrency: 16,
        })
        // When a file changed, search the others again: their matches may have been cut off at the limit.
        for (let checked = readable; checked.length; ) {
          const found = yield* ripgrep.grep({
            ...options,
            include: undefined,
            targets: checked.map((file) => "./" + file),
            limit: options.limit - hits.length,
            onUnreadable,
          })
          const kept = yield* Effect.filter(checked, unchanged, { concurrency: 16 })
          if (kept.length === checked.length) return void hits.push(...found)
          checked = kept
        }
      })

      // Extracted documents are searched together, because starting ripgrep for each takes longer than its search.
      // So are the copies of text files.
      const extracted = Effect.fnUntraced(function* (documents: Extracted[]) {
        if (!documents.length || hits.length >= options.limit) return
        const width = documents[0]!.labels ? Ripgrep.DOCUMENT_PREVIEW_CHARS : Ripgrep.MAX_LINE_CHARS
        const matches = yield* ripgrep.grep({
          ...options,
          targets: undefined,
          include: undefined,
          stdin: Buffer.concat(documents.map((document) => document.values)),
          width,
          limit: options.limit - hits.length,
        })
        if (!matches.length) return
        // ripgrep counts lines and bytes over all documents together.
        const end = { line: 0, offset: 0 }
        const parts = documents.map((document) => {
          const labels = document.labels && Documents.lines(document.labels)
          const start = { ...end }
          end.line += labels?.length ?? Documents.lineCount(document.values)
          end.offset += document.values.length
          return { file: document.file, labels, start }
        })
        hits.push(
          ...matches.map((match) => {
            const part = parts.findLast((part) => part.start.line < match.line)!
            const line = match.line - part.start.line
            return {
              ...match,
              entry: FileSystem.Entry.make({ path: part.file, type: "file" }),
              line,
              offset: match.offset - part.start.offset,
              text: part.labels
                ? part.labels[line - 1]! + note(match, width) + ": " + match.text.trimEnd()
                : match.text,
            }
          }),
        )
      })

      // A slow drive, such as a share over a VPN, would send its text files again for every search.
      const plain = extract ? files.filter(Documents.plain) : []
      const sample = new Set([0, 1, 2, 3, 4].map((part) => plain[Math.floor((part * plain.length) / 5)]))
      const sources = yield* Effect.forEach(
        [...sample].filter((file) => file !== undefined),
        check,
      )
      const slow = yield* Documents.slow(
        options.environment.files,
        sources.flatMap((source) => (source ? [source.absolute] : [])),
      )

      // Search a batch's text files before its documents, which can be slow to read.
      for (let i = 0; i < files.length && hits.length < options.limit; i += 64) {
        yield* scoped(context.sessionID)
        const batch = files.slice(i, i + 64)
        const saves = (file: string) => Documents.supports(file) || (slow && Documents.plain(file))
        const documents = extract ? batch.filter(saves) : []
        const direct = batch.filter((file) => !documents.includes(file))
        yield* texts(direct)
        yield* advance(direct.length)
        const pending: Extracted[] = []
        const rest: string[] = []
        const flush = Effect.fnUntraced(function* (pending: Extracted[]) {
          yield* extracted(pending.filter((document) => !document.labels))
          yield* extracted(pending.filter((document) => document.labels))
        })
        // Reading a file that was read before is quick. Documents limits how many are extracted at once.
        yield* Effect.forEach(
          documents,
          Effect.fnUntraced(function* (file) {
            if (hits.length >= options.limit) return
            yield* scoped(context.sessionID)
            const source = yield* check(file)
            if (!source) return yield* advance(1)
            const from = { store: saved, deal: scope.projectId }
            const doc = yield* Effect.gen(function* () {
              if (Documents.supports(file))
                return yield* Documents.text(proc, source.environment.files, source.absolute, file, from)
              return yield* Documents.copy(source.environment.files, source.absolute, from)
            }).pipe(Effect.result)
            const current = yield* unchanged(file)
            yield* advance(1)
            if (!current) return
            if (doc._tag === "Failure") {
              notices.push(doc.failure.message)
              return
            }
            if (!doc.success) return void rest.push(file)
            if (doc.success.notice) notices.push(doc.success.notice)
            if (!doc.success.values.length) return
            pending.push({ file, ...doc.success })
            // Large workbooks are searched as they come instead of being held together.
            if (pending.reduce((size, document) => size + document.values.length, 0) >= 16 * 1024 * 1024)
              yield* flush(pending.splice(0))
          }),
          { concurrency: 16, discard: true },
        )
        yield* flush(pending.toSorted((a, b) => documents.indexOf(a.file) - documents.indexOf(b.file)))
        if (rest.length && hits.length < options.limit) yield* texts(rest)
      }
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
              const missing: string[] = []
              const targets = scope
                ? yield* Effect.promise(() =>
                    Diligence.searchTargets(scope, input.path ?? ".", input.include, true, missing),
                  )
                : undefined
              const root = target.absolute
              const type = scope
                ? "directory"
                : yield* ToolSearch.pathType(target.environment.files, root, input.path ?? ".")
              const cwd = type === "directory" ? root : path.dirname(root)
              const notices = missing.map(ToolSearch.unavailable)
              const maximum = input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT
              const options = (limit: number) => ({
                environment: target.environment,
                cwd,
                targets,
                file: type === "file" ? path.basename(root) : undefined,
                include: input.include,
                pattern: input.pattern,
                literal: input.literal,
                caseSensitive: input.caseSensitive,
                limit,
              })
              // A deal is searched to the end, however long that takes. The user sees its progress and can stop it.
              const result = scope
                ? yield* ToolSearch.page(maximum, (limit) => selected(scope, context, options(limit), notices))
                : yield* ToolSearch.bounded(maximum, (limit) => ripgrep.grep(options(limit)))
              if (scoped) yield* scoped(context.sessionID)
              return {
                notices,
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
                  content: [...ToolSearch.shown(result.notices), rendered.content].join("\n"),
                  metadata: {
                    matches: result.matches.length,
                    truncated: rendered.truncated,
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
