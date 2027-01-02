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
const pending = new Map<string, { selection: string; snapshot: Snapshot }>()
const entries = new Map<string, { selection: string; revision: string; snapshot: Snapshot }>()
const key = (scope: Pick<Diligence.Scope, "projectId" | "root">) => JSON.stringify([scope.projectId, scope.root])
const selection = (scope: Diligence.Scope) =>
  JSON.stringify([scope.revision, scope.folders.toSorted(), scope.files.toSorted()])

export function get(scope: Diligence.Scope) {
  const entry = entries.get(key(scope))
  return entry?.selection === selection(scope) ? entry.snapshot : undefined
}

/** Search can also use the first complete listing while preparation is running. */
export function search(scope: Diligence.Scope) {
  const preparing = pending.get(key(scope))
  return get(scope) ?? (preparing?.selection === selection(scope) ? preparing.snapshot : undefined)
}

/** Share a complete in-progress listing without replacing the last successful snapshot. */
export function begin(scope: Diligence.Scope, snapshot: Snapshot) {
  if (snapshot.listing.missing.length || snapshot.listing.unread.length) return
  pending.set(key(scope), { selection: selection(scope), snapshot })
}

export function end(scope: Diligence.Scope, snapshot: Snapshot) {
  if (pending.get(key(scope))?.snapshot === snapshot) pending.delete(key(scope))
}

/** Credit only a verified live read against listings still owned by this selection. */
export function credit(scope: Diligence.Scope, owner: Snapshot | undefined, file: string, version: string) {
  const id = key(scope)
  if (!owner || ![entries.get(id)?.snapshot, pending.get(id)?.snapshot].includes(owner)) return
  for (const entry of [entries.get(id), pending.get(id)]) {
    if (entry?.selection !== selection(scope) || !entry.snapshot.listing.files.includes(file)) continue
    if (entry.snapshot.stamps instanceof Map) entry.snapshot.stamps.set(file, version)
  }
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
  pending.delete(key(scope))
}

/** Discard every address kept for a removed project. */
export function removeDeal(projectId: string) {
  for (const id of entries.keys()) if (JSON.parse(id)[0] === projectId) entries.delete(id)
  for (const id of pending.keys()) if (JSON.parse(id)[0] === projectId) pending.delete(id)
}
