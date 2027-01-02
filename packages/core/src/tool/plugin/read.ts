export * as ReadTool from "./read.js"

import { AppProcess } from "@opencode/util/process"
import { inArchive } from "../../diligence/archive.js"
import { Documents } from "../../diligence/documents.js"
import { NorthFiles } from "../../diligence/north-files.js"
import { PageReader } from "../../diligence/page-reader.js"
import { SavedText } from "../../diligence/saved-text.js"
import { Diligence } from "../../diligence/scope.js"
import type { Context } from "@opencode/plugin/effect/plugin"
import path, { dirname, extname, isAbsolute, join, relative } from "path"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Option, Schema } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { Flag } from "../../flag.js"
import { Generate } from "../../generate.js"
import { FileAccess } from "../../file-access.js"
import { InstructionDiscovery } from "../../instruction-discovery.js"
import { Permission } from "../../permission.js"
import { SessionInstructions } from "../../session/instructions.js"
import { SessionStore } from "../../session/store.js"
import { AbsolutePath } from "../../schema.js"
import { Skill } from "../../skill.js"
import { ReadToolFileSystem } from "../read-filesystem.js"
import { ToolSearch } from "../search.js"
import { ToolOutput } from "../../tool-output.js"
import { WebFetchTool } from "./webfetch.js"
import { Environment } from "../../environment/index.js"

export const name = "read"
const LocationInput = Schema.Struct({
  path: Schema.String.annotate({ description: "File or directory to read" }),
  offset: ReadToolFileSystem.PageInput.fields.offset.annotate({
    description: "The line or directory entry to start reading from (1-based)",
  }),
  limit: ReadToolFileSystem.PageInput.fields.limit.annotate({
    description: "The maximum number of lines or directory entries to read (defaults to and capped at 2000)",
  }),
})
export const Input = LocationInput
const DocumentInput = Schema.Struct({
  ...LocationInput.fields,
  ocr: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Recognize English text locally on the requested PDF pages, or all pages if omitted. Returns text without uploading the PDF.",
  }),
  pages: Schema.optionalKey(Schema.String).annotate({
    description: 'PDF pages to read, by their real page numbers: "12" or "12-40". Offset and limit page within that range.',
  }),
  location: Schema.optionalKey(Schema.String).annotate({
    description:
      'Office source label to start at, such as "Paragraph 200", "Slide 40", "Sheet1", or "Sheet1!A100". Use limit to control the number of lines.',
  }),
  vba: Schema.optionalKey(Schema.String).annotate({
    description:
      'Read embedded Excel VBA source instead of cells. Use "*" for all modules or an exact module name. Supports offset and limit. Never runs or approves code.',
  }),
})
// North receives the original only for an unrestricted document read.
export const northOriginalAllowed = (
  input: ReadToolFileSystem.PageInput & { ocr?: boolean; pages?: string; vba?: string; location?: string },
) =>
  !ReadToolFileSystem.isExcerpt(input) &&
  !input.ocr &&
  input.pages === undefined &&
  input.vba === undefined &&
  input.location === undefined

type Missing = { input: string; requested: FileAccess.Target; context: FileAccess.Invocation }

const description = (codemode: boolean) =>
  codemode
    ? [
        "Read a file or directory: text, images, and PDFs.",
        "An image or PDF is attached to the execute result even if the program doesn't return it.",
        `A call returns one page, at most ${ReadToolFileSystem.MAX_READ_LINES} lines or ${ReadToolFileSystem.MAX_READ_BYTES / 1024} KB, and \`next\` is where the following page starts.`,
        "Use `Bun.file` to read files without these limits.",
      ].join(" ")
    : [
        "Read the contents of a file or directory. Supports text files, images, and PDFs.",
        "Each text line is prefixed by its 1-based line number as <line>: <content>. The prefix is for reference and is not part of the file content. Directory entries are returned one per line.",
        "Use offset and limit to read large files or directories in sections. Prefer one larger read over many small slices, and use grep to find specific content in large files.",
      ].join(" ")

