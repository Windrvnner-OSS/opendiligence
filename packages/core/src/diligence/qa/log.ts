export * as Workbook from "./log.js"

import type { Project } from "@opencode/schema/project"
import { Schema } from "effect"
import { Template } from "./template.js"

const text = Schema.NonEmptyString.check(Schema.isMaxLength(32767))
// Empty clears the cell.
const replacement = Schema.String.check(Schema.isMaxLength(32767))
const row = Schema.Int.check(Schema.isGreaterThan(0))
type Field = keyof typeof Template.columns
export const fields = Object.keys(Template.columns) as Field[]
export const Proposal = Schema.Struct({
  project: Schema.optional(text),
  undated: Schema.optional(Schema.Boolean),
  headings: Schema.optional(Schema.Array(Schema.Literals(fields))),
  edits: Schema.optional(Schema.Array(Schema.Struct({ cell: text, value: replacement }))),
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
      // Whether it has its own heading row.
      headings: Schema.Boolean,
    }),
  ),
  // The first and last cell of each merged area. Only its first cell can have a value.
  merged: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  // Every formula cell. The cells of a column that have the same formula, as if it were filled down, are together.
  formulas: Schema.Array(Schema.Array(Schema.String)),
  // The formula cells that have no value until Excel opens the workbook, such as those the app added.
  uncalculated: Schema.optional(Schema.Array(Schema.String)),
  // The first and last cell of each range that formulas or names read, and their cells or names. Neighbours in a
  // column are together, such as "Summary!B2:B40".
  reads: Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.Array(Schema.String)])),
  // The cells with content in a hidden row or column. Wherever one is shown, it is marked as hidden (see marked).
  hidden: Cells,
  // The first and last of each run of hidden rows and columns, with or without content.
  hiddenRows: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
  hiddenColumns: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  cells: Cells,
})
type Sheet = typeof Sheet.Type
// The file can leave out the cells of a merged area that have no value. The first cell of an area in one row is like any
// other.
export const isMerged = (sheet: Sheet, cell: string) => {
  const { col, row } = split(cell)
  return sheet.merged.some((area) => {
    const [first, last] = [split(area[0]), split(area[1])]
    if (first.row === last.row && first.col === col) return false
    return first.row <= row && row <= last.row && covers([first.col, last.col], col)
  })
}
// Such as #REF!. The cells of a merged area below or beside its first one have no value either, and are only blank.
const unreadable = (sheet: Sheet, cell: string) =>
  (sheet.cells[cell] === null || sheet.hidden[cell] === null) &&
  (!isMerged(sheet, cell) || sheet.merged.some(([first]) => first === cell))
export const isHidden = (sheet: Sheet, row: number) =>
  sheet.hiddenRows.some(([first, last]) => first <= row && row <= last)
export const capital = (text: string) => text.slice(0, 1).toUpperCase() + text.slice(1)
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
    formulas: [],
    reads: [],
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

