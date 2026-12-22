export * as Workbook from "./log.js"

import type { Project } from "@opencode/schema/project"
import { Schema } from "effect"
import { Template } from "./template.js"

const text = Schema.NonEmptyString.check(Schema.isMaxLength(32767))
const row = Schema.Int.check(Schema.isGreaterThan(0))
type Field = keyof typeof Template.columns
export const fields = Object.keys(Template.columns) as Field[]
export const Proposal = Schema.Struct({
  project: Schema.optional(text),
  undated: Schema.optional(Schema.Boolean),
  headings: Schema.optional(Schema.Array(Schema.Literals(fields))),
  edits: Schema.optional(Schema.Array(Schema.Struct({ cell: text, value: text }))),
  append: Schema.optional(
    Schema.Array(
      Schema.Struct({
        question: text,
        number: Schema.optional(Schema.Union([row, text])),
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
const Cells = Schema.Record(Schema.String, Schema.NullOr(Schema.Union([Schema.String, Schema.Number])))
export const Sheet = Schema.Struct({
  name: Schema.String,
  visibility: Schema.Literals(["visible", "hidden", "veryHidden"]),
  editable: Schema.Boolean,
  internal: Schema.Boolean,
  // The first and last column and row of each table, and whether the last row has its totals. Those cells are left out
  // below.
  tables: Schema.Array(
    Schema.Struct({
      columns: Schema.Tuple([Schema.String, Schema.String]),
      rows: Schema.Tuple([Schema.Number, Schema.Number]),
      totals: Schema.Boolean,
    }),
  ),
  // The merged cells that have a value.
  merged: Schema.Array(Schema.String),
  // Every formula cell. The cells of a column that have the same formula, as if it were filled down, are together.
  formulas: Schema.Array(Schema.Array(Schema.String)),
  // The cells with content in a hidden row or column. They only help to find free rows, columns and numbers and to
  // compare questions, and the model never sees them.
  hidden: Cells,
  // The first and last of each run of hidden rows and columns, with or without content.
  hiddenRows: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
  hiddenColumns: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  cells: Cells,
})
type Sheet = typeof Sheet.Type
const isHidden = (sheet: Sheet, row: number) => sheet.hiddenRows.some(([first, last]) => first <= row && row <= last)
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
for (const key of fields) aliases.set(normalize(Template.columns[key]), key)

export function blank() {
  const headings = Object.values(Template.columns).map((v, i) => [String.fromCharCode(69 + i) + "5", v])
  const cells = { E3: "Project []", ...Object.fromEntries(headings) }
  const sheet = {
    visibility: "visible",
    editable: true,
    internal: false,
    tables: [],
    merged: [],
    formulas: [],
    hidden: {},
    hiddenRows: [],
    hiddenColumns: [],
  } as const
  return log([{ ...sheet, name: Template.sheet, cells }])
}

const split = (cell: string) => {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(cell)
  if (!match) throw new Error("Use one exact A1 cell.")
  return { col: match[1]!, row: Number(match[2]) }
}
// The column to the right: Z → AA, AZ → BA.
const nextColumn = (col: string): string => {
  if (!col) return "A"
  if (col.endsWith("Z")) return nextColumn(col.slice(0, -1)) + "A"
  return col.slice(0, -1) + String.fromCharCode(col.charCodeAt(col.length - 1) + 1)
}
const byColumn = (a: string, b: string) => a.length - b.length || a.localeCompare(b)
const covers = ([first, last]: readonly [string, string], col: string) =>
  byColumn(first, col) <= 0 && byColumn(col, last) <= 0
const whole = (value: number) => Number.isSafeInteger(value) && value > 0
// Each row's text cells and the fields they head, by the banker's chosen headings or else the names above.
function read(sheet: Sheet, chosen?: Project.Columns) {
  const names = chosen ? fields.map((key) => [normalize(chosen[key] ?? ""), key] as const) : [...aliases]
  const cells = Object.entries(sheet.cells)
    .map(([address, value]) => ({ ...split(address), value }))
    .sort((a, b) => byColumn(a.col, b.col))
  return Object.entries(Object.groupBy(cells, (c) => c.row)).map(([row, items]) => {
    const texts = items!.flatMap(({ col, value }) =>
      typeof value === "string" && value.trim() ? [{ column: col, text: value }] : [],
    )
    const pairs = texts.flatMap((cell) => {
      const text = normalize(cell.text)
      return names.flatMap(([name, key]) => (name === text ? [{ ...cell, key }] : []))
    })
    return { row: Number(row), items: items!, texts, pairs }
  })
}
type Row = ReturnType<typeof read>[number]
const has = (row: Row | undefined, key: Field) => !!row?.pairs.some((pair) => pair.key === key)
const recognized = (row: Row) => has(row, "question") && (has(row, "answer") || has(row, "number"))

// The row with the most chosen headings. A second one is refused even if a heading was edited in either.
function locate(
  rows: Row[],
  chosen: Project.Columns,
  advice: string,
  hidden: Sheet["hidden"],
  required: readonly Field[],
) {
  const wanted = fields.filter((key) => chosen[key])
  const count = (row: Row) => wanted.filter((key) => has(row, key)).length
  const [best] = rows.toSorted((a, b) => count(b) - count(a) || b.texts.length - a.texts.length)
  const needed = wanted.filter((key) => required.includes(key) || has(best, key))
  const pairs = best?.pairs ?? []
  const repeated = (row: Row) =>
    row.pairs.some((cell) => pairs.some((pair) => pair.key === cell.key && pair.column === cell.column))
  // Half of the headings is enough, in any columns. One of two must be in the same column, because a question's
  // other cells can hold that text.
  const second = (row: Row) =>
    count(row) * 2 >= needed.length && (count(row) > 1 || needed.length === 1 || repeated(row))
  const [upper, lower] = rows.filter((row) => row === best || second(row))
  if (lower) throw new Error(`Rows ${upper!.row} and ${lower.row} both contain the Q&A log headings. Remove one.`)
  for (const key of needed) {
    const [cell, other] = pairs.filter((pair) => pair.key === key)
    const heading = `The "${chosen[key]}" heading`
    if (!cell) {
      const same = (value: unknown) => normalize(`${value}`) === normalize(chosen[key]!)
      const unhide = Object.values(hidden).some(same) ? "If its column is hidden, unhide it in Excel. " : ""
      throw new Error(`${heading} is missing. ${unhide}${advice}`)
    }
    if (other) throw new Error(`${heading} appears twice. Rename one in Excel.`)
    if (pairs.some((pair) => pair.key !== key && pair.column === cell.column))
      throw new Error(`${heading} is chosen for two columns. Choose a different heading for each.`)
  }
  return best!
}

// Only the cells that are typed and not merged.
const typed = (sheet: Sheet, formulas = sheet.formulas.flat()) => ({
  ...sheet,
  cells: { ...sheet.cells, ...Object.fromEntries([...sheet.merged, ...formulas].map((cell) => [cell, null])) },
})
const hidden = {
  visible: undefined,
  hidden: "This sheet is hidden. Unhide it in Excel.",
  veryHidden:
    "This sheet is hidden and Excel's Unhide menu doesn't list it. Ask whoever made the workbook to unhide it.",
}
const locked = "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel."
const access = (sheet: Sheet, columns: Partial<Record<Field, string>>) => {
  const at = (key: Field, n: number) => (columns[key] ? columns[key] + n : "")
  // Only spaces look blank in Excel.
  const get = (key: Field, n: number) => String(sheet.cells[at(key, n)] ?? "").replace(/^\s+$/, "")
  // Only text is a question. A number or date in its column is a count or a note. Other tables aren't part of the log.
  const asked = (header: number) => {
    const others = sheet.tables.filter(
      (table) => covers(table.columns, columns.question!) && table.rows[0] > header + 1,
    )
    return Object.entries(sheet.cells)
      .map(([cell, value]) => ({ ...split(cell), value }))
      .filter(({ col, row }) => col === columns.question && row > header)
      .filter(({ row }) => !others.some(({ rows: [top, bottom] }) => top <= row && row <= bottom))
      .filter(({ value }) => typeof value === "string")
      .filter(({ value }) => String(value).trim() && !isExact(String(value)))
      .map(({ row }) => row)
      .sort((a, b) => a - b)
  }
  return { columns, at, get, asked }
}
export function log(
  book: readonly Sheet[],
  name?: string,
  chosen?: Project.Columns,
  advice = "Add or restore it in Excel, or check the Q&A log columns in Project Settings.",
  renamed = "If it was renamed, choose the log again in Project Settings.",
  required: readonly Field[] = fields,
) {
  if (name && !book.some((sheet) => sheet.name === name))
    throw new Error(`The workbook has no sheet named "${name}". ${renamed}`)
  // A title that is merged or a formula often holds a date, so it can't tell deals apart.
  const evidence = book.map((sheet) => typed(sheet))
  const found = book.flatMap((original, i) => {
    if (name && original.name !== name) return []
    if (name && original.visibility !== "visible") throw new Error(hidden[original.visibility])
    // A log saved without columns can have merged group headings, or formulas that repeat its own.
    const sheet = chosen ? original : typed(original, [])
    const rows = read(sheet, chosen)
    const matches = !chosen
      ? read(evidence[i]!).filter(recognized)
      : chosen.question
        ? [locate(rows, chosen, advice, sheet.hidden, required)]
        : []
    return matches.map(({ row: header, pairs }) => {
      const { columns, at, get, asked } = access(
        sheet,
        Object.fromEntries(pairs.map((pair) => [pair.key, pair.column])),
      )
      if (Object.keys(columns).length !== pairs.length) throw new Error("Clarify duplicate column headings.")
      // Every column with content from the heading row down. Without a heading, its value is null.
      const used = new Set(rows.flatMap(({ row, items }) => (row < header ? [] : items.map((cell) => cell.col))))
      const headings = [...used].sort(byColumn).map((col) => {
        const value = original.cells[col + header] ?? ""
        return { col, value: String(value).trim() ? value : null }
      })
      const questions = asked(header)
      // The other side can hide a column or row that still tells two questions apart. The model never sees these values.
      const everything = { ...sheet, cells: { ...sheet.cells, ...sheet.hidden } }
      const all = access(everything, {
        ...Object.fromEntries(
          read(everything, chosen)
            .find(({ row }) => row === header)!
            .pairs.map((pair) => [pair.key, pair.column]),
        ),
        ...columns,
      })
      const formulas = new Set(sheet.formulas.flat())
      const known = new Map(
        all.asked(header).map((row) => {
          const text = (key: Field) => normalize(all.get(key, row))
          // A formula numbers the rows by their place, so it doesn't tell them apart.
          const number = formulas.has(all.at("number", row)) ? "" : text("number")
          // "TBC" or "n/a" isn't a reference.
          const reference = text("reference").replace(/^(n\/?a|tb[acd]|none|[^\p{L}\p{N}]+)$/u, "")
          return [row, { question: text("question"), number, reference }] as const
        }),
      )
      // Another table on the sheet can repeat a question.
      const elsewhere = new Set(
        Object.entries(everything.cells).flatMap(([cell, value]) => {
          const { col, row } = split(cell)
          const other = sheet.tables.some(
            ({ columns: span, rows: [top, bottom] }) =>
              covers(span, col) && top <= row && row <= bottom && !(covers(span, columns.question!) && known.has(row)),
          )
          return other ? [normalize(`${value}`)] : []
        }),
      )
      const cover = [
        ...new Set(
          evidence.flatMap((source) =>
            Object.entries(source.cells).flatMap(([address, value]) => {
              const location = split(address)
              if ((source.name === sheet.name && location.row >= header) || typeof value !== "string") return []
              const label =
                /^(project(?: name)?|target(?: company)?)\s*[:–—-]\s*(.+)$/i.exec(value.trim()) ??
                /^(project)\s+(?!name\s*$)(.+)$/i.exec(value.trim())
              const field = normalize(label?.[1] ?? value).split(" ")[0]
              if (field !== "project" && field !== "target") return []
              const adjacent = /^[A-Y]$/.test(location.col)
                ? source.cells[nextColumn(location.col) + location.row]
                : undefined
              const identity =
                label?.[2] ??
                (/^(project(?: name)?|target(?: company)?)\s*:?$/i.test(value.trim()) ? adjacent : undefined)
              // Titles go on after the name, such as "Alder - Q&A Log" or "Alder: Responses 18 December".
              const deal = typeof identity === "string" && normalize(identity.split(/\s[-–—]\s|[:,|([]|q&a/i)[0]!)
              return deal ? [field + ": " + deal] : []
            }),
          ),
        ),
      ].sort()
      return { sheet, header, headings, columns, at, get, asked, questions, all, known, elsewhere, cover }
    })
  })
  if (found.length !== 1) throw new Error("Confirm a unique Q&A sheet and headings in Project Settings.")
  return found[0]!
}
// Replies in a returned or sent copy are matched and copied by five columns. Bankers often remove the others, and a copy
// needs only two of the five.
export function copy(file: string, book: readonly Sheet[], name?: string, chosen?: Project.Columns) {
  if (chosen && !chosen.answer) throw new Error("This log has no Answer column, so it can't take replies.")
  try {
    const visible = book.filter((sheet) => sheet.visibility === "visible")
    if (chosen && !name && visible.length > 1)
      throw new Error("This copy has more than one sheet. Name the one with the replies.")
    const ignored = { raised: null, party: null, category: null, status: null, priority: null }
    const columns = chosen && { ...chosen, ...ignored }
    const advice = "Rename that column in this copy to match the log."
    return log(name ? book : visible, name, columns, advice, "Name the sheet with the replies.", ["question", "answer"])
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : error}`)
  }
}
export function describe(sheet: Sheet) {
  const rows = read(sheet).filter((row) => row.texts.length)
  const [first, second] = rows.filter(recognized)
  const headings = (row: Row) => JSON.stringify(row.texts.map((cell) => normalize(cell.text)).sort())
  const header = first ?? rows.find((row) => has(row, "question")) ?? rows.find((row) => row.texts.length >= 3)
  const reason =
    hidden[sheet.visibility] ??
    (!sheet.editable
      ? locked
      : !rows.length
        ? "This sheet has no headings. Choose another sheet."
        : second
          ? `Rows ${first!.row} and ${second.row} ${
              // The log is saved by its headings, so they must differ.
              headings(first!) === headings(second)
                ? "have the same headings. Remove one in Excel."
                : "both look like heading rows. Remove one, or choose the row."
            }`
          : !has(header, "question")
            ? "No Question column was found. Choose the heading row and columns."
            : undefined)
  return {
    name: sheet.name,
    // The helper lists a hidden sheet as not editable.
    usable: sheet.editable && rows.length > 0,
    reason,
    header: header?.row,
    second: second?.row,
    rows: rows
      .filter((row, i) => i < 20 || row === header || row === second)
      .map(({ row, texts, pairs }) => {
        // A field that two columns match is left to the banker.
        const single = pairs.filter(({ key }) => pairs.filter((pair) => pair.key === key).length === 1)
        const columns: Partial<Project.Columns> = Object.fromEntries(single.map(({ key, text }) => [key, text]))
        return { row, cells: texts.map((cell) => cell.text), columns }
      }),
  }
}

// Excel's rules for a sheet name.
export const allowedName = (sheet: string) => sheet.length <= 31 && !/[\\/?*:\[\]\x00-\x1f]/.test(sheet)

// Reads the sheet and columns chosen for the log, or throws the reason why they can't be used.
export function checkLog(book: readonly Sheet[], name: string, chosen?: Project.Columns, advice?: string) {
  const sheet = book.find((sheet) => sheet.name === name)
  if (sheet) {
    if (!allowedName(name)) throw new Error("The name of this sheet isn't allowed in Excel. Rename the sheet.")
    const { usable, reason } = describe(chosen ? sheet : typed(sheet))
    if (reason && (!usable || !chosen)) throw new Error(reason)
  }
  if (chosen && !chosen.question) throw new Error("Choose the Question column.")
  return log(book, name, chosen, advice, "Choose the workbook again.")
}

type Log = ReturnType<typeof log>
// A new row can get the formula of another row, moved to its own cells.
type Value = string | number | { date: string } | { formulaRow: number }
type Change = { cell: string; value: Value; before: string | number; source?: string }

// Some workbooks can't hold a date before 1904, and here it is a typo.
const isExact = (date: string) =>
  date >= "1904" &&
  /^\d{4}-\d\d-\d\d$/.test(date) &&
  Number.isFinite(Date.parse(date)) &&
  new Date(date).toISOString().slice(0, 10) === date
function checkDate(date: string, location: string) {
  if (!isExact(date)) throw new Error(`${location} has an unclear date. Confirm the exact date as YYYY-MM-DD.`)
}

// The number after the last one: 7 gives the largest whole number + 1, Q09 gives Q10 and 1.01 gives 1.02. Numbers in use
// are skipped. Only the banker knows what follows others, such as a real number 1.1.
function nextNumber(used: readonly (string | number)[]) {
  const last = used.at(-1) ?? 0
  const largest = used.reduce<number>((max, n) => (Number.isSafeInteger(n) ? Math.max(max, Number(n)) : max), 0)
  const text = typeof last === "string" ? last.trim() : Number.isSafeInteger(last) ? `${largest}` : ""
  const digits = /\d+$/.exec(text)?.[0]
  if (!digits) return undefined
  const taken = new Set(used.map((n) => normalize(`${n}`)))
  let value = BigInt(digits)
  let next: string
  do next = text.slice(0, -digits.length) + `${++value}`.padStart(digits.length, "0")
  while (taken.has(normalize(next)))
  return typeof last === "string" ? next : Number(next)
}

type Known = Record<"question" | "number" | "reference", string>
const unmatched = "no single matching question"
const conflict = "the files have different references or numbers"

// The other side often fills in, completes or clears the reference. Each part of the shorter one must start a part of the
// other, in the same order: "VDR/4.2.1 Leases.pdf" completes "4.2 Leases", but "4.21 Leases" and "1.4.2 Leases" don't.
function completes(a: string, b: string) {
  const [short, long] = (a.length < b.length ? [a, b] : [b, a]).map(
    (reference) => reference.match(/([\p{L}\p{N}.]|(?<=\p{N})[-_](?=\p{N}))+/gu) ?? [],
  )
  return short!.every((part) => {
    const at = long!.findIndex(
      (other) => other.startsWith(part) && !/^[\p{L}\p{N}]{2}/u.test(other.slice(part.length - 1)),
    )
    return at >= 0 && long!.splice(0, at + 1)
  })
}

// Why a question of one file isn't shown to be the one of another, if so. The same words can ask for another document.
function difference(a: Log, x: Known, b: Log, y: Known, renumbered = false) {
  if (x.question !== y.question) return unmatched
  const same = x.reference === y.reference
  const numbers = x.number && y.number ? x.number === y.number : undefined
  const rows = (log: Log) => [...log.known.values()].filter(({ question }) => question === x.question)
  const other = a.elsewhere.has(x.question) || b.elsewhere.has(x.question)
  if (!other && rows(a).length === 1 && rows(b).length === 1) {
    if (same && (x.reference || renumbered)) return undefined
    return numbers !== false && completes(x.reference, y.reference) ? undefined : conflict
  }
  // Then the reference must be the same, or the number if both have none, and no other row may fit. One with the same
  // number may, unless the other file has its reference too, or the log got it after sending.
  const single = (log: Log, { number, reference }: Known, peer: Log) =>
    rows(log).filter((k) => {
      if (k.reference === reference) return true
      if (!number || k.number !== number || !completes(k.reference, reference)) return false
      return k.reference ? !rows(peer).some((row) => row.reference === k.reference) : !renumbered
    }).length === 1
  const shown = other
    ? x.reference && numbers
    : x.reference || (numbers && a.all.columns.reference && b.all.columns.reference)
  return same && shown && single(a, y, b) && single(b, x, a) ? undefined : unmatched
}

// Why row `from` of the copy doesn't answer row `to` of the log, if so. The lead identifies the rows. Never select a
// row by its position or displayed number.
function mismatch(working: Log, returned: Log, sent: Log | undefined, from: number, to: number, prior?: number) {
  const visible = (log: Log, row = 0) => (log.questions.includes(row) ? log.known.get(row) : undefined)
  const [theirs, ours] = [visible(returned, from), visible(working, to)]
  if (!theirs || !ours) return unmatched
  if (!sent) return difference(returned, theirs, working, ours)
  const original = visible(sent, prior)
  if (!original) return unmatched
  const reason = difference(returned, theirs, sent, original)
  if (reason) return reason
  if (ours.question !== original.question) return "the question changed since the sent copy"
  if (original.reference && !ours.reference) return conflict
  const change = difference(sent, original, working, ours, true)
  return change ?? (completes(theirs.reference, ours.reference) ? undefined : conflict)
}

// Returns the cells to write, or a short reason to leave the reply out.
function transfer(working: Log, returned: Log, sent: Log | undefined, from: number, to: number, prior?: number) {
  const reply = returned.get("answer", from)
  if (!reply) return []
  const reason = mismatch(working, returned, sent, from, to, prior)
  if (reason) return reason
  const keys = ["answer", "date"] as const
  if (sent && keys.some((k) => sent.get(k, prior!) && sent.get(k, prior!) !== working.get(k, to)))
    return "the log's reply changed since the sent copy"
  const cells = working.sheet.cells
  const formulas = working.sheet.formulas.flat()
  const answer = working.at("answer", to)
  const recorded = working.get("answer", to)
  if (recorded && recorded !== reply) return "the log has another answer"
  if (!recorded && (cells[answer] === null || formulas.includes(answer))) return `${answer} is merged or a formula`
  const dated = working.at("date", to)
  const date = formulas.includes(dated) ? "" : returned.get("date", from)
  const usable = dated && cells[dated] !== null && isExact(date)
  const recordedDate = working.get("date", to)
  if (usable && recordedDate && recordedDate !== date) return "the log has another date"
  const source = (key: Field, note?: string | false) => {
    const numbers = [returned.get("number", from), working.get("number", to)].filter(Boolean).join(" → ")
    const [reference, theirs] = [working.get("reference", to), returned.get("reference", from)]
    const changed =
      returned.columns.reference &&
      normalize(theirs) !== normalize(reference) &&
      `their reference: ${theirs ? `"${theirs}"` : "none"}`
    const asked = [numbers && `No. ${numbers}`, working.get("question", to), reference, changed, note]
    return [`${returned.sheet.name}!${returned.at(key, from)}`, ...asked].filter(Boolean).join(" · ")
  }
  const left = date && !usable && !recordedDate && `date "${date}" left out`
  return [
    ...(recorded ? [] : [{ cell: answer, value: reply, source: source("answer", left) }]),
    ...(usable && !recordedDate ? [{ cell: dated, value: date, source: source("date") }] : []),
  ]
}

// The replies that the model can't see, or whose question it can't see in the log, and where the row is hidden.
function unseen(working: Log, returned: Log) {
  const questions = Map.groupBy(working.asked(working.header), (row) => normalize(working.get("question", row)))
  return [...returned.known].flatMap(([row, { question }]) => {
    const reply = returned.all.get("answer", row)
    const same = questions.get(question) ?? []
    if (!reply || same.some((to) => working.get("answer", to) === reply)) return []
    if (isHidden(returned.sheet, row)) return [{ row, place: "copy" }]
    return same.length && same.every((to) => isHidden(working.sheet, to)) ? [{ row, place: "log" }] : []
  })
}

// The hidden rows and columns with content, such as "rows 7–9 and 12, column H".
function whereHidden(sheet: Sheet, hidden: ReturnType<typeof split>[]) {
  const row = sheet.hiddenRows.filter(([first, last]) => hidden.some((cell) => first <= cell.row && cell.row <= last))
  const column = sheet.hiddenColumns.filter((span) => hidden.some(({ col }) => covers(span, col)))
  const places = Object.entries({ row, column }).flatMap(([name, spans]) => {
    if (!spans.length) return []
    const all = spans.map(([first, last]) => (first === last ? `${first}` : `${first}–${last}`))
    const shown = all.length > 9 ? [...all.slice(0, 8), `${all.length - 8} more`] : all
    const several = all.length > 1 || all[0]!.includes("–")
    return `${name}${several ? "s" : ""} ${new Intl.ListFormat("en-GB").format(shown)}`
  })
  return places.join(", ")
}

export function prepare(
  { working, returned, sent, create }: { working: Log; returned?: Log; sent?: Log; create?: boolean },
  input: typeof Proposal.Type,
  today: string,
) {
  const { sheet, header } = working
  const cells = { ...sheet.cells, ...sheet.hidden }
  const formulas = new Set(sheet.formulas.flat())
  const hidden = Object.keys(sheet.hidden)
    .map(split)
    .filter(({ row }) => row >= header)
  // What is unusual about the batch, for the model and the approval prompt.
  const notes: string[] = []
  if (hidden.length && (input.append?.length || input.headings?.length))
    notes.push(`Hidden in this sheet: ${whereHidden(sheet, hidden)}`)
  const changes: Change[] = []
  const columns = { ...working.columns }
  const untitled = working.headings.find(
    ({ col, value }) =>
      typeof value !== "string" && working.questions.some((row) => whole(Number(sheet.cells[col + row]))),
  )
  const titled = working.headings.filter((cell) => cell.value !== null)
  let end = [...titled, ...hidden].toSorted((a, b) => byColumn(a.col, b.col)).at(-1)!.col
  for (const key of input.headings ?? []) {
    const value = Template.columns[key]
    const same = (text: unknown) => normalize(`${text}`) === normalize(value)
    const used = columns[key] ?? working.headings.find((cell) => same(cell.value))?.col
    const unseen = hidden.find(({ col, row }) => row === header && same(cells[col + row]))?.col
    if (used || unseen)
      throw new Error(
        `${sheet.name}!${used ?? unseen}${header} is already the ${value} heading. ${used ? "" : "Unhide its column in Excel. "}The banker can check the Q&A log columns in Project Settings.`,
      )
    if (key === "number" && untitled)
      throw new Error(
        `Column ${untitled.col} has numbers but no heading in row ${header}. Give it one in Excel. If these are the question numbers, also choose it in Project Settings.`,
      )
    // Notes without a heading must not become the new column's values.
    do end = nextColumn(end)
    while (working.headings.some((cell) => cell.col === end) || sheet.hiddenColumns.some((span) => covers(span, end)))
    if (end === "XFE")
      throw new Error("There is no visible free column to the right of the log. Unhide one in Excel to add a heading.")
    columns[key] = end
    changes.push({ cell: end + header, value, before: "" })
  }
  // The rest of the batch can use the new columns.
  const w = { ...working, ...access({ ...sheet, cells }, columns) }
  if (!sheet.editable) throw new Error(locked)
  if (
    (returned && (create || input.edits || input.append || input.headings)) ||
    (!returned && (input.transfers || sent))
  )
    throw new Error("Use only inspected transfers for a return.")
  if (returned && !w.columns.answer)
    throw new Error(
      "This log has no Answer column, so it can't take replies. Inspect the log without the return, add the heading, save, then compare again.",
    )
  for (const [name, copy] of Object.entries({ returned, sent })) {
    if (!copy) continue
    const same = ["project", "target"].map((kind) => {
      const [ours, theirs] = [w, copy].map((log) => log.cover.filter((deal) => deal.startsWith(kind)))
      return ours!.length && theirs!.length ? ours!.some((deal) => theirs!.includes(deal)) : undefined
    })
    if (same.includes(false))
      throw new Error(`The log and the ${name} copy name different deals. Select the correct workbooks.`)
    if (!same.includes(true)) notes.push(`Deal not checked: the log or the ${name} copy doesn't name it`)
  }
  const targets = new Set<string>()
  const dates = [w.columns.raised, w.columns.date]
  const fallback = input.undated ? undefined : today
  const add = (cell: string, value: string | number | { formulaRow: number }, source?: string) => {
    const before = cells[cell] ?? ""
    if (!cell || String(value).trim() === "" || cells[cell] === null || targets.has(cell))
      throw new Error(
        `${sheet.name}!${cell || "(missing cell)"} can't be written. It may be merged, repeated or unsupported, or the new value is blank. Confirm one writable cell for each change.`,
      )
    targets.add(cell)
    if (before === value) return
    changes.push({ cell, value: dates.includes(split(cell).col) ? { date: String(value) } : value, before, source })
  }
  if (input.project && !create)
    throw new Error("This log already has its title. Leave out project. The banker can change the title in Excel.")
  if (create) {
    const project = input.project?.trim().replace(/^project(\s+|$)/i, "")
    if (!project) throw new Error("This log is new. Supply project, the name for its title, such as Alder.")
    add("E3", `Project ${project}`)
  }
  const edits = input.edits ?? []
  for (const edit of edits) {
    const { col, row } = split(edit.cell)
    const field = fields.find((k) => w.columns[k] === col)
    if (!field || !["question", "answer", "date", "status"].includes(field) || !w.questions.includes(row))
      throw new Error(
        `${edit.cell} is outside an existing request or supported heading. Confirm the sheet row and column.`,
      )
    if (field === "date") checkDate(edit.value, edit.cell)
    if ((field === "answer" || field === "date") && w.get(field, row) && w.get(field, row) !== edit.value)
      throw new Error(`${edit.cell} already records an exchange. Preserve it and append a follow-up.`)
    add(edit.cell, edit.value)
    if (!fallback || field !== "answer" || w.get(field, row)) continue
    const date = w.at("date", row)
    const blank = !w.get("date", row) && !formulas.has(date)
    if (date && blank && !edits.some((other) => other.cell === date)) add(date, fallback)
  }
  const missed = returned ? unseen(w, returned) : []
  for (const { row, place } of missed) notes.push(`Not copied: returned row ${row} · the row is hidden in the ${place}`)
  for (const t of input.transfers ?? []) {
    if (missed.some(({ row }) => row === t.from)) continue
    if (t.sent !== undefined && !sent)
      throw new Error(
        `Returned row ${t.from} refers to sent row ${t.sent}. Inspect the sent workbook or remove the sent row.`,
      )
    const reply = transfer(w, returned!, sent, t.from, t.to, t.sent)
    if (typeof reply === "string") notes.push(`Not copied: returned row ${t.from} · ${reply}`)
    else for (const c of reply) add(c.cell, c.value, c.source)
  }
  const questions = w.asked(header)
  if (input.append?.length) {
    // The log's own table, unless visible questions are below it already.
    const visible = questions.findLast((row) => !(w.at("question", row) in sheet.hidden)) ?? header
    const table = sheet.tables.find(
      ({ columns, rows: [top, bottom] }) =>
        covers(columns, w.columns.question!) && top <= header + 1 && visible <= bottom,
    )
    const last = questions.findLast((row) => !table || row <= table.rows[1]) ?? header
    // In an empty log, the row below the headings can hold prepared formulas.
    const first = new Set(questions.length ? questions : [header + 1])
    // Two equal formulas below typed numbers are numbers too. A count stands alone.
    const numbering = (same: readonly string[]) =>
      same.map(split).filter(({ col, row }) => col === w.columns.number && row > last).length > 1
    const filledDown = new Set(
      sheet.formulas.filter((same) => same.some((cell) => first.has(split(cell).row)) || numbering(same)).flat(),
    )
    // A formula filled down from a question isn't content, nor is a status beside a number that is one.
    const content = Object.entries(cells)
      .map(([cell, value]) => ({ cell, value, ...split(cell) }))
      .filter(({ cell, row }) => row > last && !filledDown.has(cell))
      .filter(({ col, row }) => col !== w.columns.status || !filledDown.has(w.at("number", row)))
      .filter(({ value }) => value === null || String(value).trim())
      .sort((a, b) => a.row - b.row)
    const numbered = questions.filter((row) => w.get("number", row))
    const numbers = (rows: number[]) => rows.map((row) => cells[w.at("number", row)]!)
    // The questions of a log without numbers get theirs below.
    const used = numbered.length ? numbers(numbered) : questions.map((_, i) => i + 1)
    const inUse = (number: unknown) => used.some((n) => normalize(`${n}`) === normalize(`${number}`))
    // A row with only an unused number like the log's, and maybe a status, was prepared. A formula is a count.
    const kind = (number: unknown) => normalize(`${number}`).replace(/\d+$/, "")
    const candidates = content
      .filter(({ cell, col }) => col === w.columns.number && !formulas.has(cell))
      .filter(({ value }) => /\d\s*$/.test(`${value}`))
    // In a log without questions, a number directly below the headings shows the kind.
    const current = kind(used.at(-1) ?? candidates.find(({ row }) => row === header + 1)?.value ?? "")
    const prepared = candidates.filter(({ value }) => kind(value) === current && !inUse(value)).map(({ row }) => row)
    const below = content.filter(
      ({ col, row }) => !prepared.includes(row) || (col !== w.columns.number && col !== w.columns.status),
    )
    const blocked = below.find(({ cell }) => !(cell in sheet.hidden))
    if (blocked)
      throw new Error(
        `${sheet.name}!${blocked.cell} has content below the last question. Move or delete it in Excel first.`,
      )
    // It would keep the new questions out of the table, a total would be continued as their formula, or another table
    // would take them in.
    const under = below.find(
      ({ cell, col, row }) =>
        (table && covers(table.columns, col) && (row > table.rows[1] || formulas.has(cell))) ||
        sheet.tables.some(
          ({ columns, rows: [top, bottom] }) =>
            covers(columns, w.columns.question!) && last < top && top <= row && row <= bottom,
        ),
    )?.row
    if (under)
      throw new Error(
        `${isHidden(sheet, under) ? `Hidden row ${under} has` : `Row ${under} has hidden`} content ${table ? "directly below the table" : "below the last question"}. Move or delete it in Excel first.`,
      )
    const free = (below.at(-1)?.row ?? last) + 1
    const start = prepared.find((row) => row >= free) ?? free
    const end = start + input.append.length - 1
    // The helper moves the totals row of the log's own table down if the new questions don't fit above it.
    const moved = table?.totals && start <= table.rows[1] && table.rows[1] <= end && table.rows[1]
    if (moved) notes.push(`The totals row moves down to row ${end + 1}`)
    used.unshift(...numbers(prepared))
    if (!numbered.length)
      for (const [i, row] of questions.entries()) {
        const cell = w.at("number", row)
        if (cell && cells[cell] !== null && !formulas.has(cell)) add(cell, i + 1)
      }
    for (const [i, entry] of input.append.entries()) {
      const row = start + i
      if (isHidden(sheet, row) && row !== moved) notes.push(`New question in hidden row ${row}`)
      const kept = prepared.includes(row) ? numbers([row])[0] : undefined
      // The model never sees a hidden number.
      const keeps =
        kept === undefined ? undefined : `keeps ${w.at("number", row) in sheet.hidden ? "its number" : `No. ${kept}`}`
      const number = kept ?? entry.number ?? nextNumber(used)
      if (kept === undefined && inUse(number))
        throw new Error(`Question number ${number} is already in use. Supply another, or leave it out.`)
      if (entry.raised) checkDate(entry.raised, `Append row ${row}`)
      const values = { number, status: "Open", ...entry, raised: entry.raised ?? fallback }
      for (const [key, value] of Object.entries(values)) {
        const cell = w.at(key as Field, row)
        const supplied = entry[key as keyof typeof entry] !== undefined
        if (!cell && supplied)
          throw new Error(
            `Append row ${row} has no ${key} heading. Propose it in headings if the sheet has none, or omit the optional field.`,
          )
        const own = ["number", "status"].includes(key)
        const formula = formulas.has(cell) && (own || key === "raised")
        const filled = formula || (own && w.get(key as Field, row))
        // A status can be typed over in single questions. A typed number is continued instead.
        const from = questions.findLast((row) => formulas.has(w.at(key as Field, row)))
        const copied = !filled && own && from && (key === "status" || from === last)
        if ((filled || copied) && supplied && `${value}` !== w.get(key as Field, row))
          notes.push(`${sheet.name}!${cell} keeps its ${formula || copied ? "formula" : "number"} instead of ${value}`)
        if (!cell || filled) continue
        if (copied) {
          add(cell, { formulaRow: from })
          continue
        }
        if (key === "number" && value === undefined) {
          const source = numbered.at(-1) ?? 0
          const secret = isHidden(sheet, source) && used.at(-1) === numbers([source])[0]
          throw new Error(
            `The last question number is ${secret ? `in hidden row ${source}` : used.at(-1)}, so the app can't tell the next one. Ask the banker, then supply number.`,
          )
        }
        if (value !== undefined) add(cell, value, key === "question" ? keeps : undefined)
      }
      if (number !== undefined) used.push(number)
    }
    const blank = (["party", "category", "priority"] as const).filter(
      (key) => w.columns[key] && input.append!.some((entry, i) => !entry[key] && !formulas.has(w.at(key, start + i))),
    )
    const names = blank.map((key) => cells[w.at(key, header)] ?? Template.columns[key])
    if (names.length) notes.push(`Left blank in new questions: ${names.join(", ")}`)
  }
  const asked = new Map(questions.map((row) => [row, w.get("question", row)]))
  const written = changes.filter(({ cell }) => split(cell).col === w.columns.question && split(cell).row > header)
  for (const { cell, value } of written) asked.set(split(cell).row, String(value))
  for (const change of written) {
    const { row } = split(change.cell)
    const twin = [...asked].find(([n, text]) => n !== row && normalize(text) === normalize(asked.get(row)!))
    const same = twin && `Same question as ${isHidden(sheet, twin[0]) ? "hidden " : ""}row ${twin[0]}`
    change.source = [change.source, same].filter(Boolean).join(" · ") || undefined
  }
  const own = Object.values(working.columns).map((col) => col + header)
  return { changes, header, own, append: input.append?.length ?? 0, notes }
}