export const Plugin = {
  id: "opencode.tool.read",
  effect: Effect.fn("ReadTool.Plugin")(function* (ctx: Context) {
    const scoped = yield* Diligence.access
    const proc = scoped && Option.getOrThrow(yield* Effect.serviceOption(AppProcess.Service))
    const store = scoped && Option.getOrThrow(yield* Effect.serviceOption(SavedText.Service))
    const sessions = scoped && Option.getOrThrow(yield* Effect.serviceOption(SessionStore.Service))
    const generate = scoped && Option.getOrThrow(yield* Effect.serviceOption(Generate.Service))
    const access = yield* FileAccess.Service
    const fs = yield* FSUtil.Service
    const permission = yield* Permission.Service
    const skills = yield* Skill.Service
    const sessionInstructions = yield* SessionInstructions.Service
    const environment = yield* Environment.Service
    const currentWorkingDirectory = yield* Environment.workingDirectoryResolver
    const flags = yield* Flag.Service
    const discovery = yield* InstructionDiscovery.Service

    // A deal chat may also read the files that belong to one of the user's skills. A link there may lead anywhere but
    // into the open deal folder, where only the selection counts.
    const ownSkill = Effect.fnUntraced(function* (file: string, root: string) {
      if (Skill.isUri(file)) return true
      if (!isAbsolute(file)) return false
      const listed = (yield* skills.list()).some((skill) => {
        const location = Skill.locate(skill)
        return location._tag === "disk" && FSUtil.contains(location.directory, path.resolve(file))
      })
      return listed && !FSUtil.contains(yield* fs.resolve(root), yield* fs.resolve(file))
    })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: flags.current().full_codemode.enabled
            ? { codemode: { pinned: true, description: description(true), idempotent: true } }
            : { codemode: false },
          description: scoped
            ? "Read selected files and folders or a document attached to this chat. Cite the returned path and displayed page, paragraph, slide, sheet!cell or line number. Use offset and limit for extracted lines. Use location to start at an Office paragraph, slide, sheet, or cell. For PDFs, offset and limit read text only. For a whole PDF, omit pages, offset and limit. Use pages for a specific PDF range. For scans with little or no readable text, retry with ocr=true. In Word files, [Insertion: ...], [Deletion: ...], [MoveFrom: ...] and [MoveTo: ...] are tracked changes that were neither accepted nor rejected. Never present them as agreed text. Report unreviewed or ambiguous material."
            : description(false),
          input: scoped ? DocumentInput : Input,
          output: ReadToolFileSystem.Output,
          execute: (input, context) => {
            return Effect.gen(function* () {
              const workingDirectory = yield* currentWorkingDirectory
              if (input.limit === 0) return yield* new ToolFailure({ message: "Limit must be a positive integer" })
              if ("ocr" in input && input.ocr && path.extname(input.path).toLowerCase() !== ".pdf")
                return yield* new ToolFailure({ message: "OCR is for scanned PDFs only." })
              if ("vba" in input && !Documents.workbook(input.path))
                return yield* new ToolFailure({ message: "The vba option is for Excel workbooks only." })
              const scope = scoped && (yield* scoped(context.sessionID))
              if (scope && !(yield* ownSkill(input.path, scope.root))) {
                const absolute = path.resolve(scope.root, input.path)
                // The app saves the full text of a long web page or MCP result. Only the chat that got it can read it.
                if (path.basename(path.dirname(absolute)) === ToolOutput.DIRECTORY && sessions) {
                  const messages = yield* sessions.messages({ sessionID: context.sessionID, type: "assistant" })
                  const opened = messages.some(
                    (message) =>
                      message.type === "assistant" &&
                      message.content.some(
                        (part) =>
                          part.type === "tool" &&
                          // Not by the MCP tools known now: a server may be off or removed since.
                          (part.name === WebFetchTool.name ||
                            !Diligence.toolNames.some((name) => name === part.name)) &&
                          part.state.status === "completed" &&
                          part.state.metadata?.outputPath === absolute,
                      ),
                  )
                  if (opened) {
                    const file = AbsolutePath.make(absolute)
                    return {
                      output: yield* ReadToolFileSystem.read(environment.files, file, input.path, input),
                      path: input.path,
                    }
                  }
                }
                const root = absolute === scope.root
                const local = relative(scope.root, absolute)
                const outside = isAbsolute(local) || local.startsWith(".." + path.sep)
                const resource = (outside ? absolute : local).split(path.sep).join("/") || "."
                // Looked up each time, because the file can be removed from the deal meanwhile.
                const validate = Effect.gen(function* () {
                  const latest = yield* scoped(
                    context.sessionID,
                    root || context.automation || context.codemode ? undefined : absolute,
                  )
                  if (latest.root !== scope.root || (root && latest.revision !== scope.revision))
                    return yield* new ToolFailure({ message: Diligence.removed })
                  if (root) return latest
                  yield* Effect.tryPromise({
                    try: () => Diligence.resolveRead(latest, absolute),
                    catch: (error) =>
                      new ToolFailure({
                        message:
                          error instanceof Diligence.LinkError
                            ? ToolSearch.linked([resource]).join("")
                            : [...latest.folders, ...latest.files].includes(resource.split("/")[0]!)
                              ? ToolSearch.unavailable(resource)
                              : Diligence.removed,
                      }),
                  })
                  return latest
                })
                const attached = (yield* validate).attachments?.includes(absolute)
                // Sending the file authorizes only this read. Never ask for (or save) access to its folder.
                const target = attached
                  ? yield* access.resolve({ path: absolute, kind: "file" })
                  : yield* access.authorizeRead(absolute, context)
                if (attached) yield* FileAccess.checkRead(permission, target, Permission.invocation(context))
                if (target.absolute !== absolute || target.environment.id !== Environment.localID)
                  return yield* new ToolFailure({ message: "Only selected local files are available." })
                const removals = store?.removals(scope.projectId)
                // The file can be replaced while an approval waits, or by a link while it is read.
                const latest = yield* validate
                const info = root ? undefined : yield* target.environment.files.stat(target.absolute)
                const metadata =
                  info?.type === "file"
                    ? `${info.size} bytes, modified ${new Date(info.mtimeMs).toISOString()}`
                    : undefined
                const model = info?.type === "file" && sessions && (yield* sessions.lastModel(context.sessionID))
                const northDocument =
                  model &&
                  model.providerID === "cohere-north" &&
                  NorthFiles.supports(resource) &&
                  northOriginalAllowed(input) &&
                  !(yield* Documents.WholeText)
                    ? resource
                    : undefined
                if (
                  "location" in input &&
                  input.location !== undefined &&
                  (!info ||
                    info.type !== "file" ||
                    !Documents.supports(resource) ||
                    [".pdf", ".doc", ".ppt"].includes(path.extname(resource).toLowerCase()))
                )
                  return yield* new ToolFailure({
                    message: "The location option is for supported Office documents only.",
                  })
                if (proc && info?.type === "file" && Documents.supports(resource)) {
                  const doc = yield* Documents.read(
                    proc,
                    target.environment.files,
                    target.absolute,
                    resource,
                    input,
                    store && { store, deal: scope.projectId, removals },
                    northDocument
                      ? "north"
                      : generate && model && model.providerID === "cohere-north"
                        ? PageReader.make(generate, model)
                        : undefined,
                  ).pipe(Effect.provideService(NorthFiles.ScanAccess, Effect.isSuccess(validate)))
                  yield* validate
                  return { ...doc, path: resource, metadata, northDocument }
                }
                if (!root && info?.type !== "directory") {
                  const found = yield* Documents.readPlain(
                    target.environment.files,
                    target.absolute,
                    target.resource,
                    input,
                  )
                  yield* validate
                  return { ...found, path: resource, metadata, northDocument }
                }
                const missing: string[] = []
                const links: string[] = []
                const children = root
                  ? (yield* Effect.promise((signal) => Diligence.targets(latest, ".", missing, links, signal))).map(
                      (item) => ({
                        name: path.basename(item.absolute),
                        type: item.directory ? ("directory" as const) : ("file" as const),
                      }),
                    )
                  : yield* target.environment.files.list(target.absolute)
                const readable = ToolSearch.readable(access, permission, latest, Permission.invocation(context))
                const visible = yield* Effect.filter(children, (item) =>
                  readable(root ? item.name : resource + "/" + item.name),
                )
                const unavailable = yield* Effect.filter(missing, readable)
                const named = yield* Effect.filter(links, readable)
                const restricted =
                  visible.length < children.length || unavailable.length < missing.length || named.length < links.length
                for (const item of visible) if (item.type === "symlink") named.push(resource + "/" + item.name)
                const details = [
                  ...(restricted ? [ToolSearch.unpermitted] : []),
                  ...unavailable.map(ToolSearch.unavailable),
                  ...ToolSearch.linked(named.sort()),
                ]
                yield* validate
                return {
                  output: ReadToolFileSystem.list(visible, input),
                  path: resource,
                  metadata,
                  notice: details.join("\n"),
                  warning: details.length ? { summary: "Some files not listed", details } : undefined,
                }
              }
              if (Skill.isUri(input.path)) {
                const parsed = Skill.parseAddress(input.path)
                if (!parsed) return yield* new ToolFailure({ message: `File not found: ${input.path}` })
                const id = parsed.id
                const skill = yield* skills.get(id)
                if (!skill || Skill.locate(skill)._tag !== "virtual")
                  return yield* new ToolFailure({ message: `File not found: ${input.path}` })
                const files = [Skill.manifest, ...((yield* skills.files(id)) ?? [])]
                yield* permission.assert({
                  action: "skill",
                  ...(yield* skills.approval(skill.id)),
                  ...Permission.invocation(context),
                })
                yield* permission.assert({
                  action: "read",
                  resources: [parsed.uri],
                  save: ["*"],
                  ...Permission.invocation(context),
                })
                const virtualFs = Environment.makeFiles(Environment.makeMemoryDriver())
                // Only the requested file is loaded. The rest stay empty, which is enough for directory listings.
                yield* Effect.forEach(
                  files,
                  (file) =>
                    (file === parsed.file ? skills.read(id, file) : Effect.succeed(new Uint8Array())).pipe(
                      Effect.mapError(
                        (error) =>
                          new ToolFailure({
                            message:
                              error._tag === "Skill.LoadError"
                                ? `Unable to read ${input.path}: ${error.message}`
                                : `File not found: ${input.path}`,
                          }),
                      ),
                      Effect.flatMap((bytes) => virtualFs.write(AbsolutePath.make(`/${file}`), bytes)),
                    ),
                  { discard: true },
                )
                const output = yield* ReadToolFileSystem.read(
                  virtualFs,
                  AbsolutePath.make(`/${parsed.file ?? ""}`),
                  input.path,
                  {
                    offset: input.offset,
                    limit: input.limit,
                  },
                ).pipe(
                  Effect.catchIf(
                    (error) => error instanceof Environment.NotFound,
                    () => Effect.fail(new ToolFailure({ message: `File not found: ${input.path}` })),
                  ),
                )
                return { output, path: input.path }
              }

              const read = (target: FileAccess.Target) =>
                ReadToolFileSystem.read(target.environment.files, target.absolute, target.resource, {
                  offset: input.offset,
                  limit: input.limit,
                })

              const requested = yield* access.authorizeRead(input.path, context)
              const result = yield* read(requested).pipe(
                Effect.map((content) => ({ content, target: requested, path: input.path })),
                Effect.catchIf(
                  (error) => error instanceof Environment.NotFound,
                  () =>
                    Effect.gen(function* () {
                      const alternate = yield* alternatePath(requested).pipe(Effect.orElseSucceed(() => undefined))
                      if (!alternate) return yield* missing({ input: input.path, requested, context })
                      const target = yield* access.authorizeRead(alternate, context, { siblingOf: requested })
                      const content = yield* read(target).pipe(
                        Effect.catchIf(
                          (error) => error instanceof Environment.NotFound,
                          () => missing({ input: input.path, requested, context }),
                        ),
                      )
                      if (content.type === "directory") return yield* missing({ input: input.path, requested, context })
                      // Shown as written, by the rules of the machine the file is on.
                      const rules = requested.environment.path
                      return {
                        content,
                        target,
                        path: rules.join(rules.dirname(input.path), rules.basename(alternate)),
                      }
                    }),
                ),
              )
              // After a successful read, discover nearby AGENTS.md (or CLAUDE.md) walking up the
              // target environment's ancestors and inject them as durable synthetic instructions.
              // Discovery failures never fail the read.
              yield* sessionInstructions
                .discover({
                  sessionID: context.sessionID,
                  target: result.target,
                  workingDirectory,
                  isDirectory: result.content.type === "directory",
                  names: InstructionDiscovery.filenames(discovery),
                })
                .pipe(
                  Effect.catch(() => Effect.void),
                  Effect.catchDefect(() => Effect.void),
                )
              return { output: result.content, path: result.path }
            }).pipe(
              Effect.flatMap((result) => {
                if ("ocr" in input && input.ocr && result.output.type === "media")
                  return Effect.fail(new ToolFailure({ message: "Local OCR is unavailable for this file." }))
                const page = result.output.type === "text" ? result.output : undefined
                // A script gets exact file text, so a line too large for a page fails its read instead.
                if (page?.oversized && context.codemode)
                  return Effect.fail(new ToolFailure({ message: tooLarge(page.oversized, page.next) }))
                const continuation = "continuation" in result ? result.continuation : undefined
                const content = toModelContent(result.path, input.offset, result.output, continuation)
                const metadata = "metadata" in result ? result.metadata : undefined
                const notice = "notice" in result ? result.notice : undefined
                const warning = "warning" in result ? result.warning : undefined
                const attachment = "attachment" in result && result.attachment
                const old = scoped && inArchive(result.path + (result.output.type === "directory" ? "/" : ""))
                const body = (text: string, attached?: string) =>
                  [old && archived, metadata, notice, attached, text].filter(Boolean).join("\n")
                return Effect.succeed({
                  output: toOutput(result.output),
                  content:
                    typeof content !== "string"
                      ? ([
                          { ...content[0], text: notice ? body("PDF attached for review.") : body(content[0].text) },
                          content[1],
                        ] as const)
                      : attachment
                        ? ([
                            { type: "text", text: body(content, "PDF attached for review.") },
                            toFile(result.path, attachment),
                          ] as const)
                        : body(content),
                  metadata: {
                    ...("northDocument" in result && result.northDocument && { northDocument: result.northDocument }),
                    ...(notice && { extractionNotice: notice }),
                    ...(warning && { warning }),
                    truncated:
                      result.output.type !== "media" && (result.output.next !== undefined || !!page?.oversized),
                  },
                })
              }),
              Effect.mapError((error) => {
                if (error instanceof ToolFailure) return error
                const message =
                  error instanceof ReadToolFileSystem.BinaryFileError ||
                  error instanceof ReadToolFileSystem.MediaIngestLimitError ||
                  error instanceof ReadToolFileSystem.PdfExcerptError ||
                  error instanceof ReadToolFileSystem.PathKindError ||
                  error instanceof ReadToolFileSystem.DirectoryOffsetError
                    ? error.message
                    : Environment.isUnavailable(error)
                      ? `Unable to read ${input.path}. ${Environment.unavailableMessage}`
                      : `Unable to read ${input.path}`
                return new ToolFailure({ message, error })
              }),
            )
          },
        }),
      )
      .pipe(Effect.orDie)

    const alternatePath = Effect.fn("ReadTool.alternatePath")(function* (target: FileAccess.Target) {
      // The path follows its environment's rules, whatever this server's platform joins with.
      const rules = target.environment.path
      const base = canonical(rules.basename(target.absolute))
      const matches = (yield* target.environment.files.list(AbsolutePath.make(rules.dirname(target.absolute)))).filter(
        (entry) => entry.type === "file" && canonical(entry.name) === base,
      )
      if (matches.length !== 1) return
      return rules.join(rules.dirname(target.absolute), matches[0].name)
    })

    // Lists through the requested target's environment, which may be a remote workspace rather than this host.
    const listing = (files: Environment.Files, path: string) =>
      files.list(AbsolutePath.make(path)).pipe(
        Effect.map((entries) => ({ type: "found" as const, names: entries.map((entry) => entry.name) })),
        Effect.catchTag("Environment.NotFound", () => Effect.succeed({ type: "missing" as const })),
        Effect.orElseSucceed(() => ({ type: "unknown" as const })),
      )

    // A path written from the wrong root, such as /Users/me/src/a.ts for a location at /Users/me/repo,
    // usually means <location>/src/a.ts, so check that one path and nothing else.
    const reroot = Effect.fn("ReadTool.reroot")(function* (miss: Missing) {
      const root = (yield* currentWorkingDirectory).absolute
      // A machine's path is not this server's path to reroot, even when the text happens to sit under the Location.
      if (miss.requested.environment.id !== environment.id) return []
      if (FSUtil.contains(root, miss.requested.absolute) || !FSUtil.contains(dirname(root), miss.requested.absolute))
        return []
      const target = yield* access.resolve({ path: join(root, relative(dirname(root), miss.requested.absolute)) })
      if (!(yield* Environment.exists(target.environment.files, target.absolute))) return []
      const readable = yield* permission.allows({
        action: "read",
        resources: [target.resource],
        save: ["*"],
        ...Permission.invocation(miss.context),
      })
      if (!readable) return []
      return [isAbsolute(miss.input) || miss.input.startsWith("~/") ? target.absolute : target.resource]
    })

    const didYouMean = (suggestions: string[]) =>
      suggestions.length === 0 ? [] : [`Did you mean one of these?\n${suggestions.slice(0, 3).join("\n")}`]

    // A missing folder usually means a removed worktree, a moved directory, or a relative path
    // resolved from the wrong place, so name the first missing folder and its nearest existing parent.
    const missingFolder = Effect.fn("ReadTool.missingFolder")(function* (
      miss: Missing,
      folder: string,
      moved: string[],
    ) {
      const rules = miss.requested.environment.path
      let child = folder
      let parent = rules.dirname(folder)
      while (parent !== child) {
        const found = yield* listing(miss.requested.environment.files, parent)
        if (found.type === "unknown") break
        if (found.type === "found") {
          const suggestions = [
            ...moved,
            ...similar(found.names, rules.basename(child)).map((entry) => rules.join(parent, entry)),
          ]
          const message = [
            `File not found: ${miss.input}`,
            `The folder ${child} does not exist. The nearest folder that does is ${parent}.`,
            ...didYouMean(suggestions),
          ].join("\n\n")
          return yield* new ToolFailure({ message })
        }
        child = parent
        parent = rules.dirname(parent)
      }
      return yield* new ToolFailure({
        message: [`File not found: ${miss.input}`, ...didYouMean(moved)].join("\n\n"),
      })
    })

    const missing = Effect.fn("ReadTool.missing")(function* (miss: Missing) {
      const moved = yield* reroot(miss).pipe(Effect.orElseSucceed(() => []))
      // The folders are the requested machine's, by its own path rules.
      const rules = miss.requested.environment.path
      const folder = rules.dirname(miss.requested.absolute)
      const found = yield* listing(miss.requested.environment.files, folder)
      if (found.type === "missing") return yield* missingFolder(miss, folder, moved)
      const suggestions = [
        ...moved,
        ...(found.type === "found"
          ? similar(found.names, rules.basename(miss.input)).map((entry) =>
              rules.join(rules.dirname(miss.input), entry),
            )
          : []),
      ]
      return yield* new ToolFailure({
        message: [`File not found: ${miss.input}`, ...didYouMean(suggestions)].join("\n\n"),
      })
    })
  }),
}

