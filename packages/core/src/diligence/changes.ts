export * as DealChanges from "./changes.js"

import { Effect, Schema } from "effect"
import { NonNegativeInt } from "../schema.js"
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
  offset: Schema.optionalKey(NonNegativeInt),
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
  const offset = input.offset ?? 0
  const iso = (at: number | null) => (at === null ? "unknown" : new Date(at).toISOString())
  const files = matches.slice(offset, offset + 100).map((entry) => ({
    path: entry.path,
    bytes: entry.size,
    created: iso(entry.created),
    modified: iso(entry.modified),
  }))
  const next = offset + files.length
  const notes = unknown.length
    ? [
        `Unknown ${date} date${input.since || input.before ? " (excluded from date range)" : ""}: ${unknown.map((entry) => entry.path).join(", ")}.`,
      ]
    : []
  return { date, files, total: matches.length, next: next < matches.length ? next : undefined, notes }
}

// Searches need a fresh account of excluded links even before a recent-file request.
export const links = (scope: Diligence.Scope, input: string) =>
  Effect.promise(async (signal) => (await Diligence.list(scope, signal, input)).links)
