export * as Workbook from "./log.js"

import { Schema } from "effect"

const text = Schema.NonEmptyString.check(Schema.isMaxLength(32767))
const row = Schema.Int.check(Schema.isGreaterThan(0))
export const Proposal = Schema.Struct({
  edits: Schema.optional(Schema.Array(Schema.Struct({ cell: text, value: text }))),
  append: Schema.optional(
    Schema.Array(
      Schema.Struct({
        question: text,
        row: Schema.optional(row),
        number: Schema.optional(row),
        priority: Schema.optional(text),
        category: Schema.optional(text),
        reference: Schema.optional(text),
        raised: Schema.optional(text),
        party: Schema.optional(text),
      }),
    ),
  ),
  transfers: Schema.optional(Schema.Array(Schema.Struct({ from: row, to: row, sent: Schema.optional(row) }))),
})
export const Sheet = Schema.Struct({
  name: Schema.String,
  editable: Schema.Boolean,
  internal: Schema.Boolean,
  cells: Schema.Record(Schema.String, Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
})
type Sheet = typeof Sheet.Type
export const headers = [
  "Number",
  "Date of Question",
  "Asking Party / Firm",
  "Category",
  "Status",
  "Priority",
  "Question / Request",
  "Answer",
  "VDR Reference Folder / referenced file",
  "Response Date",
]
const fields = [
  "number",
  "raised",
  "party",
  "category",
  "status",
  "priority",
  "question",
  "answer",
  "reference",
  "date",
] as const
type Field = (typeof fields)[number]
const normalize = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase()
const aliases = new Map<string, Field>([
  ["request id", "number"],
  ["id", "number"],
  ["no.", "number"],
  ["#", "number"],
  ["question", "question"],
  ["request", "question"],
  ["response", "answer"],
  ["reply", "answer"],
  ["asking party", "party"],
  ["date raised", "raised"],
  ["file reference", "reference"],
  ["vdr reference", "reference"],
  ["reference", "reference"],
  ["date replied", "date"],
  ["date of response", "date"],
])
headers.forEach((heading, i) => aliases.set(normalize(heading), fields[i]!))

export function blank(name = "Q&A") {
  return log(
    [
      {
        name,
        editable: true,
        internal: false,
        cells: Object.fromEntries(headers.map((v, i) => [String.fromCharCode(65 + i) + "1", v])),
      },
    ],
    name,
  )
}

const split = (cell: string) => {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(cell)
  if (!match) throw new Error("Use one exact A1 cell.")
  return { col: match[1]!, row: Number(match[2]) }
}
export function log(book: readonly Sheet[], name?: string) {
  const found = book.flatMap((sheet) => {
    if (name && sheet.name !== name) return []
    const cells = Object.entries(sheet.cells).map(([address, value]) => ({ ...split(address), value }))
    const rows = Object.entries(Object.groupBy(cells, (c) => c.row))
    return rows.flatMap(([r, items]) => {
      const pairs = items!.flatMap(({ col, value }) => {
        const key = typeof value === "string" && aliases.get(normalize(value))
        return key ? [[key, col] as const] : []
      })
      const columns: Partial<Record<Field, string>> = Object.fromEntries(pairs)
      if (!columns.question || !(columns.answer || columns.number)) return []
      if (Object.keys(columns).length !== pairs.length) throw new Error("Clarify duplicate column headings.")
      const at = (key: Field, n: number) => (columns[key] ? columns[key] + n : "")
      const get = (key: Field, n: number) => String(sheet.cells[at(key, n)] ?? "")
      const data = rows
        .filter(([, items]) => items!.some((c) => c.value === null || String(c.value).trim()))
        .map(([n]) => Number(n))
        .filter((n) => n > Number(r))
      const questions = data.filter((n) => get("question", n).trim())
      const cover = [
        ...new Set(
          book.flatMap((source) =>
            Object.entries(source.cells).flatMap(([address, value]) => {
              const location = split(address)
              if ((source === sheet && location.row >= Number(r)) || typeof value !== "string") return []
              const label =
                /^(project(?: name)?|target(?: company)?)\s*[:–—-]\s*(.+)$/i.exec(value.trim()) ??
                /^(project)\s+(?!name\s*$)(.+)$/i.exec(value.trim())
              const field = normalize(label?.[1] ?? value).split(" ")[0]
              if (field !== "project" && field !== "target") return []
              const adjacent = /^[A-Y]$/.test(location.col)
                ? source.cells[String.fromCharCode(location.col.charCodeAt(0) + 1) + location.row]
                : undefined
              const identity =
                label?.[2] ??
                (/^(project(?: name)?|target(?: company)?)\s*:?$/i.test(value.trim()) ? adjacent : undefined)
              return typeof identity === "string" && normalize(identity) ? [field + ": " + normalize(identity)] : []
            }),
          ),
        ),
      ].sort()
      return [{ sheet, header: Number(r), columns, at, get, data, questions, cover }]
    })
  })
  if (found.length !== 1) throw new Error("Confirm a unique Q&A sheet and headings in Project Settings.")
  return found[0]!
}
export function eligible(sheet: Sheet) {
  if (!sheet.editable) return false
  try {
    log([sheet], sheet.name)
    return true
  } catch {
    return false
  }
}

type Log = ReturnType<typeof log>
type Change = { cell: string; value: string | number; before: string | number; source?: string }

function checkDate(date: string, location: string) {
  if (
    !/^\d{4}-\d\d-\d\d$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    throw new Error(`${location} has an unclear date. Confirm the exact date as YYYY-MM-DD.`)
}

// The lead identifies the two rows. Never select a row by its position or displayed number.
function transfer(working: Log, returned: Log, sent: Log | undefined, from: number, to: number, prior?: number) {
  const location = `Returned row ${from} → working row ${to}${sent ? ` (sent row ${prior ?? "missing"})` : ""}`
  const same = (a: Log, r: number, b: Log, s: number) =>
    ["question", "reference"].every((key) => normalize(a.get(key as Field, r)) === normalize(b.get(key as Field, s)))
  const unique = (log: Log, r: number) =>
    log.questions.includes(r) && log.questions.filter((n) => same(log, n, log, r)).length === 1
  const original = sent ?? working
  const previous = sent ? prior : to
  if (
    !previous ||
    !unique(original, previous) ||
    !unique(working, to) ||
    !unique(returned, from) ||
    !same(returned, from, original, previous)
  )
    throw new Error(
      `${location} is unmatched or has a duplicate. Confirm one matching request and reference in each copy.`,
    )
  if (!working.cover.length && !normalize(returned.get("reference", from)))
    throw new Error(
      `${location} has no cover details or matching document reference. Confirm the deal from the workbook covers or provide a return with the request reference.`,
    )
  if (sent && !same(sent, previous, working, to)) {
    const ref = working.get("reference", to)
    if (
      !ref ||
      ref !== sent.get("reference", previous) ||
      working.get("number", to) !== sent.get("number", previous) ||
      [working, sent].some((log) => log.questions.filter((n) => log.get("reference", n) === ref).length !== 1)
    )
      throw new Error(
        `${location} has a locally edited request without a unique shared reference and number. Confirm the correct exchange before transferring.`,
      )
  }
  const reply = returned.get("answer", from)
  const date = returned.get("date", from)
  if (!reply.trim()) return []
  if (date) checkDate(date, location)
  const keys = ["answer", "date"] as const
  if (keys.some((k) => working.get(k, to) && working.get(k, to) !== returned.get(k, from)))
    throw new Error(
      `${location} conflicts with an existing reply or date. Keep the existing exchange and ask which reply is current.`,
    )
  if (sent && keys.some((k) => sent.get(k, previous) && sent.get(k, previous) !== working.get(k, to)))
    throw new Error(`${location} has changed since the sent copy. Confirm the current exchange before transferring.`)
  return keys.flatMap((key) => {
    const value = returned.get(key, from)
    if (!value || working.get(key, to) === value) return []
    if (!working.at(key, to))
      throw new Error(
        `${location} has no destination ${key} heading. Confirm the correct worksheet in Project Settings.`,
      )
    const source = `${returned.sheet.name}!${returned.at(key, from)} Q${returned.get("number", from)} → local Q${working.get("number", to)} · ${working.get("question", to)} · ${working.get("reference", to)}`
    return [{ cell: working.at(key, to), value, source }]
  })
}

export function prepare(
  { working, returned, sent, create }: { working: Log; returned?: Log; sent?: Log; create?: boolean },
  input: typeof Proposal.Type,
) {
  const w = working
  if (!w.sheet.editable) throw new Error("Protected or unavailable worksheet.")
  if (
    [returned, sent].some(
      (log) => log && (log.cover.length !== w.cover.length || log.cover.some((v, i) => v !== w.cover[i])),
    )
  )
    throw new Error(
      `Hold the entire return${input.transfers?.[0] ? ` from returned row ${input.transfers[0].from}` : ""}. The deal or target evidence is missing or differs. Compare the cover details and select the correct working, returned and sent copies.`,
    )
  if ((returned && (create || input.edits || input.append)) || (!returned && (input.transfers || sent)))
    throw new Error("Use only inspected transfers for a return.")
  const changes: Change[] = []
  const targets = new Set<string>()
  const add = (cell: string, value: string | number, source?: string) => {
    const before = create ? "" : (w.sheet.cells[cell] ?? "")
    if (!cell || String(value).trim() === "" || w.sheet.cells[cell] === null || targets.has(cell))
      throw new Error(
        `${w.sheet.name}!${cell || "(missing cell)"} is blank, repeated or unsupported. Confirm one writable cell for each change.`,
      )
    targets.add(cell)
    if (before !== value) changes.push({ cell, value, before, source })
  }
  if (create) for (const [cell, value] of Object.entries(w.sheet.cells)) add(cell, String(value))
  const revised = new Map<number, string>()
  for (const edit of input.edits ?? []) {
    const { col, row } = split(edit.cell)
    const field = fields.find((k) => w.columns[k] === col)
    if (!field || !["question", "answer", "date", "status"].includes(field) || !w.questions.includes(row))
      throw new Error(
        `${edit.cell} is outside an existing request or supported heading. Confirm the sheet row and column.`,
      )
    if (field === "date") checkDate(edit.value, edit.cell)
    if ((field === "answer" || field === "date") && w.get(field, row) && w.get(field, row) !== edit.value)
      throw new Error(`${edit.cell} already records an exchange. Preserve it and append a follow-up.`)
    if (field === "question" && normalize(edit.value) !== normalize(w.get(field, row))) revised.set(row, edit.value)
    add(edit.cell, edit.value)
  }
  const destinations = new Set<number>()
  const sources = new Set<number>()
  for (const t of input.transfers ?? []) {
    if (destinations.has(t.to))
      throw new Error(`Working row ${t.to} was selected twice. Confirm one returned exchange for that row.`)
    if (sources.has(t.from))
      throw new Error(`Returned row ${t.from} was selected twice. Confirm one working row for that reply.`)
    if (t.sent !== undefined && !sent)
      throw new Error(
        `Returned row ${t.from} refers to sent row ${t.sent}. Inspect the sent workbook or remove the sent row.`,
      )
    destinations.add(t.to)
    sources.add(t.from)
    for (const c of transfer(w, returned!, sent, t.from, t.to, t.sent)) add(c.cell, c.value, c.source)
  }
  const last = w.questions.at(-1) ?? w.header
  const numbers = new Set<number>()
  let largest = 0
  // Compare the final wording without rejecting unrelated, pre-existing repeats.
  const seen = new Map(w.questions.filter((n) => !revised.has(n)).map((n) => [normalize(w.get("question", n)), n]))
  const checkQuestion = (question: string, row: number) => {
    const value = normalize(question)
    const duplicate = seen.get(value)
    if (duplicate !== undefined)
      throw new Error(
        `Request at row ${row} duplicates row ${duplicate}. Confirm which request to keep or supply distinct wording.`,
      )
    seen.set(value, row)
  }
  for (const [row, question] of revised) checkQuestion(question, row)
  if (input.append?.length) {
    if (!w.columns.number || !w.columns.status)
      throw new Error(
        `Append row ${last + 1} needs Number and Status headings. Confirm the worksheet in Project Settings.`,
      )
    const blocked = w.data.find((n) => !w.questions.includes(n))
    if (blocked !== undefined)
      throw new Error(
        `Workbook row ${blocked} contains a footer or other cells outside the request list. Select a log with a clear append boundary.`,
      )
    const gap = w.questions.findIndex((n, i) => n !== w.header + i + 1)
    if (gap !== -1 && input.append.some((entry) => entry.row === undefined || entry.number === undefined))
      throw new Error(
        `Workbook row ${w.header + gap + 1} is a gap. Confirm the exact append rows after row ${last} and the unused request numbers.`,
      )
    for (const row of w.questions) {
      const number = Number(w.get("number", row))
      if (!Number.isSafeInteger(number) || number <= 0 || numbers.has(number))
        throw new Error(
          `Request row ${row} has a missing, invalid or duplicate number. Resolve the numbering in the workbook and compare again.`,
        )
      numbers.add(number)
      largest = Math.max(largest, number)
    }
  }
  for (const [i, entry] of (input.append ?? []).entries()) {
    const row = last + i + 1
    if ((entry.row !== undefined && entry.row !== row) || row > 1048576)
      throw new Error(
        `Cannot append at row ${entry.row ?? row}. Confirm the first available row after the request list.`,
      )
    const number = entry.number ?? largest + 1
    if (!Number.isSafeInteger(number) || number <= 0 || numbers.has(number))
      throw new Error(
        `Append row ${row} has an invalid or duplicate request number. Confirm an unused positive whole number.`,
      )
    numbers.add(number)
    largest = Math.max(largest, number)
    checkQuestion(entry.question, row)
    if (entry.raised) checkDate(entry.raised, `Append row ${row}`)
    add(w.at("number", row), number)
    add(w.at("status", row), "Open")
    for (const [key, value] of Object.entries(entry)) {
      if (key === "row" || key === "number" || value === undefined) continue
      const cell = w.at(key as Field, row)
      if (!cell)
        throw new Error(`Append row ${row} has no ${key} heading. Confirm the sheet or omit the optional field.`)
      add(cell, value)
    }
  }
  return { changes, header: w.header, append: input.append?.length ?? 0 }
}