// Ranks a folder's entries against a missing name: same name ignoring case, then same stem with
// another extension, then one containing the other, then a typo in the stem.
const similar = (names: readonly string[], requested: string) => {
  const name = requested.toLowerCase()
  const wanted = stem(name)
  const typos = wanted.length < 3 ? 0 : wanted.length < 5 ? 1 : 2
  const tier = (candidate: string) => {
    if (candidate === name) return 1
    // Names that only differ in look-alike characters are what alternatePath recovers or deliberately skips.
    if (canonical(candidate) === canonical(name)) return
    const found = stem(candidate)
    if (found === wanted) return 2
    if (
      Math.min(found.length, wanted.length) >= 3 &&
      (candidate.includes(name) || name.includes(candidate) || found.includes(wanted) || wanted.includes(found))
    )
      return 3
    // Folders can be huge, so skip the distance when the lengths alone rule out a typo.
    if (typos > 0 && Math.abs(found.length - wanted.length) <= typos && editDistance(found, wanted) <= typos) return 4
  }
  return names
    .filter((entry) => entry !== requested)
    .flatMap((entry) => {
      const rank = tier(entry.toLowerCase())
      return rank === undefined ? [] : [{ entry, rank, distance: editDistance(entry.toLowerCase(), name) }]
    })
    .sort((a, b) => a.rank - b.rank || a.distance - b.distance || a.entry.localeCompare(b.entry))
    .slice(0, 3)
    .map((match) => match.entry)
}

