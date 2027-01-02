export * as Project from "./project.js"

import { Cache, Context, Duration, Effect, Layer, Schedule, Schema, Scope } from "effect"
import { ChildProcess } from "effect/process"
import { and, asc, desc, eq, gte, isNotNull, isNull, lt, lte, ne, sql } from "drizzle-orm"
import path, { type PlatformPath } from "path"
import { isDeepStrictEqual } from "node:util"
import { AbsolutePath } from "./schema.js"
import { Bus } from "./bus.js"
import { Database } from "./database/database.js"
import { EnvironmentHost } from "./environment/host.js"
import { Worktree } from "@opencode/schema/worktree"
import { FSUtil } from "@opencode/util/fs-util"
import { Git } from "./git.js"
import { AppProcess } from "@opencode/util/process"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { sameDirectory } from "@opencode/util/path"
import { ProjectSchema } from "./project/schema.js"
import { ProjectTable, upsertProject, visibleProject } from "./project/sql.js"
import { WorkbookEngine } from "./diligence/qa/engine.js"
import { Workbook } from "./diligence/qa/log.js"
import { WorkbookFiles } from "./diligence/qa/files.js"
import { SavedText } from "./diligence/saved-text.js"
import { Diligence } from "./diligence/scope.js"
import { Installation } from "./diligence/installation.js"
import { KV } from "./kv.js"
import { ProjectIcon } from "./project/icon.js"
import { WorktreeTable } from "./worktree/sql.js"

export const ID = ProjectSchema.ID
export type ID = ProjectSchema.ID

export const Vcs = ProjectSchema.Vcs
export type Vcs = ProjectSchema.Vcs

export const Current = ProjectSchema.Current
export type Current = ProjectSchema.Current

export const Info = ProjectSchema.Info
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const UpdateInput = ProjectSchema.UpdateInput
export type UpdateInput = ProjectSchema.UpdateInput

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Project.NotFoundError", {
  projectID: ID,
}) {}

export class WorkbookError extends Schema.TaggedError<WorkbookError>()("Project.WorkbookError", {
  message: Schema.String,
  unavailable: Schema.optional(Schema.Boolean),
}) {}

const workbookUnavailable = new WorkbookError({
  message: WorkbookEngine.unavailableMessage,
  unavailable: true,
})
const workbookChanged = new WorkbookError({ message: "The workbook changed. Choose the workbook again." })
const selectedWorkbook = (project: Info, file: string, create = false, proposed?: UpdateInput["selection"]) =>
  Effect.tryPromise({
    try: async () => {
      if (!project.selection) throw new Error()
      const scope = { ...project.selection, logs: [], root: project.canonical, projectId: project.id }
      const absolute = path.resolve(scope.root, file)
      const resource = create ? path.dirname(absolute) : absolute
      const kind = create ? undefined : "file"
      // Check both grants, then read one pin for the same local workbook.
      if (proposed)
        await Diligence.resolveRead({ ...scope, files: proposed.files, folders: proposed.folders }, resource, kind)
      await Diligence.resolveRead(scope, resource, kind)
      return await WorkbookFiles.read(scope, file, create)
    },
    catch: () =>
      new WorkbookError({
        message: create
          ? "Choose a new XLSX filename inside a selected folder."
          : "Choose a local XLSX workbook in the current file selection.",
      }),
  })
// Whether the workbook read earlier is still selected and unchanged, without reading it again.
const sameWorkbook = (project: Info, pin: WorkbookFiles.Pin) =>
  Effect.tryPromise({
    try: () =>
      WorkbookFiles.samePin({ ...project.selection!, logs: [], root: project.canonical, projectId: project.id }, pin),
    catch: () => workbookChanged,
  })

const workbookCatalog = Effect.fnUntraced(function* (proc: AppProcess.Interface, bytes: Buffer) {
  const output = yield* WorkbookEngine.run(proc, bytes).pipe(
    Effect.mapError((error) =>
      error.message === WorkbookEngine.unavailableMessage
        ? workbookUnavailable
        : new WorkbookError({ message: error.message }),
    ),
  )
  return yield* Effect.try({
    try: () => WorkbookEngine.sheets(output),
    catch: () =>
      new WorkbookError({ message: "Could not inspect workbook sheets. Confirm the selected file opens in Excel." }),
  })
})

