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
  notesRow: Schema.optional(row),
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
  // The first and last cell of each merged area. Only its first cell can have a value.
  merged: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  // Every formula cell. The cells of a column that have the same formula, as if it were filled down, are together.
  formulas: Schema.Array(Schema.Array(Schema.String)),
  // The cells and names in the workbook that use a range of rows in this sheet, such as a total, with the last of those
  // rows and the first and last column.
  totals: Schema.Array(Schema.Tuple([Schema.String, Schema.Number, Schema.Tuple([Schema.String, Schema.String])])),
  // The cells with content in a hidden row or column. They only help to find free rows, columns and numbers and to
  // compare questions, and the model never sees them.
  hidden: Cells,
  // The first and last of each run of hidden rows and columns, with or without content.
  hiddenRows: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
  hiddenColumns: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  cells: Cells,
})
type Sheet = typeof Sheet.Type
// The file can leave out the cells of a merged area that have no value.
export const isMerged = (sheet: Sheet, cell: string) => {
  const { col, row } = split(cell)
  return sheet.merged.some((area) => {
    const [first, last] = [split(area[0]), split(area[1])]
    return first.row <= row && row <= last.row && covers([first.col, last.col], col)
  })
}
export const isHidden = (sheet: Sheet, row: number) =>
  sheet.hiddenRows.some(([first, last]) => first <= row && row <= last)
export const normalize = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase()
export const aliases = new Map<string, Field>([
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
    totals: [],
    formulas: [],
    hidden: {},
    hiddenRows: [],
    hiddenColumns: [],
  } as const
  return log([{ ...sheet, name: Template.sheet, cells }])
}

export const split = (cell: string) => {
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
const overlaps = (a: readonly [string, string], b: readonly [string, string]) => covers(a, b[0]) || covers(b, a[0])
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
  cells: {
    ...sheet.cells,
    ...Object.fromEntries([...sheet.merged.map(([first]) => first), ...formulas].map((cell) => [cell, null])),
  },
})
const hidden = {
  visible: undefined,
  hidden: "This sheet is hidden. Unhide it in Excel.",
  veryHidden:
    "This sheet is hidden and Excel's Unhide menu doesn't list it. Ask whoever made the workbook to unhide it.",
}
export const locked = "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel."
const access = (sheet: Sheet, columns: Partial<Record<Field, string>>) => {
  const at = (key: Field, n: number) => (columns[key] ? columns[key] + n : "")
  // Only spaces look blank in Excel.
  const get = (key: Field, n: number) => String(sheet.cells[at(key, n)] ?? "").replace(/^\s+$/, "")
  // The cells with content in one of the log's columns. Other tables aren't part of the log.
  const filled = (key: Field, header: number) => {
    const others = sheet.tables.filter(
      (table) => covers(table.columns, columns.question!) && table.rows[0] > header + 1,
    )
    return Object.entries(sheet.cells)
      .map(([cell, value]) => ({ ...split(cell), value }))
      .filter(({ col, row }) => col === columns[key] && row > header)
      .filter(({ row }) => !others.some(({ rows: [top, bottom] }) => top <= row && row <= bottom))
      .filter(({ value }) => String(value ?? "").trim())
      .sort((a, b) => a.row - b.row)
  }
  // Only text is a question. A number or date in its column is a count or a note.
  const asked = (header: number) =>
    filled("question", header).flatMap(({ row, value }) => (typeof value === "string" && !isExact(value) ? [row] : []))
  return { columns, at, get, filled, asked }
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
      return { sheet, header, headings, columns, at, get, asked, questions, all, cover }
    })
  })
  if (found.length !== 1) throw new Error("Confirm a unique Q&A sheet and headings in Project Settings.")
  return found[0]!
}
// Bankers often remove columns from a copy. It needs only the question and the answer, and the others only help to match.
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
// The helper first inserts these empty rows above this one, as Excel does. The columns are the first and last of the log.
type Insert = { row: number; count: number; columns: readonly [string, string] }
type Prepared = {
  changes: Change[]
  header: number
  own: string[]
  append: number
  insert?: Insert
  notes: string[]
}

// Some workbooks can't hold a date before 1904, and here it is a typo.
export const isExact = (date: string) =>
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

