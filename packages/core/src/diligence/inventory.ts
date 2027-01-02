export * as Inventory from "./inventory.js"

import type { Diligence } from "./scope.js"

/** A stamp uses Environment.stampOf: size, modification time, change time and file ID. */
export type Stamp = string
export type Listing = Awaited<ReturnType<typeof Diligence.list>>
export type Snapshot = {
  readonly listing: Listing
  /** Relative paths use the same slash-separated form as listing.files. */
  readonly stamps: ReadonlyMap<string, Stamp>
  readonly refreshedAt: number
}

// One snapshot per open local deal, shared by its conversations in this backend process.
const entries = new Map<string, { selection: string; revision: string; snapshot: Snapshot }>()
const key = (scope: Pick<Diligence.Scope, "projectId" | "root">) => JSON.stringify([scope.projectId, scope.root])
const selection = (scope: Diligence.Scope) =>
  JSON.stringify([scope.revision, scope.folders.toSorted(), scope.files.toSorted()])

export function get(scope: Diligence.Scope) {
  const entry = entries.get(key(scope))
  return entry?.selection === selection(scope) ? entry.snapshot : undefined
}

/** Read-ahead may reuse versions after additions; a removal always changes the revision. */
export function previous(scope: Diligence.Scope) {
  const entry = entries.get(key(scope))
  return entry?.revision === scope.revision ? entry.snapshot : undefined
}

export function record(scope: Diligence.Scope, snapshot: Snapshot) {
  const id = key(scope)
  const identity = selection(scope)
  const current = entries.get(id)
  if (current?.selection === identity && current.snapshot.refreshedAt > snapshot.refreshedAt) return
  entries.set(id, { selection: identity, revision: scope.revision, snapshot })
}

export function remove(scope: Pick<Diligence.Scope, "projectId" | "root">) {
  entries.delete(key(scope))
}

/** Discard every address kept for a removed project. */
export function removeDeal(projectId: string) {
  for (const id of entries.keys()) if (JSON.parse(id)[0] === projectId) entries.delete(id)
}