// The headings of one of several lists: the chosen names, then those the app knows.
function matched(own: Row["pairs"], known: Row["pairs"], chosen: Project.Columns) {
  // Two columns can match a name that wasn't chosen for this list, so neither is used.
  const single = (pairs: Row["pairs"]) =>
    pairs.filter((pair) => pairs.every((other) => other === pair || other.key !== pair.key))
  const named = own.some(({ key }) => key === "question") ? single(own) : []
  const others = single(known).filter(
    ({ key, column }) =>
      (!named.length || chosen[key]) && !named.some((pair) => pair.key === key || pair.column === column),
  )
  return [...named, ...others]
}
// The heading rows. Each starts a list of its own: the one with the most chosen headings, and every other with a
// Question and an Answer or Number, under the chosen names or those the app knows. Any other row that repeats the chosen
// headings is refused.
function locate(sheet: Sheet, rows: Row[], chosen: Project.Columns, advice: string, required: readonly Field[]) {
  const wanted = fields.filter((key) => chosen[key])
  const count = (row: Row) => wanted.filter((key) => has(row, key)).length
  // A list can have another name for Question and still the most of the others.
  const named = (row: Row) => Number(recognized(row))
  const [best] = rows.toSorted((a, b) => named(b) - named(a) || count(b) - count(a) || b.texts.length - a.texts.length)
  const needed = wanted.filter((key) => required.includes(key) || has(best, key))
  const pairs = best?.pairs ?? []
  const repeated = (row: Row) =>
    row.pairs.some((cell) => pairs.some((pair) => pair.key === cell.key && pair.column === cell.column))
  // Half of the headings is enough, in any columns. One of two must be in the same column, because a question's
  // other cells can hold that text.
  const second = (row: Row) =>
    count(row) * 2 >= needed.length && (count(row) > 1 || needed.length === 1 || repeated(row))
  const known = new Map(read(sheet).map(({ row, pairs }) => [row, pairs]))
  const candidates = rows.flatMap((row) => {
    const list = { ...row, pairs: matched(row.pairs, known.get(row.row) ?? [], chosen) }
    return row === best || recognized(list) ? [list] : []
  })
  // Group headings can be directly above the headings. The row with more of the chosen ones is the list's own.
  const lists = candidates.filter((list) =>
    candidates
      .filter((other) => Math.abs(other.row - list.row) === 1)
      .every((other) => list.row === best?.row || (other.row !== best?.row && count(list) > count(other))),
  )
  const [upper, lower] = rows.filter(
    (row) => row === best || (second(row) && !lists.some((list) => list.row === row.row)),
  )
  if (lower) throw new Error(`Rows ${upper!.row} and ${lower.row} both contain the Q&A log headings. Remove one.`)
  for (const key of needed) {
    const [cell, other] = pairs.filter((pair) => pair.key === key)
    const heading = `The "${chosen[key]}" heading`
    // Only another list can have it, such as one that was added there in a chat.
    if (
      !cell &&
      best &&
      recognized(best) &&
      rows.some((row) => has(row, key) && lists.some((list) => list.row === row.row))
    )
      continue
    if (!cell) {
      const same = (value: unknown) => normalize(`${value}`) === normalize(chosen[key]!)
      const unhide = Object.values(sheet.hidden).some(same) ? "If its column is hidden, unhide it in Excel. " : ""
      throw new Error(`${heading} is missing. ${unhide}${advice}`)
    }
    if (other) throw new Error(`${heading} appears twice. Rename one in Excel.`)
    if (pairs.some((pair) => pair.key !== key && pair.column === cell.column))
      throw new Error(`${heading} is chosen for two columns. Choose a different heading for each.`)
  }
  // One list has only the chosen names. Several can each have their own.
  const several = lists.length > 1
  return lists.map((list) => ({
    ...list,
    pairs: several ? list.pairs : pairs,
    several,
    top: candidates.some(({ row }) => row === list.row - 1) ? list.row - 1 : list.row,
  }))
}
// The part of a sheet above a row.
const above = (sheet: Sheet, end: number): Sheet => {
  const keep = (cell: string) => split(cell).row < end
  const only = <T>(cells: Record<string, T>) => Object.fromEntries(Object.entries(cells).filter(([cell]) => keep(cell)))
  return {
    ...sheet,
    cells: only(sheet.cells),
    hidden: only(sheet.hidden),
    formulas: sheet.formulas.map((same) => same.filter(keep)).filter((same) => same.length),
    tables: sheet.tables.filter(({ rows }) => rows[0] < end),
    merged: sheet.merged.filter(([first]) => keep(first)),
  }
}
// The title above a list's headings and any group headings, and the row where it starts. Between two lists, a row with
// one cell can also be the last question of the upper one. In a numbered list, that has a number.
function titled(sheet: Sheet, header: number, upper?: Row) {
  const column = (key: Field) => upper?.pairs.find((pair) => pair.key === key)?.column
  const cells = Object.entries({ ...sheet.cells, ...sheet.hidden })
    .map(([cell, value]) => ({ ...split(cell), value }))
    .filter(({ row, value }) => row > (upper?.row ?? 0) && row < header && (value === null || `${value}`.trim()))
  const rows = [...Map.groupBy(cells, ({ row }) => row)].sort(([a], [b]) => b - a)
  const inColumn = (row: typeof cells, key: Field) => row.find(({ col }) => col === column(key))
  const numbered = rows.some(([, row]) => inColumn(row, "number") && inColumn(row, "question"))
  const end = rows.findIndex(([, row], i) => {
    const number = normalize(`${inColumn(row, "number")?.value ?? ""}`)
    return row.length > 1 || !!inColumn(row, "answer") || /^\S*\d$/.test(number) || (i > 0 && !numbered)
  })
  const title = rows.slice(0, end < 0 ? undefined : end).reverse()
  return {
    start: title[0]?.[0] ?? header,
    title: title.map(([row, [cell]]) => marked(sheet, cell!.col + row)).join(" / "),
  }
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
// A table further down with its own headings can be another list, such as contacts. One without continues the log.
const separate = (sheet: Sheet, question: string, header: number) =>
  sheet.tables.filter(({ columns, rows, headings }) => headings && covers(columns, question) && rows[0] > header + 1)
const access = (sheet: Sheet, columns: Partial<Record<Field, string>>) => {
  const at = (key: Field, n: number) => (columns[key] ? columns[key] + n : "")
  // Only spaces look blank in Excel.
  const get = (key: Field, n: number) => String(sheet.cells[at(key, n)] ?? "").replace(/^\s+$/, "")
  // The cells with content in one of the log's columns. A separate table isn't part of the log.
  const filled = (key: Field, header: number) => {
    const others = separate(sheet, columns.question!, header)
    return Object.entries(sheet.cells)
      .map(([cell, value]) => ({ cell, ...split(cell), value }))
      .filter(({ col, row }) => col === columns[key] && row > header)
      .filter(({ row }) => !others.some(({ rows: [top, bottom] }) => top <= row && row <= bottom))
      .filter(({ cell, value }) => (value === null ? unreadable(sheet, cell) : `${value}`.trim()))
      .sort((a, b) => a.row - b.row)
  }
  // Only text is a question. A number or date in its column is a count or a note.
  const asked = (header: number) =>
    filled("question", header).flatMap(({ row, value }) => (typeof value === "string" && !isExact(value) ? [row] : []))
  return { columns, at, get, filled, asked }
}
/** The lists of questions in a sheet, from top to bottom. Each has its own headings and columns. */
export function lists(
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
    const matches = !chosen
      ? read(evidence[i]!).flatMap((row) => (recognized(row) ? [{ ...row, several: false, top: row.row }] : []))
      : chosen.question
        ? locate(original, read(original, chosen), chosen, advice, required)
        : []
    if (matches.some(({ row }, i) => matches[i + 1]?.row === row + 1)) return []
    // A log saved without columns can have merged group headings, or formulas that repeat its own.
    const headed = original.merged.filter(([first]) => {
      const { row } = split(first)
      return matches.some((match) => row === match.row || row === match.row - 1)
    })
    const full = chosen ? original : { ...original, cells: typed({ ...original, merged: headed }, []).cells }
    const titles = matches.map(({ top }, i) => titled(full, top, matches[i - 1]))
    const parts = matches.map(({ row: header, pairs, several }, i) => {
      // The next list and its title aren't part of this one.
      const next = titles[i + 1]?.start
      const sheet = next ? above(full, next) : full
      const rows = read(sheet, chosen)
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
      // The other side can hide a column or row that still tells two questions apart.
      const everything = { ...sheet, cells: { ...sheet.cells, ...sheet.hidden } }
      const heads = (chosen?: Project.Columns) => read(everything, chosen).find(({ row }) => row === header)!.pairs
      const every = several ? matched(heads(chosen), heads(), chosen!) : heads(chosen)
      const all = access(everything, {
        ...Object.fromEntries(every.map((pair) => [pair.key, pair.column])),
        ...columns,
      })
      const cover = [
        ...new Set(
          evidence.flatMap((source) =>
            Object.entries(source.cells).flatMap(([address, value]) => {
              const location = split(address)
              if ((source.name === sheet.name && location.row >= matches[0]!.row) || typeof value !== "string")
                return []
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
      const missing = fields.filter((key) => chosen?.[key] && !all.columns[key])
      const { title, start } = titles[i]!
      // Everything above the first list belongs to it.
      const first = i ? start : 1
      return { sheet, header, headings, columns, at, get, asked, questions, all, cover, title, first, next, missing }
    })
    // Numbers go on over the whole sheet, unless one is used twice. Then each list has its own.
    const values = parts.map(({ all, header }) => all.filled("number", header).flatMap(({ value }) => value ?? []))
    const unique = new Set(values.flat().map((value) => normalize(`${value}`))).size === values.flat().length
    return parts.map((part, i) => ({
      ...part,
      others: parts.filter((other) => other !== part).map(({ header, title }) => ({ header, title })),
      elsewhere: unique ? values.filter((_, other) => other !== i).flat() : [],
    }))
  })
  if (new Set(found.map(({ sheet }) => sheet.name)).size !== 1)
    throw new Error("Confirm a unique Q&A sheet and headings in Project Settings.")
  return found
}
/** How a list is named to the banker, by its title and heading row. */
export const listName = ({ header, title }: { header: number; title: string }) =>
  `${title ? `“${title}” with ` : ""}headings in row ${header}`
/** The one list of a sheet, or the one whose headings are in row `list`. */
export function log(
  book: readonly Sheet[],
  name?: string,
  chosen?: Project.Columns,
  advice?: string,
  renamed?: string,
  required?: readonly Field[],
  list?: number,
) {
  const found = lists(book, name, chosen, advice, renamed, required)
  const one = list === undefined ? found.length === 1 && found[0] : found.find(({ header }) => header === list)
  if (one) return one
  throw new Error(
    `${found[0]!.sheet.name} has ${found.length === 1 ? "one list" : "several lists"} of questions: ${new Intl.ListFormat("en-GB").format(found.map(listName))}. Name one by its heading row.`,
  )
}
// Bankers often remove columns from a copy. It needs only the question and the answer, and the others only help to match.
export function copy(file: string, book: readonly Sheet[], name?: string, chosen?: Project.Columns, list?: number) {
  if (chosen && !chosen.answer) throw new Error("This log has no Answer column, so it can't take replies.")
  try {
    const visible = book.filter((sheet) => sheet.visibility === "visible")
    if (chosen && !name && visible.length > 1)
      throw new Error("This copy has more than one sheet. Name the one with the replies.")
    const ignored = { raised: null, party: null, category: null, status: null, priority: null }
    const columns = chosen && { ...chosen, ...ignored }
    const advice = "Rename that column in this copy to match the log."
    return log(
      name ? book : visible,
      name,
      columns,
      advice,
      "Name the sheet with the replies.",
      ["question", "answer"],
      list,
    )
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : error}`)
  }
}
/** The rows of the tables below the headings that aren't read as part of the log, such as "rows 9–11". */
export function leftOut({ sheet, header, all }: Log) {
  const places = separate(sheet, all.columns.question!, header).map(({ rows: [first, last] }) => `${first}–${last}`)
  return places.length ? `rows ${new Intl.ListFormat("en-GB").format(places)}` : ""
}
/** The question numbers that are used more than once, such as "number 2 is used in rows 3 and 4", or an empty string. */
export function repeated({ sheet, header, all }: Log) {
  const rows = all.filled("question", header).map(({ row }) => row)
  const numbered = rows.filter((row) => normalize(all.get("number", row)))
  return [...Map.groupBy(numbered, (row) => normalize(all.get("number", row)))]
    .filter(([, rows]) => rows.length > 1)
    .map(([number, rows]) => {
      const places = rows.map((row) => `${row}${isHidden(sheet, row) ? " (hidden)" : ""}`)
      return `number ${number} is used in rows ${new Intl.ListFormat("en-GB").format(places)}`
    })
    .join("; ")
}
/** Cells that can't be read, questions that aren't text and answers without one, such as "cells that can't be read: C3 and B5", for the banker. */
export function unread({ sheet, header, all }: Log, answers = true) {
  // A prepared row can have formulas for its number and status before it has a question.
  const rows = [...all.filled("question", header), ...all.filled("answer", header)].map(({ row }) => row)
  const names = (cells: { cell: string }[]) => new Intl.ListFormat("en-GB").format(cells.map(({ cell }) => cell))
  const errors = listedFields
    .filter((key) => answers || key !== "answer")
    .flatMap((key) => {
      // Nothing is wrong with a number or status that Excel still has to calculate. A question or answer is needed now.
      const waiting = key === "question" || key === "answer" ? [] : (sheet.uncalculated ?? [])
      return all.filled(key, header).filter(({ cell }) => !waiting.includes(cell))
    })
    .filter(({ cell, row }) => rows.includes(row) && unreadable(sheet, cell))
    .sort((a, b) => a.row - b.row || byColumn(a.col, b.col))
  const texts = all.asked(header)
  const plain = all.filled("question", header).filter(({ row, value }) => value !== null && !texts.includes(row))
  const asked = all.filled("question", header).map(({ row }) => row)
  const alone = answers ? all.filled("answer", header).filter(({ row }) => !asked.includes(row)) : []
  return [
    ...(errors.length ? [`cells that can't be read: ${names(errors)}`] : []),
    ...(plain.length ? [`questions that are only a number or date: ${names(plain)}`] : []),
    ...(alone.length ? [`answers without a question in their row: ${names(alone)}`] : []),
  ]
}
/** Why a typed error value, or another that the app can't read, isn't overwritten. Empty for any other cell. */
export const errorAt = (sheet: Sheet, cell: string) =>
  unreadable(sheet, cell) && !isMerged(sheet, cell) && !sheet.formulas.some((same) => same.includes(cell))
    ? `${cell} holds a value that can't be read, such as #REF!`
    : ""
// Every row with a question, an answer or hidden content, for the model, and what is unusual about it.
export function listed({ sheet, header, all, first }: Log) {
  // The hidden heading row is listed with the headings.
  const hidden = Map.groupBy(
    Object.keys(sheet.hidden).filter((cell) => {
      const { row } = split(cell)
      return row >= first && row !== header && marked(sheet, cell)
    }),
    (cell) => split(cell).row,
  )
  const cells = [...all.filled("question", header), ...all.filled("answer", header)]
  const rows = [...new Set([...cells.map(({ row }) => row), ...hidden.keys()])].sort((a, b) => a - b)
  const questions = all.asked(header)
  return rows.map((row) => {
    const question = all.at("question", row)
    const plain = row > header && !questions.includes(row) && !unreadable(sheet, question)
    const others = (hidden.get(row) ?? []).filter((cell) => !listedFields.some((key) => all.at(key, row) === cell))
    const notes = [
      ...(plain
        ? [all.get("question", row) ? "the question is only a number or date" : "no question in this row"]
        : []),
      ...others.map((cell) => `${cell}: ${marked(sheet, cell)}`),
    ]
    return { row, values: listedFields.map((key) => marked(sheet, all.at(key, row))), note: notes.join(" · ") }
  })
}
const listedFields = ["number", "question", "reference", "answer", "date", "status"] as const

/** Where a cell is hidden, such as "hidden row 3, column F", or an empty string. */
export function hiddenAt(sheet: Sheet, cell: string) {
  if (!(cell in sheet.hidden)) return ""
  const { col, row } = split(cell)
  const places = [
    ...(isHidden(sheet, row) ? [`row ${row}`] : []),
    ...(sheet.hiddenColumns.some((span) => covers(span, col)) ? [`column ${col}`] : []),
  ]
  return `hidden ${places.join(", ") || "cell"}`
}
/** What a cell says. If it is hidden, that stays in front of the text wherever the text goes. */
export function marked(sheet: Sheet, cell = "") {
  const none = sheet.uncalculated?.includes(cell) ? "(not calculated yet)" : "(can't be read)"
  const text = unreadable(sheet, cell) ? none : `${sheet.cells[cell] ?? sheet.hidden[cell] ?? ""}`.trim()
  const place = hiddenAt(sheet, cell)
  return text && place ? `[${place}] ${text}` : text
}
export function describe(sheet: Sheet) {
  const rows = read(sheet).filter((row) => row.texts.length)
  const [first, second] = rows.filter(recognized)
  const header = first ?? rows.find((row) => has(row, "question")) ?? rows.find((row) => row.texts.length >= 3)
  const reason =
    hidden[sheet.visibility] ??
    (!sheet.editable
      ? locked
      : !rows.length
        ? "This sheet has no headings. Choose another sheet."
        : second
          ? `Rows ${first!.row} and ${second.row} both look like heading rows. ${
              second.row === first!.row + 1 ? "Remove one, or choose the row." : "Each starts a list of questions."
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
      .filter((row, i) => i < 20 || row === header || recognized(row))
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
    const { usable, reason, header, second } = describe(chosen ? sheet : typed(sheet))
    const several = second !== undefined && second !== header! + 1
    if (reason && (!usable || (!chosen && !several))) throw new Error(reason)
  }
  if (chosen && !chosen.question) throw new Error("Choose the Question column.")
  const found = lists(book, name, chosen, advice, "Choose the workbook again.")
  // The chosen headings as the sheet spells them, in any of its lists.
  const spelled = Object.fromEntries(
    fields.map((key) => {
      const texts = found.map((log) => log.get(key, log.header))
      return [key, texts.find((text) => text && normalize(text) === normalize(chosen?.[key] ?? "")) ?? null]
    }),
  )
  // The one with the most of the chosen headings, if there are several.
  return { ...found.toSorted((a, b) => a.missing.length - b.missing.length)[0]!, spelled }
}

type Log = ReturnType<typeof log>
// A new row can get the formula of another row, moved to its own cells.
type Value = string | number | { date: string } | { formulaRow: number }
type Change = { cell: string; value: Value; before: string | number; source?: string }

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
    const several = all.length > 1 || all[0]!.includes("–")
    return `${name}${several ? "s" : ""} ${new Intl.ListFormat("en-GB").format(all)}`
  })
  return places.join(", ")
}

export function prepare(
  { working, create }: { working: Log; create?: boolean },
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
  if (working.others.length) {
    notes.push(`List: ${listName(working)}`)
    const missing = working.missing.filter((key) => !input.headings?.includes(key))
    if (missing.length)
      notes.push(`Headings this list doesn't have: ${missing.map((key) => Template.columns[key]).join(", ")}`)
  }
  const twice = repeated(working)
  if (twice) notes.push(capital(twice))
  notes.push(...unread(working).map(capital))
  const changes: Change[] = []
  const columns = { ...working.columns }
  const untitled = working.headings.find(
    ({ col, value }) =>
      typeof value !== "string" && working.questions.some((row) => whole(Number(sheet.cells[col + row]))),
  )
  const titled = working.headings.filter((cell) => cell.value !== null)
  let end = [...titled, ...hidden].toSorted((a, b) => byColumn(a.col, b.col)).at(-1)!.col
  const merged = sheet.merged
    .map(([first, last]) => [split(first), split(last)] as const)
    .filter(([, last]) => last.row >= header)
    .map(([first, last]) => [first.col, last.col] as const)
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
    while (
      working.headings.some((cell) => cell.col === end) ||
      [...sheet.hiddenColumns, ...merged].some((span) => covers(span, end))
    )
    if (end === "XFE")
      throw new Error(
        "There is no free column to the right of the log. In Excel, unhide one or unmerge the cells that go across it.",
      )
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
    const blank = value !== "" && String(value).trim() === ""
    const error = errorAt(sheet, cell)
    if (error) throw new Error(`${sheet.name}!${error}. Clear it in Excel first.`)
    if (!cell || blank || cells[cell] === null || isMerged(sheet, cell) || targets.has(cell))
      throw new Error(
        `${sheet.name}!${cell || "(missing cell)"} can't be written. It may be merged, repeated or unsupported, or the new value is blank. Confirm one writable cell for each change.`,
      )
    targets.add(cell)
    if (before === value) return
    changes.push({
      cell,
      value: value && dates.includes(split(cell).col) ? { date: `${value}` } : value,
      before,
      source,
    })
  }
  if (input.project && !create)
    throw new Error("This log already has its title. Leave out project. The banker can change the title in Excel.")
  if (create) {
    const project = input.project?.trim().replace(/^project(\s+|$)/i, "")
    if (!project) throw new Error("This log is new. Supply project, the name for its title, such as Alder.")
    add("E3", `Project ${project}`)
  }
  const edits = input.edits ?? []
  const rows = new Set([...w.all.filled("question", header), ...w.all.filled("answer", header)].map(({ row }) => row))
  for (const edit of edits) {
    const { col, row } = split(edit.cell)
    const field = fields.find((k) => w.columns[k] === col)
    if (!field || !["question", "answer", "date", "status"].includes(field) || !rows.has(row))
      throw new Error(
        `${edit.cell} is outside an existing request or supported heading. Confirm the sheet row and column.`,
      )
    if (field === "date" && edit.value) checkDate(edit.value, edit.cell)
    const place = isHidden(sheet, row) ? `hidden row ${row}` : undefined
    add(edit.cell, edit.value, place)
    const date = w.at("date", row)
    const own = edits.some((other) => other.cell === date)
    if (field === "answer" && !edit.value && w.get(field, row) && w.get("date", row) && !own)
      notes.push(`${edit.cell} is cleared, but its date in ${date} stays`)
    if (!fallback || field !== "answer" || !edit.value || w.get(field, row)) continue
    const blank = !w.get("date", row) && !formulas.has(date)
    if (date && blank && !own) add(date, fallback, place)
  }
  const questions = w.asked(header)
  const numbered = questions.filter((row) => w.get("number", row))
  if (input.append?.length) {
    const { table, last, prepared, start, own, used, inUse, numbers } = place(w, input.append.length, {
      cells,
      formulas,
      questions,
      numbered,
    })
    const end = start + input.append.length - 1
    // The helper moves the totals row of the log's own table down if the new questions don't fit above it. Below an old
    // number that they skip, they aren't in the table.
    const skipped = prepared.some((row) => table && table.rows[1] < row && row < start)
    const moved = table?.totals && table.rows[1] <= end && !skipped && table.rows[1]
    if (moved)
      notes.push(
        `The totals row moves down to row ${end + 1}. Any comments on it, and charts, colour rules, dropdowns or links that use it, stay with row ${moved}`,
      )
    // A formula or name with a fixed range, such as a count in a summary, doesn't take in rows below it. The helper
    // changes those that end in a totals row that moves. The log's other columns count too, such as an added Amount.
    // One of another table beside it doesn't.
    const beside = sheet.tables.filter(
      ({ columns, rows }) => rows[0] <= last && rows[1] > header && !covers(columns, w.columns.question!),
    )
    const others = [...working.headings, ...hidden]
      .map(({ col }) => col)
      .filter((col) => !beside.some(({ columns }) => covers(columns, col)))
    const readers = sheet.reads
      .map(([from, to, readers]) => ({ from: split(from), to: split(to), readers }))
      .filter(({ from, to }) => [...Object.values(w.columns), ...others].some((col) => covers([from.col, to.col], col)))
      .filter(({ from, to }) => from.row <= start && Math.max(last, header + 1) <= to.row && to.row < end)
      .filter(({ to }) => to.row !== moved || !covers(table!.columns, to.col))
      .flatMap(({ readers }) => readers)
    const named = [...new Set(readers)]
    if (named.length) notes.push(`Formulas that will miss new questions: ${named.join(", ")}`)
    used.unshift(...numbers(prepared))
    if (!numbered.length)
      for (const [i, row] of questions.entries()) {
        const cell = w.at("number", row)
        if (cell && cells[cell] !== null && !isMerged(sheet, cell) && !formulas.has(cell)) add(cell, own[i]!)
      }
    for (const [i, entry] of input.append.entries()) {
      const row = start + i
      if (isHidden(sheet, row) && row !== moved) notes.push(`New question in hidden row ${row}`)
      const kept = prepared.includes(row) ? numbers([row])[0] : undefined
      const keeps = kept === undefined ? undefined : `keeps No. ${marked(sheet, w.at("number", row))}`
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
          const secret = [...numbered, ...prepared].find(
            (row) => isHidden(sheet, row) && used.at(-1) === numbers([row])[0],
          )
          throw new Error(
            `The last question number is ${used.at(-1)}${secret ? ` in hidden row ${secret}` : ""}, so the app can't tell the next one. Ask the banker, then supply number.`,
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
  for (const change of written.filter(({ value }) => value !== "")) {
    const { row } = split(change.cell)
    // Two firms can ask the same question. Each needs its own answer.
    const twins = [...asked].filter(([n, text]) => n !== row && normalize(text) === normalize(asked.get(row)!))
    const same = twins.map(([n]) => {
      const party = w.at("party", n)
      const firm = changes.find(({ cell }) => cell === party)?.value ?? marked(sheet, party)
      return `${isHidden(sheet, n) ? "hidden " : ""}row ${n}${firm ? ` (${firm})` : ""}`
    })
    change.source =
      [change.source, same.length && `Same question as ${same.join(", ")}`].filter(Boolean).join(" · ") || undefined
  }
  const own = Object.values(working.columns).map((col) => col + header)
  return {
    changes,
    header,
    own,
    // The helper continues the dropdowns and colour rules of the last one. One without a number can be a title.
    asked: numbered.length ? numbered : questions,
    append: input.append?.length ?? 0,
    notes,
  }
}

// The rows for new questions, and the numbers in use before them. Fails if something is in the way.
function place(
  w: Log,
  count: number,
  {
    cells,
    formulas,
    questions,
    numbered,
  }: { cells: Sheet["cells"]; formulas: Set<string>; questions: number[]; numbered: number[] },
) {
  const { sheet, header } = w
  // The log's own table, unless visible questions are below it already.
  const visible = questions.findLast((row) => !(w.at("question", row) in sheet.hidden)) ?? header
  const table = sheet.tables.find(
    ({ columns, rows: [top, bottom], headings }) =>
      covers(columns, w.columns.question!) && (top <= header + 1 || (!headings && top <= visible)) && visible <= bottom,
  )
  const numbers = (rows: number[]) => rows.map((row) => cells[w.at("number", row)]!)
  // The questions of a log without numbers get the next ones.
  const own = numbered.length
    ? numbers(numbered)
    : questions.reduce<(string | number)[]>((own, _) => {
        const used = [...w.elsewhere, ...own]
        return [...own, nextNumber(used) ?? nextNumber([...used, 0])!]
      }, [])
  const used = [...w.elsewhere, ...own]
  const inUse = (number: unknown) => used.some((n) => normalize(`${n}`) === normalize(`${number}`))
  const rows = Object.entries(cells)
    .map(([cell, value]) => ({ cell, value, ...split(cell) }))
    .filter(({ row }) => row > header)
    .sort((a, b) => a.row - b.row)
  // The numbers below the last numbered question that have no question. A formula is a count.
  const spare = rows
    .filter(
      ({ cell, col, row }) => col === w.columns.number && row > (numbered.at(-1) ?? header) && !formulas.has(cell),
    )
    .filter(({ row, value }) => /\d\s*$/.test(`${value}`) && !questions.includes(row))
  // In an empty log, the first two alike show how it is numbered, or one directly below the headings. One with a space
  // can be a title, such as Section 1.
  const plain = spare.filter(({ value }) => !normalize(`${value}`).includes(" "))
  const kind = (number: unknown) => normalize(`${number}`).replace(/\d+/g, "1")
  const shown = plain.length
    ? plain.find(
        ({ cell, row, value }, i) =>
          row === header + 1 || (!(cell in sheet.hidden) && kind(value) === kind(plain[i + 1]?.value)),
      )
    : spare.find(({ row, value }) => row === header + 1 && kind(value) === kind(spare[1]?.value))
  const latest = own.at(-1) ?? shown?.value ?? 1
  const alike = spare.filter(({ value }) => kind(value) === kind(latest))
  // Below such a number, a question without one is the title of a later section.
  const last =
    questions.findLast((row) => row < (alike[0]?.row ?? Infinity) && (!table || row <= table.rows[1])) ?? header
  // In an empty log, the row below the headings can hold prepared formulas.
  const first = new Set(questions.length ? questions : [header + 1])
  // Two equal formulas below typed numbers are numbers too. A count stands alone.
  const numbering = (same: readonly string[]) =>
    same.map(split).filter(({ col, row }) => col === w.columns.number && row > last).length > 1
  const filledDown = new Set(
    sheet.formulas.filter((same) => same.some((cell) => first.has(split(cell).row)) || numbering(same)).flat(),
  )
  // A formula filled down from a question isn't content, nor is a status beside a number that is one.
  const content = rows
    .filter(({ cell, row }) => row > last && !filledDown.has(cell))
    .filter(({ col, row }) => col !== w.columns.status || !filledDown.has(w.at("number", row)))
    .filter(({ cell, value }) => value === null || String(value).trim() || isMerged(sheet, cell))
  // A row with only an unused number like the log's, and maybe a status, was prepared. A hidden one of another section
  // is not for this question.
  const section = (number: unknown) => normalize(`${number}`).replace(/\d+$/, "")
  const prepared = alike
    .filter(({ cell, value }) => !inUse(value) && (!(cell in sheet.hidden) || section(value) === section(latest)))
    .map(({ row }) => row)
  const below = content.filter(
    ({ col, row }) => !prepared.includes(row) || (col !== w.columns.number && col !== w.columns.status),
  )
  // New questions go into the first prepared rows if all fit there: a title or total can be below them. If not, they go
  // below everything else.
  const next = prepared[0] ?? 0
  const open = next > 0 && !isHidden(sheet, next) && below.every(({ row }) => row !== next)
  const ready =
    open &&
    Array.from({ length: count }).every((_, i) => {
      const row = next + i
      return below.every((other) => (prepared.includes(row) ? other.row !== row : other.row < row))
    })
  const free = (below.at(-1)?.row ?? last) + 1
  // Between two lists, they can only go directly below the last question.
  const between = w.next && (open ? next : last + 1)
  const start = between || (prepared.find((row) => ready || row >= free) ?? free)
  const end = start + count - 1
  // A totals row can't move down there either.
  const total = table?.totals && table.rows[1] >= start ? table.rows[1] : Infinity
  const wall = w.next && Math.min(below.find(({ row }) => row >= start)?.row ?? w.next, total)
  if (wall && end >= wall) {
    const lacking = end - wall + 1
    throw new Error(
      `${sheet.name} has too few free rows for ${count === 1 ? "the new question" : "the new questions"}. In Excel, insert ${lacking === 1 ? "a row" : `${lacking} rows`} above row ${wall}, then try again.`,
    )
  }
  // It would keep the new questions out of the table, a total would be continued as their formula, or another table
  // would take them in. A number that is in use would be there twice.
  const under = below.filter(
    ({ cell, col, row, value }) =>
      (alike.some((number) => number.cell === cell) && inUse(value) && !(cell in sheet.hidden)) ||
      (row <= end &&
        ((table && covers(table.columns, col) && (row > table.rows[1] || formulas.has(cell))) ||
          sheet.tables.some(
            ({ columns, rows: [top, bottom] }) =>
              covers(columns, w.columns.question!) && last < top && top <= row && row <= bottom,
          ))),
  )
  const stops = (ready || between ? under : below).filter(({ cell }) => !(cell in sheet.hidden))
  const fewer = open && !ready && !between
  const blocked = (fewer && stops.find(({ row }) => next < row)) || stops[0]
  if (blocked)
    throw new Error(
      `${sheet.name}!${blocked.cell} has content below the last question. ${fewer ? "Add fewer questions at a time, or move" : "Move"} or delete it in Excel first.`,
    )
  if (under[0])
    throw new Error(
      `${isHidden(sheet, under[0].row) ? `Hidden row ${under[0].row} has` : `Row ${under[0].row} has hidden`} content ${table ? "directly below the table" : "below the last question"}. Move or delete it in Excel first.`,
    )
  return { table, last, prepared, start, own, used, inUse, numbers }
}