// The hidden rows and columns with content, such as "rows 7–9 and 12, column H".
export function whereHidden(sheet: Sheet, hidden: ReturnType<typeof split>[]) {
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
  { working, create, insert }: { working: Log; create?: boolean; insert?: Insert },
  input: typeof Proposal.Type,
  today: string,
): Prepared {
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
  const noHeading = `Column ${untitled?.col} has numbers but no heading in row ${header}. Give it one in Excel. If these are the question numbers, also choose it in Project Settings.`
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
    if (key === "number" && untitled) throw new Error(noHeading)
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
    const date = typeof value !== "object" && dates.includes(split(cell).col)
    changes.push({ cell, value: date ? { date: String(value) } : value, before, source })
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
  // Only the model can tell a note or a total from a question if its text is in the Question column. The questions of a
  // table end at its totals row, unless there are more numbers below it.
  const rows = w.asked(header)
  const list = sheet.tables.find(
    ({ columns, rows: [top], totals }) => totals && top <= header + 1 && covers(columns, w.columns.question ?? ""),
  )
  const below = list ? list.rows[1] + 1 : Infinity
  const goOn = rows.some((row) => row >= below && w.get("number", row))
  const notesRow = Math.min(input.notesRow ?? Infinity, goOn ? Infinity : below)
  if (notesRow <= header) throw new Error(`The headings are in row ${header}, and notesRow is below the last question.`)
  const questions = rows.filter((row) => row < notesRow)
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
    // The log's columns are beside each other. After an empty one, a legend or a summary can begin.
    const mapped = Object.values(w.columns)
    const titles = Object.keys(cells).flatMap((cell) => (split(cell).row === header ? [split(cell).col] : []))
    const logColumns = [...new Set([...titles, ...mapped])]
      .sort(byColumn)
      .reduce<string[][]>((all, col) => {
        const before = all.at(-1) ?? []
        return nextColumn(before.at(-1) ?? "") === col ? [...all.slice(0, -1), [...before, col]] : [...all, [col]]
      }, [])
      .filter((columns) => columns.some((col) => mapped.includes(col)))
      .flat()
    const span = [logColumns[0]!, logColumns.at(-1)!] as const
    // Text in the margin left of the log belongs to its rows. A question can go beside a legend or a summary on the right.
    const inLog = ({ col }: { col: string }) => logColumns.includes(col) || nextColumn(col) === span[0]
    // Two equal formulas below typed numbers are numbers too, unless they count the same rows.
    const ends = new Map(sheet.totals.map(([cell, end]) => [cell, end]))
    const numbering = (same: readonly string[]) =>
      same.map(split).filter(({ col, row }) => col === w.columns.number && last < row).length > 1 &&
      new Set(same.flatMap((cell) => ends.get(cell) ?? [])).size !== 1
    const filledDown = new Set(
      sheet.formulas
        .filter((same) => inLog(split(same[0]!)) && split(same[0]!).col !== w.columns.question)
        .filter((same) => same.some((cell) => first.has(split(cell).row)) || numbering(same))
        .flat()
        .filter((cell) => split(cell).row < notesRow),
    )
    // The last question or its answer can be merged over the rows below it.
    const base = sheet.merged
      .map(([from, to]) => [split(from), split(to)] as const)
      .filter(([from, to]) => from.row <= last && last < to.row)
      .filter(([from, to]) =>
        (["number", "question", "answer"] as const).some((key) => covers([from.col, to.col], w.columns[key] ?? "")),
      )
      .reduce((row, [, to]) => Math.max(row, to.row), last)
    // A merged area that the questions have too, such as a wide answer, is ready for a new one. The app can't write a
    // merged question.
    const merges = sheet.merged
      .filter(([from]) => first.has(split(from).row))
      .map(([from, to]) => [split(from).col, split(to).col] as const)
      .filter((columns) => !covers(columns, w.columns.question!))
    const wide = sheet.merged
      .filter(([from, to]) => covers([split(from).col, split(to).col], span[0]))
      .map(([from]) => span[0] + split(from).row)
    // A formula filled down from a question isn't content, nor is a status beside a number that is one. Another formula
    // is, also if it is blank now, and so is another merged area.
    const content = [...new Set([...Object.keys(cells), ...sheet.merged.flat(), ...wide])]
      .map((cell) => ({ cell, value: cells[cell] ?? null, ...split(cell) }))
      .filter(({ cell, row }) => row > base && !filledDown.has(cell))
      .filter(({ col, row }) => col !== w.columns.status || !filledDown.has(w.at("number", row)))
      .filter(({ cell, col, value }) => {
        if (formulas.has(cell)) return true
        return value === null ? !merges.some((columns) => covers(columns, col)) : String(value).trim()
      })
      .sort((a, b) => a.row - b.row)
    const numbered = questions.filter((row) => w.get("number", row))
    const numbers = (rows: number[]) => rows.map((row) => cells[w.at("number", row)]!)
    // The questions of a log without numbers get theirs below.
    const used = numbered.length ? numbers(numbered) : questions.map((_, i) => i + 1)
    const equal = (a: unknown, b: unknown) => normalize(`${a}`) === normalize(`${b}`)
    const inUse = (number: unknown) => used.some((n) => equal(n, number))
    const following = content.find(({ col, row }) => col === w.columns.number && row >= (input.notesRow ?? Infinity))
    // In an empty log, the notes can be numbered too.
    const listed = questions.length || following?.row === header + 1
    if (following && listed && equal(following.value, nextNumber(used)))
      throw new Error(
        `Row ${following.row} goes on with the question numbers, so row ${input.notesRow} isn't below the last question. Correct notesRow or leave it out.`,
      )
    // What counts the questions.
    const sums = sheet.totals
      .filter(([, end, columns]) => end >= Math.max(last, header + 1) && overlaps(columns, span))
      .filter(([cell]) => !(filledDown.has(cell) && split(cell).row > last))
    // In a log without questions, a number directly below the headings shows the kind.
    const kind = (number: unknown) => normalize(`${number}`).replace(/\d+$/, "")
    const current = kind(used.at(-1) ?? cells[w.at("number", header + 1)] ?? "")
    // A row is prepared for a question if it only has an unused number like the log's, and maybe a status. If it goes on
    // from the last question, it can also have a category or another value that a question has. The number of a row that
    // doesn't go on from there is a count or a note's, and so is a number below other content that doesn't go on.
    const prepared: number[] = []
    const taken: number[] = []
    let counted = base
    // The banker's file doesn't have the new rows yet.
    const original = (row: number) => (insert && row >= insert.row ? row - insert.count : row)
    for (const [row, group] of Map.groupBy(content, (cell) => cell.row)) {
      if (!group.some(inLog)) continue
      const number = w.at("number", row)
      const rest = group
        .filter(({ col }) => col !== w.columns.number && col !== w.columns.status)
        .filter((other) => inLog(other) || other.cell in sheet.hidden)
      const counts =
        row < notesRow &&
        /\d\s*$/.test(`${cells[number]}`) &&
        kind(cells[number]) === current &&
        !formulas.has(number) &&
        !inUse(cells[number])
      const goesOn = counts && equal(cells[number], nextNumber(used))
      const next = goesOn && original(row) === original(counted) + 1
      if (next) counted = row
      // Two numbers in a row aren't a count. Hidden text can be about something else.
      const after = cells[w.at("number", row + 1)]
      const series = next && (prepared.includes(row - 1) || equal(after, nextNumber([...used, cells[number]!])))
      // A merged Question cell is refused when it is written.
      const filledIn = rest.every(({ cell, col, value }) => {
        if (col === w.columns.question) return value === null && !formulas.has(cell)
        if (!`${value ?? ""}`.trim()) return true
        const known = questions.some((row) => equal(cells[col + row], value))
        return col !== w.columns.answer && (known || (series && !(cell in sheet.hidden)))
      })
      const alone = taken.length ? goesOn : counts
      const free = rest.length ? (next || filledDown.has(number)) && filledIn && !taken.length : alone
      if (counts && (next || free || number in sheet.hidden)) used.unshift(cells[number]!)
      if (free && counts) prepared.push(row)
      if (!free) taken.push(row)
    }
    // Prepared rows can also be below the heading of a section.
    const tail = taken.findLast((row) => row < (prepared[0] ?? 0)) ?? base
    const totalsRow = table?.totals ? table.rows[1] : Infinity
    const stop = Math.min(taken.find((row) => row > tail) ?? Infinity, totalsRow)
    const ready = [...prepared, ...[...filledDown].map((cell) => split(cell).row)].filter((row) => row < stop)
    // The ranges for an empty log start right below its headings.
    if (tail === header && stop > header + 1) ready.push(header + 1)
    const room = Math.max(tail, Math.min(table?.rows[1] ?? 0, stop - 1), ...ready) + 1
    const start = prepared[0] ?? tail + 1
    const end = start + input.append.length - 1
    // Questions first take the prepared rows. The others can take empty ones, except one right above the content and those
    // that a total leaves out. If they don't fit, everything below moves down.
    const empty = Math.min(stop - 2, ...sums.map(([, end]) => end))
    // The rest of the batch then has the row numbers of the file with the new rows.
    if (!insert && stop !== Infinity && end >= room && end > empty) {
      // The numbers would go on without the new questions.
      if (!w.columns.number && content.some(({ col, value }) => col === untitled?.col && whole(Number(value))))
        throw new Error(noHeading)
      if (room === header + 1)
        throw new Error(
          `Row ${room}, right below the headings, isn't empty. Insert an empty row above it in Excel, so the questions can go there.`,
        )
      const rows = { row: room, count: end - room + 1, columns: span }
      const moved = moveDown(working, input, rows)
      const batch = prepare({ working: moved.working, create, insert: rows }, moved.input, today)
      const moving = content.filter(({ row }) => row >= room)
      const top = Math.min(moving[0]?.row ?? Infinity, totalsRow)
      const all = [...Object.keys(cells), ...sheet.merged.flat()].map((cell) => split(cell).row)
      const bottom = [...all, ...sheet.tables.map(({ rows }) => rows[1])]
        .filter((row) => row > top)
        .reduce((a, b) => Math.max(a, b), top)
      const words = moving.flatMap(({ cell, value }) =>
        typeof value === "string" && value.trim() && !(cell in sheet.hidden) ? [clip(value)] : [],
      )
      const what = words.length > 3 ? [...words.slice(0, 3), "…"] : words
      const one = `${moving.length ? `Row ${top}` : "The totals row"} moves down to row ${moved.down(top)}`
      const many = `Rows ${top}–${bottom} move down to rows ${moved.down(top)}–${moved.down(bottom)}`
      const label = top === bottom ? one : many
      return { ...batch, notes: [what.length ? `${label}: ${what.join(", ")}` : label, ...batch.notes] }
    }
    const include = (verb: string, matches: (end: number) => boolean) => {
      const all = [...new Set(sums.flatMap(([cell, end]) => (matches(end) ? [cell] : [])))]
      if (!all.length) return
      const names = all.length > 4 ? [...all.slice(0, 3), `${all.length - 3} others`] : all
      const list = new Intl.ListFormat("en-GB").format(names)
      notes.push(`The range${all.length > 1 ? "s" : ""} in ${list} ${verb} include all new questions`)
    }
    if (insert) include("will also", (row) => row === end)
    include("won't", (row) => row < end)
    const text = w.at("question", last)
    // Excel hasn't calculated a number that the app just filled down.
    const plain = !/\d/.test(w.get("number", last)) && !formulas.has(w.at("number", last))
    if (numbered.length && plain && !(text in sheet.hidden))
      notes.push(`New questions go below row ${last}, which has no number: ${clip(`${cells[text]}`)}`)
    const isFilled = (key: Field, row: number) => {
      const cell = w.at(key, row)
      return cell && key !== "question" && (formulas.has(cell) || isMerged(sheet, cell) || w.get(key, row))
    }
    if (!numbered.length)
      for (const [i, row] of questions.entries()) {
        const cell = w.at("number", row)
        if (cell && cells[cell] !== null && !formulas.has(cell)) add(cell, i + 1)
      }
    for (const [i, entry] of input.append.entries()) {
      const row = start + i
      if (isHidden(sheet, row)) notes.push(`New question in hidden row ${row}`)
      const kept = prepared.includes(row) ? numbers([row])[0] : undefined
      const seen = (row: number) => !(w.at("number", row) in sheet.hidden)
      const number = kept ?? entry.number ?? nextNumber(used)
      if (kept === undefined && inUse(number))
        throw new Error(`Question number ${number} is already in use. Supply another, or leave it out.`)
      // The model never sees a hidden number.
      const keeps = kept !== undefined && `keeps ${seen(row) ? `No. ${kept}` : "its number"}`
      const twin = kept === undefined && taken.find((row) => seen(row) && equal(cells[w.at("number", row)], number))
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
        const formula = formulas.has(cell)
        const filled = isFilled(key as Field, row)
        // A status can be typed over in single questions. A typed number is continued instead.
        const from = questions.findLast((row) => formulas.has(w.at(key as Field, row)))
        const copied = !filled && own && from && (key === "status" || from === last)
        if ((filled || copied) && supplied && `${value}` !== w.get(key as Field, row))
          notes.push(`${sheet.name}!${cell} keeps its ${formula || copied ? "formula" : "value"} instead of ${value}`)
        if (!cell || filled) continue
        if (copied) {
          add(cell, { formulaRow: from })
          continue
        }
        if (key === "number" && value === undefined) {
          const source = numbered.at(-1) ?? 0
          const secret = isHidden(sheet, source) && used.at(-1) === numbers([source])[0]
          throw new Error(
            `The last question number is ${secret ? `in hidden row ${original(source)}` : used.at(-1)}, so the app can't tell the next one. If row ${original(source)} isn't a question, supply notesRow. If it is, ask the banker, then supply number.`,
          )
        }
        if (value !== undefined)
          add(
            cell,
            value,
            (key === "question" && (keeps || (twin && `No. ${number} is also in row ${twin}`))) || undefined,
          )
      }
      if (number !== undefined) used.push(number)
    }
    // A formula of the log that is filled down on both sides of the inserted rows goes on in them.
    if (insert)
      for (const col of logColumns) {
        const above = col + (insert.row - 1)
        const goesOn = sheet.formulas.some(
          (same) => same.includes(above) && same.includes(col + (insert.row + insert.count)),
        )
        for (const row of Array.from({ length: insert.count }, (_, i) => insert.row + i))
          if (goesOn && !targets.has(col + row)) add(col + row, { formulaRow: insert.row - 1 })
      }
    const blank = (["party", "category", "priority"] as const).filter(
      (key) => w.columns[key] && input.append!.some((entry, i) => !entry[key] && !isFilled(key, start + i)),
    )
    const names = blank.map((key) => cells[w.at(key, header)] ?? Template.columns[key])
    if (names.length) notes.push(`Left blank in new questions: ${names.join(", ")}`)
  }
  const asked = new Map(questions.map((row) => [row, w.get("question", row)]))
  const written = changes.filter(({ cell }) => split(cell).col === w.columns.question && split(cell).row > header)
  for (const { cell, value } of written) asked.set(split(cell).row, String(value))
  for (const change of written) {
    const { row } = split(change.cell)
    // Two firms can ask the same question. Each needs its own answer.
    const twins = [...asked].filter(([n, text]) => n !== row && normalize(text) === normalize(asked.get(row)!))
    const same = twins.map(([n]) => {
      const party = w.at("party", n)
      const firm = !(party in sheet.hidden) && (changes.find(({ cell }) => cell === party)?.value ?? w.get("party", n))
      return `${isHidden(sheet, n) ? "hidden " : ""}row ${n}${firm ? ` (${firm})` : ""}`
    })
    change.source =
      [change.source, same.length && `Same question as ${same.join(", ")}`].filter(Boolean).join(" · ") || undefined
  }
  const own = Object.values(working.columns).map((col) => col + header)
  return { changes, header, own, append: input.append?.length ?? 0, insert, notes }
}