export interface Resolved {
  readonly previous?: ID
  readonly id: ID
  readonly directory: AbsolutePath
  // This checkout's main directory; the stored project canonical may be another clone.
  readonly canonical: AbsolutePath
  readonly vcs?: Vcs
}

// Keep this filesystem-only; permission checks use it and should not execute VCS commands.
export const root = Effect.fn("Project.root")(
  function* (
    fs: { readonly exists: (path: string) => Effect.Effect<boolean, unknown> },
    input: AbsolutePath,
    markers: readonly string[] = [".git", ".hg"],
    rules: Pick<PlatformPath, "dirname" | "join"> = path,
  ) {
    for (let current: string = input; ; current = rules.dirname(current)) {
      for (const marker of markers) {
        if (yield* fs.exists(rules.join(current, marker))) return AbsolutePath.make(current)
      }
      if (rules.dirname(current) === current) return undefined
    }
  },
  Effect.orElseSucceed(() => undefined),
)

// An independent Project key keeps each scratch folder's permissions and working root separate.
const uuid = Schema.is(Schema.String.check(Schema.isUUID(4)))
export const scratch = Effect.fn("Project.scratch")(function* (fs: FSUtil.Interface, global: Global.Interface) {
  const directory = path.join(global.data, "scratch", crypto.randomUUID())
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
  return { directory: AbsolutePath.make(yield* fs.resolve(directory)) }
})

export const ACTIVATE_INTERVAL = 60_000
const SWEEP_INTERVAL = Duration.hours(1)
/** Where macOS and Linux mount drives. */
const MOUNTS = /^(\/Volumes|\/mnt|(\/run)?\/media(\/[^/]+)?|\/run\/user\/\d+\/gvfs)$/

export interface Options {
  readonly now?: () => number
}

const Now = Context.Reference<() => number>("@opencode/Project/Now", { defaultValue: () => Date.now })

export interface ListInput {
  /** Includes archived Projects when true. */
  readonly archived?: boolean
}

export interface ResolveOptions {
  /** Discover ownership without persisting or announcing it. */
  readonly persist?: boolean
  /** Whether the path lives on this host's filesystem. Defaults to true. */
  readonly local?: boolean
}

export interface ActivateOptions {
  /** Forks unthrottled persistence writes into `forkIn` instead of blocking the caller. */
  readonly forkIn?: Scope.Scope
}

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<ReadonlyArray<Info>>
  readonly workbookSheets: (
    projectID: ID,
    file: string,
  ) => Effect.Effect<{ sheets: ReturnType<typeof Workbook.describe>[] }, NotFoundError | WorkbookError>
  readonly update: (input: UpdateInput) => Effect.Effect<ProjectSchema.UpdateResult, NotFoundError | WorkbookError>
  /** Records Project activity for recency ordering, at most once per minute per Project. */
  readonly activate: (projectID: ID, options?: ActivateOptions) => Effect.Effect<void>
  /** Resolves the owning Project, persisting it unless `persist` is false. */
  readonly resolve: (input: AbsolutePath, options?: ResolveOptions) => Effect.Effect<Resolved>
  /** Archives Projects whose known directories are all gone; resolving a Project unarchives it. */
  readonly sweep: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Project") {}

function fromRow(row: typeof ProjectTable.$inferSelect): Info {
  const icon =
    row.icon_url || row.icon_url_override || row.icon_color
      ? {
          url: row.icon_url ?? undefined,
          override: row.icon_url_override ?? undefined,
          color: row.icon_color ?? undefined,
        }
      : undefined
  return {
    id: row.id,
    canonical: row.worktree,
    vcs: row.vcs ?? undefined,
    name: row.name ?? undefined,
    icon,
    commands: row.commands ?? undefined,
    time: {
      created: row.time_created,
      updated: row.time_updated,
      active: row.time_active,
      archived: row.time_archived ?? undefined,
    },
    sandboxes: row.sandboxes,
  }
}