const canonical = (name: string) =>
  name
    .normalize("NFC")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/[\u2018\u2019]/g, "'")

const stem = (name: string) => name.slice(0, name.length - extname(name).length) || name

const editDistance = (a: string, b: string) => {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    previous = current
  }
  return previous[b.length]
}

const archived =
  "Archive: older versions. Use them only for questions about earlier versions, never as the current one."

const toOutput = (
  output: ReadToolFileSystem.TextPage | ReadToolFileSystem.DirectoryContent | ReadToolFileSystem.Media,
): ReadToolFileSystem.Output => {
  if (output.type === "media") return { type: output.type, uri: output.uri, mime: output.mime, name: output.name }
  if (output.type === "directory") return output
  return {
    type: output.type,
    offset: output.offset,
    content: output.content,
    ...(output.next === undefined ? {} : { next: output.next }),
  }
}

const excerptChars = ReadToolFileSystem.EXCERPT_CHARS.toLocaleString("en-US")

const size = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`

const tooLarge = (line: ReadToolFileSystem.OversizedLine, next: number | undefined) =>
  `Line ${line.line} is ${size(line.bytes)}, more than the ${size(ReadToolFileSystem.MAX_READ_BYTES)} one read returns, so it isn't shown.` +
  (next === undefined ? "" : ` Continue reading with offset: ${next}.`)