const clip = (text: string) => JSON.stringify(text.length > 60 ? text.slice(0, 60) + "…" : text)

// The sheet and the input as they are after the helper has inserted the rows.
function moveDown(working: Log, input: typeof Proposal.Type, insert: Insert) {
  const down = (row: number) => (row < insert.row ? row : row + insert.count)
  const move = (cell: string) => split(cell).col + down(split(cell).row)
  const moveAll = (cells: Sheet["cells"]) =>
    Object.fromEntries(Object.entries(cells).map(([cell, value]) => [move(cell), value]))
  const { sheet } = working
  const moved: Sheet = {
    ...sheet,
    tables: sheet.tables.map((table) => ({ ...table, rows: [down(table.rows[0]), down(table.rows[1])] })),
    formulas: sheet.formulas.map((same) => same.map(move)),
    merged: sheet.merged.map(([from, to]) => [move(from), move(to)]),
    // A range grows if it ends right above the new rows, but not if it ends at the headings. A name can't look like a cell.
    totals: sheet.totals.map(([cell, end, columns]) => {
      const grows = end + 1 === insert.row && end > working.header
      return [/^[A-Z]{1,3}\d+$/.test(cell) ? move(cell) : cell, grows ? end + insert.count : down(end), columns]
    }),
    hidden: moveAll(sheet.hidden),
    // The new rows are visible.
    hiddenRows: sheet.hiddenRows.flatMap(([first, last]): [number, number][] =>
      first < insert.row && insert.row <= last
        ? [
            [first, insert.row - 1],
            [down(insert.row), down(last)],
          ]
        : [[down(first), down(last)]],
    ),
    cells: moveAll(sheet.cells),
  }
  return {
    down,
    working: { ...working, sheet: moved, questions: working.questions.map(down) },
    input: {
      ...input,
      edits: input.edits?.map((edit) => ({ ...edit, cell: move(edit.cell) })),
      notesRow: input.notesRow && down(input.notesRow),
    },
  }
}
