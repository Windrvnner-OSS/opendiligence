export * as ToolSearch from "./search.js"

import path from "node:path"
import type { Permission } from "../permission.js"
import type { FileAccess } from "../file-access.js"
import { Diligence } from "../diligence/scope.js"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect } from "effect"
import { Environment } from "../environment/index.js"
import { FileSystem } from "../filesystem.js"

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

/** Everything a search or list left out, each once. */
export const shown = (notices: readonly string[]) => [...new Set(notices)]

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
