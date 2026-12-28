export * as DealChanges from "./changes.js"

import { Effect, Schema } from "effect"
import { Diligence } from "./scope.js"

const day = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/),
  Schema.makeFilter((value) => {
    const date = new Date(value + "T00:00:00Z")
    return Number.isFinite(+date) && date.toISOString().startsWith(value)
  }),
)

export const Input = Schema.Struct({
  date: Schema.optionalKey(Schema.Literals(["created", "modified"])),
  since: Schema.optionalKey(day),
  before: Schema.optionalKey(day),
})

type Entry = { path: string; size: number; created: number | null; modified: number | null }

export const scan = Effect.fn("DealChanges.scan")(function* (scope: Diligence.Scope) {
  const listing = yield* Effect.promise((signal) => Diligence.list(scope, signal))
  const stats = yield* Effect.promise((signal) => Diligence.metadata(scope, signal, listing.files))
  const entries: Entry[] = []
  const known = (ns: bigint) => (ns > 0n ? Number(ns / 1_000_000n) : null)
  for (const { path, stat } of stats) {
    if (stat?.isFile())
      entries.push({ path, size: Number(stat.size), created: known(stat.birthtimeNs), modified: known(stat.mtimeNs) })
    else if (stat?.isSymbolicLink()) listing.links.push(path)
    else listing.unread.push(path)
  }
  return { ...listing, entries }
})

export function recent(entries: Entry[], input: typeof Input.Type) {
  const date = input.date ?? "created"
  const since = input.since ? +new Date(input.since + "T00:00:00") : -Infinity
  const before = input.before ? +new Date(input.before + "T00:00:00") : Infinity
  const unknown = entries.filter((entry) => entry[date] === null)
  const matches = entries
    .filter((entry) => {
      const at = entry[date]
      return at === null ? !input.since && !input.before : at >= since && at < before
    })
    .sort((a, b) => (b[date] ?? -1) - (a[date] ?? -1) || (a.path < b.path ? -1 : 1))
  const iso = (at: number | null) => (at === null ? "unknown" : new Date(at).toISOString())
  const files = matches.slice(0, 100).map((entry) => ({
    path: entry.path,
    bytes: entry.size,
    created: iso(entry.created),
    modified: iso(entry.modified),
  }))
  const truncated = files.length < matches.length
  const notes = []
  if (truncated)
    notes.push(`Showing ${files.length} of ${matches.length} matching files. ${matches.length - files.length} omitted.`)
  if (unknown.length) {
    const reason = input.since || input.before ? "excluded from the date range" : "sorted last"
    const names = unknown.length <= 5 ? `: ${unknown.map((entry) => entry.path).join(", ")}` : ""
    notes.push(
      `Unknown ${date} date for ${unknown.length} ${unknown.length === 1 ? "file" : "files"} (${reason})${names}.`,
    )
  }
  return { date, files, total: matches.length, truncated, notes }
}
