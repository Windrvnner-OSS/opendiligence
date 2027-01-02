export * as ToolSearch from "./search.js"

import path from "node:path"
import type { Permission } from "../permission.js"
import type { FileAccess } from "../file-access.js"
import type { Ripgrep } from "../ripgrep.js"
import { historicalSource, ignored, isScratchFile, leftOut } from "../diligence/archive.js"
import { Diligence } from "../diligence/scope.js"
import { Inventory } from "../diligence/inventory.js"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect } from "effect"
import { Environment } from "../environment/index.js"
import { FileSystem } from "../filesystem.js"
import { RelativePath } from "../schema.js"

// Keep slash-separated paths for matching. Return hits in the same format as the local filesystem.
export const nativeEntry = (entry: FileSystem.Entry) =>
  FileSystem.Entry.make({ ...entry, path: RelativePath.make(path.normalize(entry.path)) })

/** Refuses a search where none can run yet: it needs a ripgrep binary the environment's spawner can start. */
export const available = (environment: Environment.Interface) =>
  environment.rg
    ? Effect.void
    : Effect.fail(new ToolFailure({ message: `Search is not available on ${environment.id} yet.` }))

export const pathType = (files: Environment.Files, absolute: string, display: string) =>
  Environment.typeFollowing(files, absolute).pipe(
    Effect.catchTag("Environment.NotFound", () =>
      Effect.fail(new ToolFailure({ message: `Search path does not exist: ${display}` })),
    ),
  )

export const unavailable = (file: string) =>
  `Unreviewed ${file}: It changed, became unavailable or was removed from the deal.`

export const linked = (files: readonly string[]) =>
  files.length ? [`Not included, because links to files and folders are not followed: ${files.join(", ")}.`] : []

export const unreadable = (file: string | undefined) =>
  file === undefined ? partial : `Unreviewed ${file}: It could not be read.`

export const partial = "Partial search: one or more files or folders could not be read."

// Fetches one result past the limit so truncation can be reported without a second search.
export const page = <A, E, R>(limit: number, search: (limit: number) => Effect.Effect<readonly A[], E, R>) =>
  search(limit + 1).pipe(Effect.map((items) => ({ items: items.slice(0, limit), truncated: items.length > limit })))

export const bounded = <A, E, R>(limit: number, search: (limit: number) => Effect.Effect<readonly A[], E, R>) =>
  page(limit, search).pipe(
    Effect.timeoutOrElse({
      duration: FileSystem.DEFAULT_SEARCH_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new ToolFailure({
            message: `Search timed out after ${FileSystem.DEFAULT_SEARCH_TIMEOUT_MS / 1_000} seconds. Consider using a more specific path or pattern.`,
          }),
        ),
    }),
  )

export const unpermitted = "Partial search: read permission unavailable for one or more files."

// Check the name alone so missing paths and excluded links also obey read denials.
export const readable = (
  access: FileAccess.Interface,
  permission: Permission.Interface,
  scope: Diligence.Scope,
  requester: ReturnType<typeof Permission.invocation>,
) =>
  Effect.fnUntraced(function* (file: string) {
    const absolute = path.resolve(scope.root, file)
    if (!Diligence.includes(scope, absolute)) return false
    const source = yield* access.resolve({ path: absolute })
    if (source.environment.id !== Environment.localID || source.absolute !== absolute || source.externalDirectory)
      return false
    return yield* permission.allows({ action: "read", resources: [source.resource], ...requester })
  })

// The snapshot owns these native candidates. A refresh or selection change replaces it and drops this cache.
const candidates = new WeakMap<
  Inventory.Snapshot,
  Map<string, { listing: Inventory.Listing; entries: readonly FileSystem.Entry[] }>
>()

/** Use native directory filters. The accompanying walk only supplies omissions that rg silently skips. */
export const selected = Effect.fn("ToolSearch.selected")(function* (
  scope: Diligence.Scope,
  canRead: ReturnType<typeof readable>,
  ripgrep: Ripgrep.Interface,
  environment: Environment.Interface,
  input: string,
  pattern: string,
  hidden: boolean,
  fresh = false,
) {
  // This positive glob overrides ignore rules for every file and directory in rg. Other patterns retain native matching.
  const available = !fresh && input === "." ? Inventory.search(scope) : undefined
  const snapshot =
    available && !available.listing.missing.length && !available.listing.unread.length ? available : undefined
  const key = JSON.stringify([pattern, hidden])
  const cached = snapshot && candidates.get(snapshot)?.get(key)
  const broad = pattern === "**/*" && snapshot
  if (snapshot && (cached || broad)) {
    const listing = cached?.listing ?? snapshot.listing
    const general = new Set<string>()
    const allowed = Effect.fnUntraced(function* (file: string) {
      if (yield* canRead(file)) return true
      general.add(unpermitted)
      return false
    })
    const files =
      cached?.entries ??
      listing.files
        .filter(
          (file) =>
            !ignored(file) &&
            !file.split("/").slice(0, -1).includes(".git") &&
            (hidden || !file.split("/").some((part) => part.startsWith("."))),
        )
        .map((file) => FileSystem.Entry.make({ path: RelativePath.make(file), type: "file" }))
    const entries = yield* Effect.filter(files, (item) => allowed(item.path))
    const links = yield* Effect.filter(listing.links, allowed)
    const folders = yield* Effect.filter(listing.archives, allowed)
    for (const note of linked(links)) general.add(note)
    return { entries, missing: [], closed: [], general, archives: leftOut(folders), stamps: snapshot.stamps }
  }
  const listing = yield* Effect.promise((signal) => Diligence.list(scope, signal, input, false))
  const roots = listing.roots.filter(
    (root) => !listing.archives.includes(path.relative(scope.root, root.absolute).replaceAll(path.sep, "/")),
  )
  const general = new Set<string>()
  const unread = new Set(listing.unread)
  const matches = yield* ripgrep.glob({
    environment,
    cwd: scope.root,
    pattern,
    hidden,
    targets: Diligence.searchTargets(scope, roots, pattern, hidden),
    prune: listing.archives,
    exclude: listing.historical ? isScratchFile : ignored,
    limit: Number.POSITIVE_INFINITY,
    onUnreadable: (files) =>
      Effect.sync(() => {
        for (const file of files) {
          if (file) unread.add(file.replaceAll(path.sep, "/"))
          else general.add(partial)
        }
      }),
  })
  if (snapshot && Inventory.search(scope) === snapshot && !listing.missing.length && !unread.size && !general.size) {
    const saved = candidates.get(snapshot) ?? new Map()
    if (saved.size >= 32) saved.delete(saved.keys().next().value!)
    saved.set(key, { listing, entries: matches })
    candidates.set(snapshot, saved)
  }
  const complete = !listing.missing.length && !unread.size && !general.size
  const allowed = Effect.fnUntraced(function* (file: string) {
    if (yield* canRead(file)) return true
    general.add(unpermitted)
    return false
  })
  const entries = yield* Effect.filter(matches, (item) => allowed(item.path))
  const missing = yield* Effect.filter(listing.missing, allowed)
  const closed = yield* Effect.filter([...unread], allowed)
  const links = yield* Effect.filter(listing.links, allowed)
  const folders = yield* Effect.filter(listing.archives, allowed)
  for (const note of linked(links)) general.add(note)
  const archives = listing.historical ? [historicalSource] : leftOut(folders)
  return {
    entries,
    missing,
    closed,
    general,
    archives,
    stamps: snapshot && Inventory.search(scope) === snapshot && complete ? snapshot.stamps : undefined,
  }
})
