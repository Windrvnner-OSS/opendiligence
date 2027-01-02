export * as DealSearch from "./search.js"

import { historicalSource } from "./archive.js"
import path from "node:path"
import { FileSystem } from "../filesystem.js"

// How much of a workbook row is shown with a match, and how many files a list names.
const ROW_CHARS = 1_000
const MAX_NAMES = 50
const MAX_PARTIAL = 10

// Contracts mix these characters, and they look the same or nearly so. Each finds the others.
const alike = [
  // \s would include the end of a Windows line.
  { same: /[ \u00a0\u2000-\u200a\u202f]/, group: " \\t\u00a0\u2000-\u200a\u202f\u205f\u3000" },
  { same: /['\u2018-\u201b]/, group: "'\u2018-\u201b" },
  { same: /["\u201c-\u201f]/, group: '"\u201c-\u201f' },
  // In [ and ], a hyphen usually means a range.
  {
    same: /[-\u2010-\u2015\u2212]/,
    set: /^\[\^?-|^(?:\\.|[^\\])*?\\-|-\]$|[\u2010-\u2015\u2212]/,
    group: "\\-\u2010-\u2015\u2212",
  },
]
// Options such as (?i-s), a set such as [^a-z], a repetition or class with braces, or one character.
const token =
  /\(\?[a-zA-Z-]+[:)]|\{[\d,\s]*\}|\[(?:\^?\]|(?!\^?\]))(?:\\.|(?<!-)\[:\^?\w+:\]|[^[\]\\])*\]|\\[A-Za-z]\{[^}]*\}|\\?[\s\S]/gu
// A set within a set, one with &&, -- or ~~, and bytes instead of characters. All are rare.
const exact = /^(\[$|\[.*(&&|--|~~)|\(\?[a-zA-Z]*-[a-zA-Z]*u)/s

/**
 * A regular expression that also finds other forms of the quotes, dashes and spaces in a pattern. A pattern with one of
 * the rare parts above stays as it is.
 */
export const pattern = (input: string, literal = false) => {
  const parts = (literal ? input.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&") : input).match(token) ?? []
  if (parts.some((part) => exact.test(part))) return input
  // Where (?x) turns on extended patterns, spaces mean nothing.
  const folded = parts.some((part) => /^\(\?[a-zA-Z]*x/.test(part)) ? alike.slice(1) : alike
  return parts
    .map((part) => {
      if (part.startsWith("(?")) return part
      if (part.startsWith("[")) {
        const group = folded.flatMap((item) => ((item.set ?? item.same).test(part) ? [item.group] : [])).join("")
        if (!group) return part
        // The set itself stays as it is: its first and last characters can have a meaning of their own there.
        return part.startsWith("[^") ? `[${part}&&[^${group}]]` : `[${group}${part}]`
      }
      const found = folded.find((item) => part.length < 3 && item.same.test(part))
      return found ? `[${found.group}]` : part
    })
    .join("")
}

/** The matches kept of a file, and how many it has. */
export interface Found {
  readonly file: string
  readonly matches: readonly FileSystem.Match[]
  readonly count: number
}

// The largest number up to a maximum that fits, or 0.
const largest = (maximum: number, fits: (value: number) => boolean, minimum = 0): number => {
  if (minimum >= maximum) return minimum
  const middle = Math.ceil((minimum + maximum) / 2)
  return fits(middle) ? largest(maximum, fits, middle) : largest(middle - 1, fits, minimum)
}

/** How many matches each file may show, so that one file with many can't use up all the results. */
export const share = (found: readonly Found[], limit: number) =>
  largest(
    limit,
    (each) => found.reduce((total, item) => total + Math.min(item.matches.length, each), 0) <= limit,
    // Files beyond the limit are named.
    1,
  )

const names = (files: readonly string[], maximum = MAX_NAMES) =>
  files.slice(0, maximum).join(", ") + (files.length > maximum ? ` and ${files.length - maximum} more files` : "")

// Notes such as the list of a scan's pages can be long. They take at most half of the space, so that matches still fit.
const shorten = (notes: readonly string[], maxBytes: number) => {
  const cut = (chars: number) =>
    notes.map((note) => (note.length > chars ? `${note.slice(0, chars)}… (cut to leave room for matches)` : note))
  return cut(
    largest(
      Math.max(0, ...notes.map((note) => note.length)),
      (chars) => Buffer.byteLength(cut(chars).join("\n")) <= maxBytes / 2,
    ),
  )
}

/** Model content with as many matches of each file as fit. The files with more are named. */
export const render = (
  found: readonly Found[],
  limit: number,
  notes: readonly string[],
  maxBytes: number,
  show: (match: FileSystem.Match) => string,
) => {
  const shortened = shorten(notes, maxBytes)
  const select = (files: number, each: number) => {
    const shown = found.slice(0, files).map((item) => ({ ...item, matches: item.matches.slice(0, each) }))
    const matches = shown.flatMap((item) => item.matches)
    const more = shown.filter((item) => item.matches.length < item.count)
    const rest = found.slice(files)
    const truncated = more.length > 0 || rest.length > 0
    const total = found.reduce((total, item) => total + item.count, 0)
    const count = truncated ? `Showing ${matches.length} of ${total} matches.` : `Found ${matches.length} matches`
    const cut = [
      "Results are truncated. To see the rest, search one of these files with path, or use a more specific pattern.",
      ...(rest.length ? [`Matches not shown: ${names(rest.map((item) => item.file))}.`] : []),
      ...(more.length ? [`More matches in ${names(more.map((item) => item.file))}.`] : []),
    ]
    const content = [
      [...shortened, found.length ? count : "No matches found"].join("\n"),
      ...shown.map((item) => [`${item.file}:`, ...item.matches.map(show)].join("\n")),
      ...(truncated ? [`(${cut.join("\n")})`] : []),
    ].join("\n\n")
    return { matches, truncated, content }
  }
  const fits = (files: number, each: number) => {
    const result = select(files, each)
    return result.matches.length <= limit && Buffer.byteLength(result.content) <= maxBytes
  }
  const each = largest(limit, (each) => fits(found.length, each))
  return each
    ? select(found.length, each)
    : select(
        largest(found.length, (files) => fits(files, 1)),
        1,
      )
}

const cell = /^((?:\[[^\]]*\] )*)(.*)!([A-Z]+)(\d+)$/

// A label's sheet and row. Hidden rows, columns and sheets have a mark in front, which sheet names can't have.
export const place = (label: string | undefined) => {
  const parts = cell.exec(label ?? "")
  return parts ? `${parts[2]}!${parts[4]}` : undefined
}

/** The other cells in a workbook match's row, so that a label comes with its figures. `offset` is where its line starts. */
export const row = (labels: readonly string[], values: Buffer, line: number, offset: number) => {
  const at = line - 1
  const key = place(labels[at])
  if (!key) return ""
  let first = at
  let start = offset
  while (place(labels[first - 1]) === key) {
    first--
    start = values.lastIndexOf(10, start - 2) + 1
  }
  let last = at
  let end = values.indexOf(10, offset)
  while (place(labels[last + 1]) === key) {
    last++
    end = values.indexOf(10, end + 1)
  }
  const cells = values
    .toString("utf8", start, end)
    .split("\n")
    .map((value, index) => ({ index, text: labels[first + index]!.replace(cell, "$1$3$4") + ": " + value }))
  const own = at - first
  // A wide row shows its first cell, which often has the label, and then what follows the match.
  const order = [cells[0]!, ...cells.slice(own + 1), ...cells.slice(1, own)].filter((item) => item.index !== own)
  const fits = largest(
    order.length,
    (count) => order.slice(0, count).reduce((total, item) => total + item.text.length + 3, 0) <= ROW_CHARS,
  )
  return [
    ...order
      .slice(0, fits)
      .toSorted((a, b) => a.index - b.index)
      .map((item) => " | " + item.text),
    ...(fits < order.length ? [" | ..."] : []),
  ].join("")
}

/** Read only nearby labels and values for a matching cell, bounded for extremely wide rows. */
export const rowCompact = (labels: Buffer, values: Buffer, labelOffset: number, valueOffset: number) => {
  const labelEnd = labels.indexOf(10, labelOffset)
  const key = place(labels.toString("utf8", labelOffset, labelEnd))
  if (!key) return ""
  let first = labelOffset,
    start = valueOffset,
    count = 1
  while (first > 0 && count < 1000 && valueOffset - start < 100_000) {
    const prior = labels.lastIndexOf(10, first - 2) + 1
    if (place(labels.toString("utf8", prior, first - 1)) !== key) break
    first = prior
    start = values.lastIndexOf(10, start - 2) + 1
    count++
  }
  let endLabel = labelEnd,
    end = values.indexOf(10, valueOffset),
    lastCount = 0
  while (endLabel + 1 < labels.length && count < 1000 && end - start < 100_000) {
    const next = labels.indexOf(10, endLabel + 1)
    if (next < 0 || place(labels.toString("utf8", endLabel + 1, next)) !== key) break
    endLabel = next
    end = values.indexOf(10, end + 1)
    count++
    lastCount++
  }
  if (end < start || end - start > 100_000) return " | ..."
  const names = labels.toString("utf8", first, endLabel).split("\n")
  return row(names, values.subarray(start, end + 1), count - lastCount, valueOffset - start)
}

/** What a search left out of a file, or a file it left out. */
export type Note =
  | { readonly kind: "unread" | "part"; readonly file: string; readonly text: string }
  | { readonly kind: "images"; readonly file: string; readonly text?: string }
  | { readonly kind: "type" | "saved" | "calculated" | "letters"; readonly file: string }

export const unavailable = (file: string): Note => ({
  kind: "unread",
  file,
  text: "It changed, became unavailable or was removed from the deal.",
})

const closed = "It could not be read."
/** For a file or a folder that couldn't be opened. */
export const unreadable = (file: string): Note => ({ kind: "unread", file, text: closed })

// Nearly every deal has these. Any other warning means that text, figures or charts can be missing.
const routine =
  /^(?:Images|Vector drawings|Inspect the original PDF|Some formats|Some (?:rich text )?formatting|Some source details) /
// Nothing is missing, but the values may be old, or not what Excel shows.
const saved = /^Cached formula results /
const calculated = /^Formulas show the app's own calculation/
const minor = (warning: string) => routine.test(warning) || saved.test(warning) || calculated.test(warning)

/** For a text file in UTF-16 without its mark, or in UTF-32. */
export const unknown = "Its text encoding is not known. Save it as UTF-8 to search it."
/** For a text file whose letters were read as Windows-1252, though it can be another old encoding, such as DOS. */
export const guessed = "Some letters were guessed."

/** What the user is told on a tool's row. A minor one, such as only pictures or formatting, stays out of the headline. */
export interface Warning {
  readonly summary: string
  readonly details: readonly string[]
  readonly minor?: true
}

/** What the warnings of a document that was read mean for a search in it. */
export const coverage = (file: string, warnings: readonly string[]): Note[] => {
  if (warnings.includes(unknown)) return [{ kind: "unread", file, text: unknown }]
  const locations = warnings.filter((warning) => routine.test(warning) && /: |\bpages? \d/i.test(warning))
  const missed = warnings.filter((warning) => warning !== guessed && !minor(warning))
  return [
    ...(warnings.includes(guessed) ? [{ kind: "letters" as const, file }] : []),
    ...(missed.length ? [{ kind: "part" as const, file, text: missed.join(", ") }] : []),
    ...(warnings.some((warning) => saved.test(warning)) ? [{ kind: "saved" as const, file }] : []),
    ...(warnings.some((warning) => calculated.test(warning)) ? [{ kind: "calculated" as const, file }] : []),
    ...(warnings.some((warning) => routine.test(warning))
      ? [{ kind: "images" as const, file, ...(locations.length && { text: locations.join(", ") }) }]
      : []),
  ]
}

/** Files that were not searched come first, by name. Long lists are shortened, except for the user. */
export const notes = (input: readonly Note[], whole = false) => {
  const partial = whole ? input.length : MAX_PARTIAL
  // Files are read at the same time and finish in any order.
  const sorted = input.toSorted((a, b) => (a.file < b.file ? -1 : 1))
  const files = (kind: Note["kind"]) => sorted.flatMap((note) => (note.kind === kind ? [note.file] : []))
  const types = Map.groupBy(files("type"), (file) => path.extname(file).toLowerCase() || "no extension")
  const part = sorted.flatMap((note) => (note.kind === "part" ? [note] : []))
  const results = { saved: files("saved"), calculated: files("calculated") }
  const images = files("images")
  const letters = files("letters")
  return [
    ...Map.groupBy(
      sorted.flatMap((note) => (note.kind === "unread" ? [note] : [])),
      (note) => note.text,
    )
      .entries()
      .map(
        ([text, notes]) =>
          `Unreviewed ${names(
            notes.map((note) => note.file),
            whole ? notes.length : MAX_NAMES,
          )}: ${text}`,
      ),
    ...(types.size
      ? [
          `Not searched, because a search can't read these file types: ${[...types]
            .map(
              ([type, files]) => `${type} (${files.length > 5 && !whole ? `${files.length} files` : files.join(", ")})`,
            )
            .join(", ")}.`,
        ]
      : []),
    ...part.slice(0, partial).map((note) => `Partial review of ${note.file}: ${note.text}`),
    ...(part.length > partial
      ? [`Also searched only in part: ${names(part.slice(partial).map((note) => note.file))}.`]
      : []),
    ...(results.saved.length
      ? [
          `Saved formula results in ${names(results.saved, whole ? results.saved.length : 5)} are unverified. Search did not recalculate them.`,
        ]
      : []),
    ...(results.calculated.length
      ? [
          `Formula results are the app's own calculation, not Excel's saved results, in ${names(results.calculated, whole ? results.calculated.length : 5)}.`,
        ]
      : []),
    ...(images.length
      ? [`Images, drawings or formatting not searched in ${names(images, whole ? images.length : 5)}.`]
      : []),
    ...sorted.flatMap((note) => (note.kind === "images" && note.text ? [note.file + ": " + note.text] : [])),
    ...(letters.length
      ? [
          `Some letters in ${names(letters, whole ? letters.length : 5)} were guessed, because the text is not UTF-8. Words with umlauts or accents can be missed.`,
        ]
      : []),
  ]
}

/** What the user sees on a search that left something out: a few words, and every file by name. */
export const warning = (
  input: readonly Note[],
  general: readonly string[] = [],
  archives: readonly string[] = [],
  pattern = "",
): Warning | undefined => {
  const details = [...general, ...notes(input, true), ...archives]
  if (!details.length) return
  const count = (kinds: readonly Note["kind"][]) =>
    new Set(input.flatMap((note) => (kinds.includes(note.kind) ? [note.file] : []))).size
  const files = (count: number) => (count === 1 ? "1 file" : `${count} files`)
  const [missed, part] = [count(["unread", "type"]), count(["part"])]
  // A folder that couldn't be opened can have any number of files.
  if (input.some((note) => "text" in note && note.text === closed))
    return { summary: "Some files not searched", details }
  if (missed) return { summary: `${files(missed)} not searched${part ? `, ${part} in part` : ""}`, details }
  if (part) return { summary: `${files(part)} searched in part`, details }
  if (general.length) return { summary: "Some files not searched", details }
  const letters = guessed.slice(0, -1)
  // Text in plain English letters is found whatever the others were guessed to be.
  if (/[^\x00-\x7f]/.test(pattern) && input.some((note) => note.kind === "letters"))
    return { summary: letters, details }
  if (archives.includes(historicalSource)) return { summary: "Historical sources", details }
  if (archives.length) return { summary: "Archive folders not searched", details }
  if (input.every((note) => note.kind === "letters")) return { summary: letters, details, minor: true }
  return { summary: "Some details not searched", details, minor: true }
}

/** The same for a document that was read. `seen` means that the model was given its pages to look at. */
export const partial = (
  warnings: readonly string[],
  details: readonly string[],
  seen: boolean,
): Warning | undefined => {
  if (!details.length) return
  if (seen || warnings.every(minor)) return { summary: "Some details not read", details, minor: true }
  return { summary: "Some content not read", details }
}

/** One warning for a tool that has more than one. The headline leaves out a minor one if there is another. */
export const joined = (...all: readonly (Warning | undefined)[]): Warning | undefined => {
  const warnings = all.filter((warning) => warning !== undefined)
  if (!warnings.length) return
  const main = warnings.filter((warning) => !warning.minor)
  const [first, ...rest] = (main.length ? main : warnings.slice(0, 1)).map((warning) => warning.summary)
  return {
    summary: [first, ...rest.map((text) => text.charAt(0).toLowerCase() + text.slice(1))].join(", "),
    details: warnings.flatMap((warning) => warning.details),
    ...(!main.length && { minor: true as const }),
  }
}
