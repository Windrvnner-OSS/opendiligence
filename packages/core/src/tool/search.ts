export * as ToolSearch from "./search.js"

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

export const unreadable = (file: string | undefined) =>
  file === undefined ? partial : `Unreviewed ${file}: It could not be read.`

export const linked = (files: readonly string[]) =>
  files.length ? [`Not included, because links to files and folders are not followed: ${files.join(", ")}.`] : []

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
