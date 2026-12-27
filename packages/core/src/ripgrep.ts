export * as Ripgrep from "./ripgrep.js"

import { Context, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { Entry, Match } from "@opencode/schema/filesystem"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { collectStream, waitForAbort } from "@opencode/util/process"
import { TextBoundary } from "@opencode/util/text-boundary"
import type { Environment } from "./environment/index.js"
import { NonNegativeInt, PositiveInt, RelativePath } from "./schema.js"
import { RipgrepBinary } from "./ripgrep/binary.js"

/**
 * Small core-owned ripgrep execution adapter. It deliberately exposes raw
 * process-oriented rows, not model text or permission behavior. Search maps
 * these rows into filesystem results; leaf tools own
 * presentation and permission prompts.
 */

const ERROR_BYTES = 8 * 1024
// Such as "rg: ./VDR/Tax: Permission denied (os error 13)".
const unreadable = /^(?:rg: )?(.+): [^:]+ \(os error \d+\)\r?$/

/** Takes the files and folders that could not be read. One is undefined where ripgrep doesn't name it. */
type Unreadable = (files: readonly (string | undefined)[]) => Effect.Effect<void>
export const MAX_SUBMATCHES = 100
export const MAX_LINE_CHARS = 2_000
export const DOCUMENT_PREVIEW_CHARS = 320

// rg reports data that is not valid UTF-8 as base64 `bytes` instead of `text`.
const RawData = Schema.Union([Schema.Struct({ text: Schema.String }), Schema.Struct({ bytes: Schema.String })])

const RawMatch = Schema.Struct({
  type: Schema.Literal("match"),
  data: Schema.Struct({
    path: RawData,
    lines: RawData,
    line_number: PositiveInt,
    absolute_offset: NonNegativeInt,
    submatches: Schema.Array(
      Schema.Struct({
        match: RawData,
        start: NonNegativeInt,
        end: NonNegativeInt,
      }),
    ),
  }),
})
// Ends the matches of one file. rg counts all of them, also those that perFile leaves out.
const RawEnd = Schema.Struct({
  type: Schema.Literal("end"),
  data: Schema.Struct({ path: RawData, stats: Schema.Struct({ matched_lines: NonNegativeInt }) }),
})
const decodeJsonRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

const rawText = (data: typeof RawData.Type) =>
  "text" in data ? data.text : Buffer.from(data.bytes, "base64").toString("utf8")

// A long line shows the part around its first match, not its start, which may be far from the match.
const around = (text: string, at: number, width: number) => {
  const start = Math.max(0, Math.min(at - width / 2, text.length - width))
  const rest = TextBoundary.tail(text, text.length - start)
  return (start > 0 ? "..." : "") + TextBoundary.head(rest, width) + (rest.length > width ? "..." : "")
}

// rg reports a match's start as a byte offset into the line, which is also its index when the line is ASCII.
const preview = (data: typeof RawData.Type, match = 0, width = MAX_LINE_CHARS) => {
  if ("text" in data)
    return data.text.length <= width
      ? data.text
      : around(
          data.text,
          Buffer.byteLength(data.text) === data.text.length
            ? match
            : new TextEncoder().encodeInto(data.text, new Uint8Array(match)).read,
          width,
        )
  const bytes = Buffer.from(data.bytes, "base64")
  const text = bytes.toString("utf8")
  return text.length <= width ? text : around(text, bytes.subarray(0, match).toString("utf8").length, width)
}

export class Error extends Schema.TaggedError<Error>()("Ripgrep.Error", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class InvalidGlobError extends Error {}

export class InvalidPatternError extends Schema.TaggedError<InvalidPatternError>()("Ripgrep.InvalidPatternError", {
  pattern: Schema.String,
  message: Schema.String,
}) {}

export interface FindInput {
  readonly environment: Environment.Interface
  readonly cwd: string
  readonly pattern: string
  readonly limit: number
  readonly exclude?: readonly string[]
  readonly hidden?: boolean
  readonly follow?: boolean
  readonly signal?: AbortSignal
  readonly onEntry?: (entry: Entry) => Effect.Effect<void>
}

export interface GlobInput {
  readonly environment: Environment.Interface
  readonly cwd: string
  /** Explicit paths relative to cwd. An empty selection must never fall back to ".". */
  readonly targets?: readonly string[]
  readonly pattern: string
  /** Exact excluded directories relative to cwd. Prune them during native traversal. */
  readonly prune?: readonly string[]
  /** Skip paths before counting results or passing them on to a content search. */
  readonly exclude?: (relative: string) => boolean
  readonly limit: number
  readonly hidden?: boolean
  readonly follow?: boolean
  readonly signal?: AbortSignal
  /** Runs when some files or folders could not be read. The others are still returned. */
  readonly onUnreadable?: Unreadable
}

export interface GrepInput {
  readonly environment: Environment.Interface
  readonly cwd: string
  /** Explicit paths relative to cwd. An empty selection must never fall back to ".". */
  readonly targets?: readonly string[]
  readonly pattern: string
  readonly file?: string
  /** Search extracted text without creating a file or reopening the source. */
  readonly stdin?: Uint8Array
  /** How much of a long line is shown. */
  readonly width?: number
  readonly include?: string
  readonly literal?: boolean
  readonly caseSensitive?: boolean
  /** Lets `$` match before a Windows line end. */
  readonly crlf?: boolean
  /** The most matching lines to return of each file. */
  readonly perFile?: number
  /** Runs after each file with matches, with the number of its matching lines, also those left out. */
  readonly onCount?: (file: string, count: number) => void
  /** Whether to return a match, by the offset of its line. Those left out don't count towards the limit. */
  readonly keep?: (offset: number) => boolean
  readonly limit: number
  readonly signal?: AbortSignal
  /** Runs when some files or folders could not be read. The others are still returned. */
  readonly onUnreadable?: Unreadable
}

export interface Interface {
  readonly find: (input: FindInput) => Effect.Effect<readonly Entry[], Error>
  readonly glob: (input: GlobInput) => Effect.Effect<readonly Entry[], Error>
  readonly grep: (input: GrepInput) => Effect.Effect<readonly Match[], Error | InvalidPatternError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Ripgrep") {}

const failure = (message: string, cause?: unknown) => new Error({ message, cause })

const normalizePath = (value: string, environment: Environment.Interface) => {
  const path = environment.path.sep === "\\" ? value.replaceAll("\\", "/") : value
  return path.replace(/^(?:\.\/)+/u, "").replace(/^\/+/u, "")
}

const isMultiline = (stderr: string) => stderr.includes("is not allowed in a regex")

const isInvalidPattern = (stderr: string) =>
  stderr.includes("regex parse error") || stderr.includes("error parsing regex")

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const binary = yield* RipgrepBinary.Service

    const run = <A>(input: {
      readonly environment: Environment.Interface
      readonly cwd: string
      readonly args: string[]
      readonly stdin?: Uint8Array
      readonly targets?: readonly string[]
      readonly limit: number
      readonly signal?: AbortSignal
      readonly parse: (line: string) => Effect.Effect<A | undefined, Error>
      readonly pattern?: string
      readonly onItem?: (item: A) => Effect.Effect<void>
      readonly onUnreadable?: Unreadable
    }) => {
      if (input.targets?.length === 0) return Effect.succeed<A[]>([])
      const program = Effect.scoped(
        Effect.gen(function* () {
          const command = !input.environment.rg
            ? yield* failure(`Search is not available on ${input.environment.id} yet.`)
            : input.environment.local
              ? yield* binary.filepath
              : yield* input.environment.rg.pipe(
                  Effect.mapError((cause) => failure(`Unable to resolve ripgrep on ${input.environment.id}`, cause)),
                )
          const handle = yield* input.environment.spawner.spawn(
            ChildProcess.make(command, input.args, {
              cwd: input.cwd,
              extendEnv: true,
              stdin: input.stdin ? Stream.make(input.stdin) : "ignore",
            }),
          )
          const stderrFiber = yield* collectStream(handle.stderr, input.onUnreadable ? undefined : ERROR_BYTES).pipe(
            Effect.map((output) => output.buffer.toString("utf8")),
            Effect.forkScoped,
          )
          let observed = 0
          const rows = yield* Stream.decodeText(handle.stdout).pipe(
            Stream.splitLines,
            Stream.filter((line) => line.length > 0),
            Stream.mapEffect(input.parse),
            Stream.filter((row): row is A => row !== undefined),
            Stream.tap((row) => {
              if (!input.onItem || observed++ >= input.limit) return Effect.void
              return input.onItem(row)
            }),
            Stream.take(input.limit + 1),
            Stream.runCollect,
          )
          const truncated = rows.length > input.limit
          if (truncated) return rows.slice(0, input.limit)

          const code = yield* handle.exitCode
          const stderr = yield* Fiber.join(stderrFiber)
          if (code === 2) {
            // rg 13 omits the program name. Ignore-file diagnostics start with a path and line number.
            const prefix = /^(?:rg: )?error parsing glob /.exec(stderr)
            if (prefix) return yield* new InvalidGlobError({ message: stderr.slice(prefix[0].length).trimEnd() })
          }
          if (input.pattern && code === 2 && isMultiline(stderr)) {
            return yield* new InvalidPatternError({
              pattern: input.pattern,
              message: "A search looks at one line at a time. Leave line breaks out of the pattern.",
            })
          }
          if (input.pattern && code === 2 && isInvalidPattern(stderr)) {
            return yield* new InvalidPatternError({ pattern: input.pattern, message: stderr.trim() })
          }
          if (code !== 0 && code !== 1 && code !== 2) {
            return yield* failure(stderr.trim() || `ripgrep failed with code ${code}`)
          }
          if (code === 2 && input.onUnreadable) {
            const files = stderr
              .trim()
              .split("\n")
              .map((line) => unreadable.exec(line)?.[1])
            yield* input.onUnreadable(files.map((file) => file && normalizePath(file, input.environment)))
          }
          return code === 1 ? [] : rows
        }),
      )
      const abortable = input.signal ? program.pipe(Effect.raceFirst(waitForAbort(input.signal))) : program
      return abortable.pipe(
        Effect.mapError((cause) =>
          cause instanceof Error || cause instanceof InvalidPatternError
            ? cause
            : failure("ripgrep execution failed", cause),
        ),
      )
    }

    return Service.of({
      glob: (input) =>
        run<string>({
          targets: input.targets,
          environment: input.environment,
          cwd: input.cwd,
          limit: input.limit,
          signal: input.signal,
          onUnreadable: input.onUnreadable,
          args: [
            "--no-config",
            "--files",
            ...(input.hidden ? ["--hidden"] : []),
            ...(input.follow ? ["--follow"] : []),
            `--glob=${input.pattern}`,
            ...(input.prune ?? []).map((folder) => "--glob=!/" + folder.replace(/[\\*?[\]{}]/g, "\\$&")),
            // Positive globs override rg's hidden-file filter; exclude before applying the result limit.
            ...(input.hidden ? [] : ["--glob=!**/.*"]),
            "--glob=!**/.git/**",
            "--",
            ...(input.targets ?? ["."]),
          ],
          parse: (line) => {
            const relative = normalizePath(line, input.environment)
            return Effect.succeed(input.exclude?.(relative) ? undefined : relative)
          },
        }).pipe(
          Effect.map((result) =>
            result.map((relative) =>
              Entry.make({
                path: RelativePath.make(relative),
                type: "file",
              }),
            ),
          ),
          Effect.catchTag("Ripgrep.InvalidPatternError", (cause) => Effect.fail(failure(cause.message, cause))),
        ),
      find: (input) =>
        run<Entry>({
          environment: input.environment,
          cwd: input.cwd,
          limit: input.limit,
          signal: input.signal,
          args: [
            "--no-config",
            "--files",
            ...(input.hidden ? ["--hidden"] : []),
            ...(input.follow ? ["--follow"] : []),
            ...(input.pattern === "*" ? [] : [`--glob=${input.pattern}`]),
            ...(input.exclude ?? []).map((pattern) => `--glob=!${pattern}`),
            "--glob=!**/.git/**",
            ".",
          ],
          parse: (line) => {
            const relative = normalizePath(line, input.environment)
            return Effect.succeed(
              Entry.make({
                path: RelativePath.make(relative),
                type: "file",
              }),
            )
          },
          onItem: input.onEntry,
        }).pipe(Effect.catchTag("Ripgrep.InvalidPatternError", (cause) => Effect.fail(failure(cause.message, cause)))),
      grep: (input) => {
        // rg reports one file after the other, each between a begin and an end.
        let lines = 0
        return run({
          ...input,
          args: [
            "--no-config",
            "--json",
            "--hidden",
            ...(input.onUnreadable ? [] : ["--no-messages"]),
            ...(input.literal ? ["--fixed-strings"] : []),
            ...(input.caseSensitive === false ? ["--ignore-case"] : []),
            ...(input.crlf ? ["--crlf"] : []),
            ...(input.include ? [`--glob=${input.include}`] : []),
            "--glob=!**/.git/**",
            "--",
            input.pattern,
            ...(input.stdin ? ["-"] : (input.targets ?? [input.file ?? "."])),
          ],
          parse: (line) => {
            // Decoding every match of a common word would take much longer than the search itself.
            const offset = input.keep && /"absolute_offset":(\d+)/.exec(line)?.[1]
            if (offset && !input.keep?.(Number(offset))) return Effect.undefined
            if (line.startsWith('{"type":"begin"')) lines = 0
            if (input.perFile && line.startsWith('{"type":"match"') && ++lines > input.perFile) return Effect.undefined
            return decodeJsonRecord(line).pipe(
              Effect.mapError((cause) => failure("Invalid ripgrep JSON output", cause)),
              Effect.flatMap((json) => {
                if (input.onCount && line.startsWith('{"type":"end"'))
                  return Schema.decodeUnknownEffect(RawEnd)(json).pipe(
                    Effect.map(({ data }) => {
                      input.onCount?.(normalizePath(rawText(data.path), input.environment), data.stats.matched_lines)
                      return undefined
                    }),
                    Effect.mapError((cause) => failure("Invalid ripgrep count output", cause)),
                  )
                if (!json || typeof json !== "object" || !("type" in json) || json.type !== "match")
                  return Effect.undefined
                return Schema.decodeUnknownEffect(RawMatch)(json).pipe(
                  Effect.map((match) => ({
                    ...match.data,
                    lines: {
                      text: preview(match.data.lines, match.data.submatches[0]?.start, input.width ?? MAX_LINE_CHARS),
                    },
                    path: { text: normalizePath(rawText(match.data.path), input.environment) },
                    submatches: match.data.submatches.slice(0, MAX_SUBMATCHES).map((submatch) => ({
                      ...submatch,
                      match: { text: rawText(submatch.match) },
                    })),
                  })),
                  Effect.mapError((cause) => failure("Invalid ripgrep match output", cause)),
                )
              }),
            )
          },
        }).pipe(
          Effect.map((result) =>
            result.map((match) =>
              Match.make({
                entry: Entry.make({
                  path: RelativePath.make(input.stdin && input.file ? input.file : match.path.text),
                  type: "file",
                }),
                line: match.line_number,
                offset: match.absolute_offset,
                text: match.lines.text,
                submatches: match.submatches.map((submatch) => ({
                  text: submatch.match.text,
                  start: submatch.start,
                  end: submatch.end,
                })),
              }),
            ),
          ),
        )
      },
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [RipgrepBinary.node] })