// A transaction that changes a binding outside Project.update must refresh
// Rune with the current selection. Do not submit the old grants as an edit.
export const publishSelection = Effect.fn("Project.publishSelection")(function* (
  db: Database.Interface["db"],
  kv: KV.Interface,
  bus: Bus.Interface,
  projectID: string,
) {
  const row = yield* db
    .select()
    .from(ProjectTable)
    .where(and(visibleProject(), eq(ProjectTable.id, ID.make(projectID))))
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  const [project] = yield* Diligence.selections(kv, [fromRow(row)])
  // Rune keeps the last selection it saw until an event has another, so say when none is left.
  const none = { folders: [], files: [], revision: Diligence.selectionKey(row.id, row.worktree) }
  if (project) yield* bus.publish(ProjectSchema.Event.Updated, { selection: none, ...project })
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const now = yield* Now
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const proc = yield* AppProcess.Service
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const kv = yield* KV.Service
    const scope = yield* Scope.Scope
    const host = yield* EnvironmentHost.Service
    const hostLocal = host.available
    const global = yield* Global.Service
    const texts = yield* SavedText.Service
    const scratchRoot = path.join(yield* fs.resolve(global.data), "scratch")

    const directoryID = (directory: AbsolutePath) => ID.make(Hash.fast(`directory:${directory}`))
    const announcing = new Set<string>()
    const refreshingIcons = new Set<ID>()
    const persist = Effect.fnUntraced(function* (project: Resolved, local = true) {
      const previous = local
        ? yield* db
            .select({ canonical: ProjectTable.worktree })
            .from(ProjectTable)
            .where(eq(ProjectTable.id, project.id))
            .get()
            .pipe(Effect.orDie)
        : undefined
      yield* upsertProject(db, project).pipe(Effect.orDie)
      const unarchived = yield* db
        .update(ProjectTable)
        .set({ time_archived: null, time_updated: sql`${ProjectTable.time_updated}` })
        .where(and(eq(ProjectTable.id, project.id), isNotNull(ProjectTable.time_archived)))
        .returning()
        .get()
        .pipe(Effect.orDie)
      // Clones share a project ID; only replace a canonical directory that is gone.
      const replaced =
        local &&
        previous &&
        previous.canonical !== project.canonical &&
        !(yield* fs.exists(previous.canonical).pipe(Effect.orElseSucceed(() => true)))
          ? yield* db
              .update(ProjectTable)
              .set({ worktree: project.canonical })
              .where(eq(ProjectTable.id, project.id))
              .returning()
              .get()
              .pipe(Effect.orDie)
          : undefined
      const changed = replaced ?? unarchived
      if (changed) yield* bus.publish(ProjectSchema.Event.Updated, fromRow(changed))
      if (local && !refreshingIcons.has(project.id)) {
        refreshingIcons.add(project.id)
        yield* ProjectIcon.refresh(fs, db, project.id, project.directory).pipe(
          Effect.ensuring(Effect.sync(() => refreshingIcons.delete(project.id))),
          Effect.flatMap((row) => (row ? bus.publish(ProjectSchema.Event.Updated, fromRow(row)) : Effect.void)),
          Effect.ignoreCause,
          Effect.forkIn(scope),
        )
      }
      if (!project.vcs) return project
      const directories: Array<{ projectID: ID; directory: AbsolutePath; strategy?: Worktree.StrategyID }> = [
        { projectID: project.id, directory: project.canonical },
      ]
      if (project.directory !== project.canonical)
        directories.push({
          projectID: project.id,
          directory: project.directory,
          strategy: project.vcs.type === "git" ? Worktree.StrategyID.make("git") : undefined,
        })
      // A missing directory row means this directory's resolution is a new durable
      // fact. The row insert commits atomically with the event, so a crash between
      // checks retries on the next resolve instead of stranding the announcement.
      // The in-flight set keeps concurrent resolves from publishing the same fact
      // twice.
      for (const item of directories) {
        const key = item.projectID + "\u0000" + item.directory
        if (announcing.has(key)) continue
        announcing.add(key)
        yield* Effect.gen(function* () {
          const stored = yield* db
            .select({ directory: WorktreeTable.directory })
            .from(WorktreeTable)
            .where(and(eq(WorktreeTable.project_id, item.projectID), eq(WorktreeTable.directory, item.directory)))
            .get()
            .pipe(Effect.orDie)
          if (stored) return
          const directory = AbsolutePath.make(yield* fs.resolve(item.directory))
          const dirID = directoryID(directory)
          const markerless = yield* db
            .select({ id: ProjectTable.id, directory: ProjectTable.worktree })
            .from(ProjectTable)
            .where(
              and(
                isNull(ProjectTable.vcs),
                gte(ProjectTable.worktree, directory),
                lte(ProjectTable.worktree, AbsolutePath.make(directory + "\uffff")),
              ),
            )
            .all()
            .pipe(Effect.orDie)
          const adopted = yield* Effect.filter(markerless, (candidate) =>
            Effect.gen(function* () {
              if (candidate.id === item.projectID) return false
              if (!FSUtil.contains(directory, candidate.directory)) return false
              const found = yield* fs
                .up({ targets: [".git", ".hg"], start: candidate.directory, stop: directory, mode: "first" })
                .pipe(Effect.orElseSucceed(() => []))
              if (!found[0]) return false
              return (yield* fs.resolve(path.dirname(found[0]))) === directory
            }),
          )
          yield* bus.publish(
            Worktree.Event.Resolved,
            {
              projectID: item.projectID,
              directory: item.directory,
              previous: project.previous ?? (item.projectID === dirID ? ID.global : dirID),
              ...(adopted.length ? { adopted: adopted.map((candidate) => candidate.id) } : {}),
            },
            {
              commit: () =>
                db
                  .insert(WorktreeTable)
                  .values({ project_id: item.projectID, directory: item.directory, strategy: item.strategy })
                  .onConflictDoNothing()
                  .run()
                  .pipe(Effect.orDie, Effect.asVoid),
            },
          )
        }).pipe(Effect.ensuring(Effect.sync(() => announcing.delete(key))))
      }
      return project
    })

    const list = Effect.fn("Project.list")(function* (input?: ListInput) {
      const rows = yield* db
        .select()
        .from(ProjectTable)
        .where(and(visibleProject(), input?.archived ? undefined : isNull(ProjectTable.time_archived)))
        .orderBy(desc(ProjectTable.time_active), asc(ProjectTable.id))
        .all()
        .pipe(Effect.orDie)
      return yield* Diligence.selections(kv, rows.map(fromRow))
    })

    const workbookSheets = Effect.fn("Project.workbookSheets")(function* (projectID: ID, file: string) {
      if (!WorkbookEngine.enabled || !Diligence.desktop || Installation.active()?.state !== "locked")
        return yield* workbookUnavailable
      const project = (yield* list()).find((project) => project.id === projectID)
      if (!project) return yield* new NotFoundError({ projectID })
      const entry = yield* selectedWorkbook(project, file)
      const sheets = yield* workbookCatalog(proc, entry.bytes)
      if (Installation.active()?.state !== "locked") return yield* workbookUnavailable
      const refreshed = (yield* list()).find((project) => project.id === projectID)
      if (!refreshed || refreshed.canonical !== project.canonical)
        return yield* new WorkbookError({ message: "The project changed. Choose the workbook again." })
      yield* sameWorkbook(refreshed, entry.pin)
      return { sheets: sheets.map(Workbook.describe) }
    })

    const pendingTextCleanup = new Set<string>()
    const update = Effect.fn("Project.update")(function* (input: UpdateInput) {
      // A banker choosing another root opens that project, without moving the old sessions or selection.
      if (Diligence.desktop && input.canonical) {
        const target = yield* resolve(input.canonical)
        if (target.id !== input.projectID) {
          const opened = (yield* list()).find((project) => project.id === target.id)
          if (!opened) return yield* new NotFoundError({ projectID: target.id })
          return opened
        }
      }
      const logs = input.selection?.experimental?.qa
      const validateBinding = Effect.gen(function* () {
        if (!Diligence.desktop || !logs?.length) return
        const project = (yield* list()).find((project) => project.id === input.projectID)
        if (!project) return yield* new NotFoundError({ projectID: input.projectID })
        const old = project.selection?.experimental?.qa ?? []
        const log = logs[0]!
        if (!log.columns && old.some((saved) => isDeepStrictEqual({ ...saved, ...log }, saved))) return { project }
        if (log.create && log.columns)
          return yield* new WorkbookError({ message: "A new log takes its columns from the standard template." })
        if (!WorkbookEngine.enabled || Installation.active()?.state !== "locked") return yield* workbookUnavailable
        if (log.create) yield* WorkbookEngine.checkAvailable().pipe(Effect.mapError(() => workbookUnavailable))
        // Check access and read the file before taking the database lock.
        const entry = yield* selectedWorkbook(project, log.file, log.create, input.selection)
        if (!log.create) {
          const sheets = yield* workbookCatalog(proc, entry.bytes)
          yield* Effect.try({
            try: () => Workbook.checkLog(sheets, log.sheet, log.columns),
            catch: (error) => new WorkbookError({ message: error instanceof Error ? error.message : String(error) }),
          })
        }
        return { project, pin: entry.pin }
      })
      const checked = yield* validateBinding
      const persist = Effect.gen(function* () {
        if (checked) {
          const saved = (yield* list()).find((project) => project.id === input.projectID)
          if (!saved || saved.canonical !== checked.project.canonical)
            return yield* new WorkbookError({ message: "The project changed. Choose the workbook again." })
          // This save replaces the log and the file access. Refuse it if either changed, unless it asks for the same.
          const now = saved.selection
          const asked = [
            new Set(input.selection?.folders),
            new Set(input.selection?.files),
            logs?.map((log) => ({
              ...now?.experimental?.qa?.find((saved) => Diligence.sameLog(saved, log)),
              ...log,
            })),
          ]
          const stored = [new Set(now?.folders), new Set(now?.files), now?.experimental?.qa]
          if (!isDeepStrictEqual(checked.project.selection, now) && !isDeepStrictEqual(asked, stored))
            return yield* new WorkbookError({
              message: "The selected files or the Q&A log changed. Choose the workbook again.",
            })
          if (checked.pin && Installation.active()?.state !== "locked") return yield* workbookUnavailable
          if (checked.pin) yield* sameWorkbook(saved, checked.pin)
        }
        const row = yield* db
          .update(ProjectTable)
          .set({
            worktree: Diligence.desktop ? undefined : input.canonical,
            name: input.name === undefined ? undefined : input.name || null,
            icon_url_override: input.icon?.override === undefined ? undefined : input.icon.override || null,
            icon_color: input.icon?.color === undefined ? undefined : input.icon.color || null,
            commands:
              input.commands?.start === undefined
                ? undefined
                : input.commands.start
                  ? { start: input.commands.start }
                  : null,
            time_updated: Date.now(),
          })
          .where(and(visibleProject(), eq(ProjectTable.id, input.projectID)))
          .returning()
          .get()
          .pipe(Effect.orDie)
        if (!row) return yield* new NotFoundError({ projectID: input.projectID })
        // Compare with the last committed grants. Two concurrent additions can drop each other's grants.
        return yield* Diligence.update(kv, fromRow(row), input.selection).pipe(
          Effect.mapError((message) => new WorkbookError({ message })),
        )
      })
      const { project, retired, removed } = yield* input.selection
        ? db.transaction(() => persist, { behavior: "immediate" }).pipe(Effect.catchTag("SqlError", Effect.die))
        : persist
      const { selection } = project
      const notices: string[] = []
      // Before the event, which makes ReadAhead read and save the files that are still selected.
      if (Diligence.desktop && input.selection && (removed || pendingTextCleanup.has(project.id)) && selection)
        yield* texts
          .removeFiles(project.id, (files) =>
            Effect.succeed(
              files.filter((file) => !Diligence.includes({ ...selection, root: project.canonical }, file)),
            ),
          )
          .pipe(
            Effect.tap(() => Effect.sync(() => pendingTextCleanup.delete(project.id))),
            Effect.catchCause((cause) => {
              pendingTextCleanup.add(project.id)
              // ReadAhead deletes it when the deal is first opened after a restart.
              notices.push(
                "Your changes were saved, but text saved from removed files could not be deleted from this computer. OpenDiligence tries again when you open the project after restarting the app.",
              )
              return Effect.logWarning("Saved document text could not be deleted", cause)
            }),
          )
      yield* bus.publish(ProjectSchema.Event.Updated, project)
      const discarded = yield* Effect.forEach(retired ?? [], (saved) =>
        Effect.promise(() => WorkbookFiles.discard(global.data, saved)),
      )
      if (discarded.includes(false)) {
        yield* Effect.logWarning("Could not discard revoked workbook backup")
        // WorkbookRestore.recover deletes it at the next start.
        notices.push(
          "Your changes were saved, but a private copy of the Q&A log could not be deleted from this computer. OpenDiligence tries again when it next starts.",
        )
      }
      return notices.length ? { ...project, experimental: { notice: notices.join(" ") } } : project
    })

    const activated = new Map<ID, number>()
    const persistActivate = Effect.fn("Project.activate")(function* (projectID: ID, timestamp: number) {
      const row = yield* db
        .update(ProjectTable)
        // Activity is not a metadata edit, so keep time_updated out of the implicit bump.
        .set({ time_active: timestamp, time_updated: sql`${ProjectTable.time_updated}` })
        .where(and(visibleProject(), eq(ProjectTable.id, projectID)))
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (row) yield* bus.publish(ProjectSchema.Event.Updated, fromRow(row))
    })
    const activate = (projectID: ID, options?: ActivateOptions): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (projectID.startsWith("scratch-")) return Effect.void
        const timestamp = now()
        const last = activated.get(projectID)
        if (last !== undefined && timestamp - last < ACTIVATE_INTERVAL) return Effect.void
        activated.set(projectID, timestamp)
        const write = persistActivate(projectID, timestamp)
        return options?.forkIn ? write.pipe(Effect.forkIn(options.forkIn), Effect.asVoid) : write
      })

    const cached = Effect.fnUntraced(function* (dir: string) {
      return yield* fs.readFileString(path.join(dir, "opencode")).pipe(
        Effect.map((value) => value.trim()),
        Effect.map((value) => (value && !/[\u0000-\u001f\u007f]/.test(value) ? ID.make(value) : undefined)),
        Effect.orElseSucceed(() => undefined),
      )
    })

    const remote = Effect.fnUntraced(function* (repo: Git.Repository) {
      const origin = yield* git.remote.get(repo)
      if (!origin) return undefined
      const normalized = url(origin)
      if (!normalized) return undefined
      return ID.make(Hash.fast(`git-remote:${normalized}`))
    })

    function url(input: string) {
      const value = input.trim()
      if (!value) return undefined

      const parsed = URL.parse(value)
      if (parsed) {
        if (parsed.protocol === "file:") return undefined
        return parts(parsed.hostname, parsed.pathname)
      }
      const scp = value.match(/^([^@/:]+@)?([^/:]+):(.+)$/)
      if (scp) return parts(scp[2], scp[3])
      return undefined
    }

    function parts(host: string, name: string) {
      const pathname = name
        .replace(/^\/+/, "")
        .replace(/\.git\/?$/, "")
        .replace(/\/+$/, "")
      if (!host || !pathname) return undefined
      return `${host.toLowerCase()}/${pathname}`
    }

    const rootCommit = Effect.fnUntraced(function* (repo: Git.Repository) {
      const root = (yield* git.history.rootCommits(repo))[0]
      return root ? ID.make(root) : undefined
    })

    // Failures resolve like dev (no remote / no root / own worktree) but aren't cached.
    const gitDiscover = Effect.fnUntraced(function* (dotGit: AbsolutePath) {
      const repo = yield* git.repo.discover(AbsolutePath.make(path.dirname(dotGit)))
      if (!repo) return { resolved: undefined, cacheable: false }
      let cacheable = true
      const fallback = <A>(value: A) =>
        Effect.orElseSucceed(() => {
          cacheable = false
          return value
        })
      const previous = yield* cached(repo.commonDirectory)
      const id =
        (yield* remote(repo).pipe(fallback(undefined))) ??
        previous ??
        (yield* rootCommit(repo).pipe(fallback(undefined)))
      const canonical =
        repo.gitDirectory === repo.commonDirectory
          ? repo.worktree
          : yield* git.worktree.list(repo).pipe(
              Effect.map((items) => items.find((item) => item.kind === "main")?.directory ?? repo.worktree),
              fallback(repo.worktree),
            )
      const resolved: Resolved = {
        previous,
        id: id ?? directoryID(AbsolutePath.make(yield* fs.resolve(canonical))),
        directory: repo.worktree,
        canonical,
        vcs: { type: "git" as const, store: repo.commonDirectory },
      }
      return { resolved, cacheable }
    })

    // Keyed by `.git` path plus its metadata fingerprint, so repeat resolves spawn no git.
    const gitCache = yield* Cache.make({
      capacity: 512,
      lookup: (key: string) => gitDiscover(AbsolutePath.make(key.slice(0, key.indexOf("\u0000")))),
    })

    // Mercurial identity uses the cached ID or the first root changeset; remote-derived
    // identity (the git `remote()` path) is a follow-up.
    const hgRoot = Effect.fnUntraced(function* (worktree: AbsolutePath) {
      const result = yield* proc
        .run(
          ChildProcess.make("hg", ["log", "-r", "roots(all())", "-T", "{node}\n"], {
            cwd: worktree,
            env: { HGPLAIN: "1" },
            extendEnv: true,
            stdin: "ignore",
          }),
        )
        .pipe(Effect.orElseSucceed(() => undefined))
      if (!result || result.exitCode !== 0) return undefined
      const node = result.stdout
        .toString("utf8")
        .split("\n")
        .map((item) => item.trim())
        .filter(Boolean)
        .toSorted()[0]
      return node ? ID.make(node) : undefined
    })

    const hgDiscover = Effect.fnUntraced(function* (dotHg: AbsolutePath) {
      const worktree = AbsolutePath.make(path.dirname(dotHg))
      const previous = yield* cached(dotHg)
      const id = previous ?? (yield* hgRoot(worktree))
      return {
        previous,
        id: id ?? directoryID(worktree),
        directory: worktree,
        vcs: { type: "hg" as const, store: dotHg },
      }
    })

    const resolve = Effect.fn("Project.resolve")(function* (input: AbsolutePath, options?: ResolveOptions) {
      const local = hostLocal && options?.local !== false
      const save = (project: Resolved) =>
        options?.persist === false ? Effect.succeed(project) : persist(project, local)
      if (!local) {
        return yield* save({
          id: directoryID(input),
          directory: input,
          canonical: input,
          vcs: undefined,
        })
      }
      const directory = AbsolutePath.make(yield* fs.resolve(input))
      const profile = Installation.profile()
      if (profile && sameDirectory(profile, directory)) {
        // Keep the existing identity so sessions using the installation directory still resolve.
        const project = { id: directoryID(directory), directory, canonical: directory }
        if (options?.persist !== false) yield* upsertProject(db, project).pipe(Effect.orDie)
        return project
      }
      // Previously created sessions must still resolve when no_project is off.
      if (path.dirname(directory) === scratchRoot && uuid(path.basename(directory))) {
        const project = { id: ID.make(`scratch-${path.basename(directory)}`), directory, canonical: directory }
        if (options?.persist !== false) yield* upsertProject(db, project).pipe(Effect.orDie)
        return project
      }
      // Separate chosen folders remain separate projects even inside the same repository.
      if (Diligence.desktop)
        return yield* save({ id: directoryID(directory), directory, canonical: directory, vcs: undefined })
      const native = yield* fs.up({ targets: [".git", ".hg"], start: directory, mode: "first" }).pipe(
        Effect.map((matches) => matches[0]),
        Effect.orElseSucceed(() => undefined),
      )
      if (native && path.basename(native) === ".git") {
        const dotGit = AbsolutePath.make(native)
        const fingerprint = yield* git.repo.fingerprint(dotGit)
        const key = `${dotGit}\u0000${fingerprint}`
        const discovered = fingerprint
          ? yield* Cache.get(gitCache, key).pipe(
              Effect.tap((entry) => (entry.cacheable ? Effect.void : Cache.invalidate(gitCache, key))),
            )
          : yield* gitDiscover(dotGit)
        if (discovered.resolved) return yield* save(discovered.resolved)
      }

      const hg = native && path.basename(native) === ".hg" ? yield* hgDiscover(AbsolutePath.make(native)) : undefined
      if (hg) {
        return yield* save({
          ...hg,
          canonical: hg.directory,
        })
      }

      return yield* save({
        id: directoryID(directory),
        directory,
        canonical: directory,
        vcs: undefined,
      })
    })

    const sweep = Effect.fn("Project.sweep")(function* () {
      if (!hostLocal) return
      const cutoff = Date.now() - Duration.toMillis(SWEEP_INTERVAL)
      // Projects touched since the cutoff are left alone. Checking again in the update means a
      // resolve that moves the canonical directory mid-sweep bumps time_updated and wins.
      const idle = and(
        isNull(ProjectTable.time_archived),
        lt(ProjectTable.time_updated, cutoff),
        lt(ProjectTable.time_active, cutoff),
      )
      const projects = yield* db
        .select({ id: ProjectTable.id, canonical: ProjectTable.worktree })
        .from(ProjectTable)
        .where(and(visibleProject(), idle, ne(ProjectTable.id, ID.global)))
        .all()
        .pipe(Effect.orDie)
      const worktrees = yield* db.select().from(WorktreeTable).all().pipe(Effect.orDie)
      // Treat unreadable paths as present so transient filesystem errors never archive a Project.
      const exists = (directory: string) => fs.exists(directory).pipe(Effect.orElseSucceed(() => true))
      // A missing folder was not deleted when its drive is disconnected: the drive is missing too, or
      // left the empty folder it was mounted on.
      const disconnected = (directory: string): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const parent = path.dirname(directory)
          if (parent === directory || MOUNTS.test(parent)) return true
          if (!(yield* exists(parent))) return yield* disconnected(parent)
          return !(yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []))).length
        })
      yield* Effect.forEach(
        projects,
        Effect.fnUntraced(function* (project) {
          if (yield* exists(project.canonical)) return
          const known = worktrees.filter(
            (item) => item.project_id === project.id && item.directory !== project.canonical,
          )
          const surviving = yield* Effect.filter(known, (item) => exists(item.directory))
          // Linked worktrees carry a strategy; only another main checkout can become the canonical directory.
          const main = surviving.find((item) => !item.strategy)
          if (!main && (surviving.length || (yield* disconnected(project.canonical)))) return
          const row = yield* db
            .update(ProjectTable)
            .set(
              main
                ? { worktree: main.directory }
                : { time_archived: Date.now(), time_updated: sql`${ProjectTable.time_updated}` },
            )
            .where(and(eq(ProjectTable.id, project.id), idle))
            .returning()
            .get()
            .pipe(Effect.orDie)
          if (row) yield* bus.publish(ProjectSchema.Event.Updated, fromRow(row))
        }),
        { concurrency: 8, discard: true },
      )
    })

    return Service.of({ list, workbookSheets, update, activate, resolve, sweep })
  }),
)

