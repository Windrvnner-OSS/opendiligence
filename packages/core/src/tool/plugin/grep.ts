import { AppProcess } from "@opencode/util/process"
import { Documents } from "../../diligence/documents.js"
import { SavedText } from "../../diligence/saved-text.js"
import { Inventory } from "../../diligence/inventory.js"
import { DealSearch } from "../../diligence/search.js"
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
import { AbsolutePath, RelativePath } from "../../schema.js"
import { ToolSearch } from "../search.js"

export const name = "grep"

export const Input = Schema.Struct({
  fresh: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Set true when the user asks for the latest or live files or contents; otherwise the prepared inventory may be used.",
  }),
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
    description: `Use case-sensitive matching (default: ${!Diligence.desktop}).`,
  }),
  limit: FileSystem.GrepInput.fields.limit.annotate({
    description: `Maximum number of matching lines to return${Diligence.desktop ? ", shared between the matching files" : ""} (default: ${FileSystem.DEFAULT_SEARCH_LIMIT})`,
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

const show = (match: EncodedOutput[number]) => `  Line ${match.line}${note(match)}: ${match.text}`

// Names no file, because the chat may not read it.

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
    next.push(show(match))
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
    const saved = scoped && Option.getOrThrow(yield* Effect.serviceOption(SavedText.Service))
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service

    const selected = Effect.fn("GrepTool.selected")(function* (
      scope: Diligence.Scope,
      context: Tool.Context,
      input: Ripgrep.GrepInput,
      notes: DealSearch.Note[],
      general: Set<string>,
      files: RelativePath[],
      stamps?: ReadonlyMap<string, string>,
    ) {
      if (!proc || !scoped || !saved) return []
      const onUnreadable = (files: readonly (string | undefined)[]) =>
        Effect.sync(() =>
          files.forEach((file) => (file ? notes.push(DealSearch.unreadable(file)) : general.add(ToolSearch.partial))),
        )
      const options = {
        ...input,
        pattern: DealSearch.pattern(input.pattern, input.literal),
        literal: false,
        caseSensitive: input.caseSensitive ?? false,
        crlf: true,
        limit: Number.POSITIVE_INFINITY,
      }
      const found = new Map<string, DealSearch.Found>()
      // Every file is searched, and each keeps as many matches as it can still show.
      const progress = { searched: 0, share: input.limit, reportedAt: yield* Clock.currentTimeMillis }
      const add = (matches: readonly FileSystem.Match[], counts: ReadonlyMap<string, number>) =>
        Map.groupBy(matches, (match) => match.entry.path).forEach((matches, file) =>
          found.set(file, {
            file,
            matches: matches.slice(0, progress.share),
            count: counts.get(file)!,
          }),
        )
      // Only a search that takes a while says how far it is.
      const advance = Effect.fnUntraced(function* (count: number) {
        progress.searched += count
        const now = yield* Clock.currentTimeMillis
        if (now - progress.reportedAt < 1_000) return
        progress.reportedAt = now
        yield* context.progress({ searched: progress.searched, total: files.length })
      })
      const resolve = (file: string) =>
        scoped(context.sessionID).pipe(
          Effect.flatMap((latest) =>
            Effect.promise(() => Diligence.resolveRead(latest, file, "file").catch(() => undefined)),
          ),
        )
      const changed = (file: string) => {
        if (!notes.some((note) => note.file === file && note.kind === "unread")) notes.push(DealSearch.unreadable(file))
      }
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
          general.add(ToolSearch.unpermitted)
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
        const readable = yield* Effect.filter(
          batch,
          Effect.fnUntraced(function* (file) {
            const source = yield* check(file)
            const reason = source && (yield* Documents.unconverted(options.environment.files, source.absolute))
            notes.push(...DealSearch.coverage(file, reason ? [reason] : []))
            return !!source
          }),
          { concurrency: 16 },
        )
        const counts = new Map<string, number>()
        const matches = yield* ripgrep.grep({
          ...options,
          include: undefined,
          targets: readable.map((file) => "./" + file),
          perFile: progress.share,
          onCount: (file, count) => counts.set(file, count),
          onUnreadable,
        })
        const kept = new Set<string>(yield* Effect.filter(readable, unchanged, { concurrency: 16 }))
        add(
          matches.filter((match) => kept.has(match.entry.path)),
          counts,
        )
      })
      // Emails, archives and pictures are named instead of searched for text that they can't have.
      const searchable = Effect.fnUntraced(function* (file: string) {
        if (Documents.plain(file)) return true
        const source = yield* check(file)
        if (!source) return false
        if (
          yield* Documents.searchable(options.environment.files, source.absolute).pipe(Effect.orElseSucceed(() => true))
        )
          return true
        notes.push({ kind: "type", file })
        return false
      })

      // Extracted documents are searched together, because starting ripgrep for each takes longer than its search.
      // So are the copies of text files.
      const extracted = Effect.fnUntraced(function* (documents: Extracted[]) {
        if (!documents.length) return
        const width = documents[0]!.labels ? Ripgrep.DOCUMENT_PREVIEW_CHARS : Ripgrep.MAX_LINE_CHARS
        // Where each document ends in the text of all.
        const ends = documents.reduce<number[]>(
          (ends, document) => [...ends, (ends.at(-1) ?? 0) + document.values.length],
          [],
        )
        const kept = documents.map(() => 0)
        const matches = yield* ripgrep.grep({
          ...options,
          targets: undefined,
          include: undefined,
          stdin:
            documents.length === 1 ? documents[0]!.values : Buffer.concat(documents.map((document) => document.values)),
          width,
          keep: (offset) => kept[ends.findIndex((end) => offset < end)]!++ < progress.share,
        })
        if (!matches.length) return
        // ripgrep counts lines and bytes over all documents together.
        const end = { line: 0 }
        const parts = documents.map((document, index) => {
          const labels = document.labels
          const start = { line: end.line, offset: ends[index]! - document.values.length }
          end.line += Documents.lineCount(document.values)
          return { ...document, labels, start, cursor: { line: 1, at: 0 } }
        })
        const shown = new Set<string>()
        add(
          matches.map((match) => {
            const part = parts.findLast((part) => part.start.line < match.line)!
            const line = match.line - part.start.line
            const offset = match.offset - part.start.offset
            const entry = FileSystem.Entry.make({ path: part.file, type: "file" })
            if (!part.labels) return { ...match, entry, line, offset }
            if (line < part.cursor.line) {
              part.cursor.line = 1
              part.cursor.at = 0
            }
            while (part.cursor.line < line) {
              part.cursor.at = part.labels.indexOf(10, part.cursor.at) + 1
              part.cursor.line++
            }
            const at = part.cursor.at
            const label = part.labels.toString("utf8", at, part.labels.indexOf(10, at))
            const text = label + note(match, width) + ": " + match.text.trimEnd()
            // Matches in the same row of a workbook show it once.
            const row = `${part.file}:${DealSearch.place(label)}`
            if (!Documents.workbook(part.file) || shown.has(row)) return { ...match, entry, line, offset, text }
            shown.add(row)
            return {
              ...match,
              entry,
              line,
              offset,
              text: text + DealSearch.rowCompact(part.labels, part.values, at, offset),
            }
          }),
          new Map(documents.map((document, index) => [document.file, kept[index]!])),
        )
      })

      // Large files are searched as they come instead of being held together.
      const full = (pending: Extracted[]) =>
        pending.reduce((size, document) => size + document.values.length, 0) >= 16 * 1024 * 1024

      // ripgrep only reads UTF-8 and UTF-16. Text in another encoding is searched here, as `read` shows it. Returns the
      // files that ripgrep can read itself.
      const converted = Effect.fnUntraced(function* (batch: RelativePath[]) {
        const pending: Extracted[] = []
        const rest = yield* Effect.filter(
          batch,
          Effect.fnUntraced(function* (file) {
            const source = yield* check(file)
            const text = source && (yield* Documents.converted(options.environment.files, source.absolute))
            notes.push(...DealSearch.coverage(file, text?.warnings ?? []))
            if (!text?.values) return true
            if (yield* unchanged(file)) {
              if (text.values.length >= 16 * 1024 * 1024) {
                if (pending.length) yield* extracted(pending.splice(0))
                yield* extracted([{ file, values: text.values }])
              } else {
                pending.push({ file, values: text.values })
                if (full(pending)) yield* extracted(pending.splice(0))
              }
            }
            return false
          }),
          { concurrency: 16 },
        )
        yield* extracted(pending)
        return rest
      })

      // A slow drive, such as a share over a VPN, would send its text files again for every search.
      const plain = files.filter((file) => Documents.plain(file) && !stamps?.has(file))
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
      for (let i = 0; i < files.length; i += 64) {
        const batch = files.slice(i, i + 64)
        const saves = (file: string) =>
          Documents.supports(file) || (Documents.plain(file) && (slow || !!stamps?.has(file)))
        const documents = batch.filter(saves)
        const direct = batch.filter((file) => !documents.includes(file))
        yield* texts(yield* converted(yield* Effect.filter(direct, searchable, { concurrency: 16 })))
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
            const observed: { version?: string } = {}
            const owner = Inventory.search(scope)
            const from = {
              store: saved,
              deal: scope.projectId,
              removals: saved.removals(scope.projectId),
              observe: (version: string) => {
                observed.version = version
              },
            }
            const version = stamps?.get(file)
            const canRead = ToolSearch.readable(
              access,
              permission,
              yield* scoped(context.sessionID),
              Permission.invocation(context),
            )
            const absolute = path.resolve(scope.root, file)
            const lookup =
              version && (yield* canRead(file))
                ? Documents.plain(file)
                  ? yield* Documents.preparedCopy(from, AbsolutePath.make(absolute), version).pipe(
                      Effect.map(
                        (copy) => copy && { _tag: "Success" as const, success: { ...copy, labels: undefined } },
                      ),
                    )
                  : yield* Documents.prepared(from, AbsolutePath.make(absolute), file, version).pipe(Effect.result)
                : undefined
            const prepared = lookup && (lookup._tag === "Failure" || lookup.success !== undefined) ? lookup : undefined
            const source = prepared ? undefined : yield* check(file)
            if (!prepared && !source) return yield* advance(1)
            const doc =
              prepared ??
              (yield* Effect.gen(function* () {
                if (Documents.supports(file))
                  return yield* Documents.text(proc, source!.environment.files, source!.absolute, file, from)
                const text = yield* Documents.copy(source!.environment.files, source!.absolute, from)
                return text && { ...text, labels: undefined }
              }).pipe(Effect.result))
            const current = prepared ? yield* canRead(file) : yield* unchanged(file)
            yield* advance(1)
            if (!current) return
            if (
              doc._tag === "Success" &&
              doc.success?.values &&
              observed.version &&
              saved.removals(scope.projectId) === from.removals
            ) {
              const latest = yield* scoped(context.sessionID)
              Inventory.credit(latest, owner, file, observed.version)
            }
            if (doc._tag === "Failure") {
              notes.push({ kind: "unread", file, text: doc.failure.message.replace(`Unreviewed ${file}: `, "") })
              return
            }
            const { labels, values, warnings = [] } = doc.success ?? {}
            if (!values) {
              notes.push(...DealSearch.coverage(file, warnings))
              rest.push(file)
              return
            }
            // Such as a scan. The copy of an empty text file has no labels.
            if (!values.length) {
              const detail = DealSearch.coverage(file, warnings).flatMap((note) =>
                note.kind === "part" ? [note.text] : [],
              )
              if (labels) notes.push({ kind: "unread", file, text: ["No readable text.", ...detail].join(" ") })
              return
            }
            notes.push(...DealSearch.coverage(file, warnings))
            if (values.length >= 16 * 1024 * 1024) {
              if (pending.length) yield* flush(pending.splice(0))
              yield* flush([{ file, labels, values }])
            } else {
              pending.push({ file, labels, values })
              if (full(pending)) yield* flush(pending.splice(0))
            }
          }),
          { concurrency: 16, discard: true },
        )
        yield* flush(pending.toSorted((a, b) => documents.indexOf(a.file) - documents.indexOf(b.file)))
        yield* texts(rest)
        progress.share = DealSearch.share([...found.values()], input.limit)
        found.forEach((item) => found.set(item.file, { ...item, matches: item.matches.slice(0, progress.share) }))
      }
      return files.flatMap((file) => found.get(file) ?? [])
    })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description: scoped
            ? "Search selected text, CSV, PDF, Word, Excel and PowerPoint contents with ripgrep regex or literal text, one line at a time. Archive folders are skipped unless path points into one. Use path or include to narrow. Cite the file and source location in each match. Searches PDF text only. To see more of a PDF match, read its page with pages."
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
              const maximum = input.limit ?? FileSystem.DEFAULT_SEARCH_LIMIT
              const maxBytes = Config.latest(yield* config.entries(), "tool_output")?.max_bytes
              const root = target.absolute
              if (scope) {
                const latest = yield* scoped(context.sessionID)
                const canRead = ToolSearch.readable(access, permission, latest, Permission.invocation(context))
                const selection = yield* ToolSearch.selected(
                  latest,
                  canRead,
                  ripgrep,
                  target.environment,
                  input.path ?? ".",
                  input.include ?? "**/*",
                  true,
                  input.fresh,
                )
                const { general, archives } = selection
                const notes: DealSearch.Note[] = [
                  ...selection.missing.map(DealSearch.unavailable),
                  ...selection.closed.map(DealSearch.unreadable),
                ]
                const found = yield* selected(
                  latest,
                  context,
                  { ...input, environment: target.environment, cwd: root, limit: maximum },
                  notes,
                  general,
                  selection.entries.map((item) => item.path).sort(),
                  "stamps" in selection ? selection.stamps : undefined,
                )
                const visible = yield* Effect.filter(notes, (note) => canRead(note.file))
                if (visible.length !== notes.length) general.add(ToolSearch.unpermitted)
                const current = yield* scoped(context.sessionID)
                if (current.revision !== latest.revision || current.root !== latest.root) return yield* Effect.interrupt
                return {
                  ...DealSearch.render(
                    found.map((item) => ({ ...item, file: path.normalize(item.file) })),
                    maximum,
                    [...general, ...DealSearch.notes(visible, true), ...archives],
                    maxBytes ?? ToolOutput.MAX_BYTES,
                    (match) => show({ ...match, text: match.text.trimEnd() }),
                  ),
                  warning: DealSearch.warning(visible, [...general], archives, input.pattern),
                }
              }
              const type = yield* ToolSearch.pathType(target.environment.files, root, input.path ?? ".")
              const cwd = type === "directory" ? root : path.dirname(root)
              const result = yield* ToolSearch.bounded(maximum, (limit) =>
                ripgrep.grep({
                  environment: target.environment,
                  cwd,
                  file: type === "file" ? path.basename(root) : undefined,
                  include: input.include,
                  pattern: input.pattern,
                  literal: input.literal,
                  caseSensitive: input.caseSensitive,
                  limit,
                }),
              )
              const matches = result.items.map((match) =>
                FileSystem.Match.make({
                  ...match,
                  entry: FileSystem.Entry.make({
                    ...match.entry,
                    path: RelativePath.make(path.relative(location.directory, path.resolve(cwd, match.entry.path))),
                  }),
                }),
              )
              return {
                matches,
                ...render(
                  matches.map((match) => ({
                    ...match,
                    entry: { ...match.entry, path: path.resolve(location.directory, match.entry.path) },
                  })),
                  result.truncated,
                  maxBytes,
                ),
              }
            }).pipe(
              Effect.map((result) => ({
                output: scoped
                  ? result.matches.map((match) => ({ ...match, entry: ToolSearch.nativeEntry(match.entry) }))
                  : result.matches,
                content: result.content,
                metadata: {
                  matches: result.matches.length,
                  truncated: result.truncated,
                  ...("warning" in result && result.warning && { warning: result.warning }),
                },
              })),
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