const mediaKind = (mime: string) => {
  if (mime === "application/pdf") return "PDF"
  if (mime.startsWith("audio/")) return "Audio"
  if (mime.startsWith("video/")) return "Video"
  return "Image"
}

const toFile = (path: string, media: ReadToolFileSystem.Media) =>
  ({
    type: "file",
    uri: `data:${media.mime};base64,${Buffer.from(media.bytes).toString("base64")}`,
    mime: media.mime,
    name: path,
  }) as const

export const toModelContent = (
  path: string,
  offset: number | undefined,
  output: ReadToolFileSystem.TextPage | ReadToolFileSystem.DirectoryContent | ReadToolFileSystem.Media,
  continuation?: string,
) => {
  if (output.type === "media")
    return [{ type: "text", text: `${mediaKind(output.mime)} read successfully` }, toFile(path, output)] as const

  if (output.type === "directory") {
    const start = offset || 1
    const content = [
      output.entries.length === 0
        ? `Read directory ${path}, 0 entries`
        : `Read directory ${path}, entries ${start}-${start + output.entries.length - 1}`,
      ...output.entries,
    ]
    if (output.next !== undefined) content.push(`[Output truncated. Continue reading with offset: ${output.next}]`)
    return content.join("\n")
  }

  const start = output.offset
  // A page that starts before the requested offset is the file's tail, returned for an offset past the end.
  const pastEnd = offset !== undefined && start < offset
  if (output.oversized) {
    const oversized = output.oversized
    const content = [
      `Read file ${path}, line ${oversized.line}` +
        (pastEnd
          ? ` (offset ${offset} is past the end; the file has ${oversized.line} ${oversized.line === 1 ? "line" : "lines"})`
          : ""),
      `${oversized.line}: [line ${oversized.line} is ${size(oversized.bytes)}; only its first ${excerptChars} characters are shown below]`,
      oversized.excerpt,
    ]
    if (output.next !== undefined) content.push(`[Output truncated. Continue reading with offset: ${output.next}]`)
    return content.join("\n")
  }
  // Whole-file content keeps its final newline and a selected trailing blank line is an empty last
  // line, so the line count decides which pieces are lines.
  const lines = output.lineCount === 0 ? [] : output.content.split("\n").slice(0, output.lineCount)
  const total = start + lines.length - 1
  const content = [
    (lines.length === 0 ? `Read file ${path}, 0 lines` : `Read file ${path}, lines ${start}-${total}`) +
      (pastEnd ? ` (offset ${offset} is past the end; the file has ${total} ${total === 1 ? "line" : "lines"})` : ""),
  ]
  lines.forEach((line, index) => content.push(`${start + index}: ${line}`))
  if (output.next !== undefined)
    content.push(`[Output truncated. Continue reading with ${continuation ?? `offset: ${output.next}`}]`)
  return content.join("\n")
}