export function configured(options?: Options) {
  return makeGlobalNode({
    service: Service,
    layer: options?.now ? layer.pipe(Layer.provide(Layer.succeed(Now, options.now))) : layer,
    deps: [
      Bus.node,
      EnvironmentHost.node,
      Database.node,
      KV.node,
      FSUtil.node,
      Global.node,
      Git.node,
      AppProcess.node,
      SavedText.node,
    ],
  })
}

export const node = configured()

export const sweepNode = makeGlobalNode({
  name: "project-archive-sweep",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const host = yield* EnvironmentHost.Service
      if (!host.available) return
      const project = yield* Service
      const fs = yield* FSUtil.Service
      const database = yield* Database.Service
      const kv = yield* KV.Service
      const bus = yield* Bus.Service
      yield* project
        .sweep()
        .pipe(
          Effect.ignoreCause({ log: "Error", message: "Project archive sweep failed" }),
          Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
          Effect.forkScoped,
        )
      yield* ProjectIcon.refreshStale(fs, database.db, kv, (row) =>
        bus.publish(ProjectSchema.Event.Updated, fromRow(row)),
      ).pipe(Effect.ignoreCause({ log: "Error", message: "Project icon refresh failed" }), Effect.forkScoped)
    }),
  ),
  deps: [EnvironmentHost.node, FSUtil.node, Database.node, KV.node, Bus.node, node],
})
