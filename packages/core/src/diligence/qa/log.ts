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
  visibility: Schema.Literals(["visible", "hidden", "veryHidden"]),
  editable: Schema.Boolean,
  internal: Schema.Boolean,
  // The last row with content in a hidden row or column, or 0. The app never sees that content.
  lastHidden: Schema.Number,
  // The merged cells and the formula cells that have a value.
  merged: Schema.Array(Schema.String),
  formulas: Schema.Array(Schema.String),
  cells: Schema.Record(Schema.String, Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
})
type Sheet = typeof Sheet.Type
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
    lastHidden: 0,
    merged: [],
    formulas: [],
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
function locate(rows: Row[], chosen: Project.Columns, advice: string, lastHidden: number) {
  const needed = fields.filter((key) => chosen[key])
  const count = (row: Row) => needed.filter((key) => has(row, key)).length
  const [best] = rows.toSorted((a, b) => count(b) - count(a) || b.texts.length - a.texts.length)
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
      const unhide = lastHidden >= (best?.row ?? 1) ? "If its column is hidden, unhide it in Excel. " : ""
      throw new Error(`${heading} is missing. ${unhide}${advice}`)
    }
    if (other) throw new Error(`${heading} appears twice. Rename one in Excel.`)
    if (pairs.some((pair) => pair.key !== key && pair.column === cell.column))
      throw new Error(`${heading} is chosen for two columns. Choose a different heading for each.`)
  }
  return best!
}

// Only the cells that are typed and not merged.
const typed = (sheet: Sheet, formulas = sheet.formulas) => ({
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
  return { columns, at, get }
}
export function log(
  book: readonly Sheet[],
  name?: string,
  chosen?: Project.Columns,
  advice = "Add or restore it in Excel, or check the Q&A log columns in Project Settings.",
  renamed = "If it was renamed, choose the log again in Project Settings.",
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
        ? [locate(rows, chosen, advice, sheet.lastHidden)]
        : []
    return matches.map(({ row: header, pairs }) => {
      const { columns, at, get } = access(sheet, Object.fromEntries(pairs.map((pair) => [pair.key, pair.column])))
      if (Object.keys(columns).length !== pairs.length) throw new Error("Clarify duplicate column headings.")
      // Every column with content from the heading row down. Without a heading, its value is null.
      const used = new Set(rows.flatMap(({ row, items }) => (row < header ? [] : items.map((cell) => cell.col))))
      const headings = [...used].sort(byColumn).map((col) => {
        const value = original.cells[col + header] ?? ""
        return { col, value: String(value).trim() ? value : null }
      })
      const data = rows
        .filter(({ items }) => items.some((c) => c.value === null || String(c.value).trim()))
        .map(({ row }) => row)
        .filter((n) => n > header)
      const questions = data.filter((n) => get("question", n).trim())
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
              return typeof identity === "string" && normalize(identity) ? [field + ": " + normalize(identity)] : []
            }),
          ),
        ),
      ].sort()
      return { sheet, header, headings, columns, at, get, data, questions, cover }
    })
  })
  if (found.length !== 1) throw new Error("Confirm a unique Q&A sheet and headings in Project Settings.")
  return found[0]!
}
// Replies in a returned or sent copy are matched and copied by five columns. Bankers often remove the others.
export function copy(file: string, book: readonly Sheet[], name?: string, chosen?: Project.Columns) {
  if (chosen && !chosen.answer) throw new Error("This log has no Answer column, so it can't take replies.")
  try {
    const visible = book.filter((sheet) => sheet.visibility === "visible")
    if (chosen && !name && visible.length > 1)
      throw new Error("This copy has more than one sheet. Name the one with the replies.")
    const ignored = { raised: null, party: null, category: null, status: null, priority: null }
    const columns = chosen && { ...chosen, ...ignored }
    return log(name ? book : visible, name, columns, undefined, "Name the sheet with the replies.")
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : error}`)
  }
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
          ? `Rows ${first!.row} and ${second.row} both look like heading rows. Remove one, or choose the row.`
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
        return { row, cells: texts.map(({ text }) => ({ text })), columns }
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
type Change = { cell: string; value: string | number | { date: string }; before: string | number; source?: string }

// Some workbooks can't hold a date before 1904, and here it is a typo.
function checkDate(date: string, location: string) {
  if (
    date < "1904" ||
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
        `${location} has no ${Template.columns[key]} column. Inspect the log without the return, add the heading, save, then compare again.`,
      )
    const source = `${returned.sheet.name}!${returned.at(key, from)} Q${returned.get("number", from)} → local Q${working.get("number", to)} · ${working.get("question", to)} · ${working.get("reference", to)}`
    return [{ cell: working.at(key, to), value, source }]
  })
}

export function prepare(
  { working, returned, sent, create }: { working: Log; returned?: Log; sent?: Log; create?: boolean },
  input: typeof Proposal.Type,
  today: string,
) {
  const blank = working.questions.length > 0 && working.questions.every((row) => !working.get("number", row))
  if (working.sheet.lastHidden >= working.header && (input.headings?.length || (input.append?.length && blank)))
    throw new Error(
      "This sheet has hidden rows or columns with content. Unhide them, or clear the filter, in Excel first.",
    )
  const changes: Change[] = []
  const columns = { ...working.columns }
  const untitled = working.headings.find(
    ({ col, value }) =>
      typeof value !== "string" && working.questions.some((row) => whole(Number(working.sheet.cells[col + row]))),
  )
  let end = working.headings.findLast((cell) => cell.value !== null)!.col
  for (const key of input.headings ?? []) {
    const value = Template.columns[key]
    const used = columns[key] ?? working.headings.find((cell) => normalize(`${cell.value}`) === normalize(value))?.col
    if (used)
      throw new Error(
        `${working.sheet.name}!${used}${working.header} is already the ${value} heading. The banker can check the Q&A log columns in Project Settings.`,
      )
    if (key === "number" && untitled)
      throw new Error(
        `Column ${untitled.col} has numbers but no heading in row ${working.header}. Give it one in Excel. If these are the question numbers, also choose it in Project Settings.`,
      )
    // Notes without a heading must not become the new column's values.
    do end = nextColumn(end)
    while (working.headings.some((cell) => cell.col === end))
    if (end === "XFE") throw new Error("There is no free column to the right.")
    columns[key] = end
    changes.push({ cell: end + working.header, value, before: "" })
  }
  // The rest of the batch can use the new columns.
  const w = { ...working, ...access(working.sheet, columns) }
  if (!w.sheet.editable) throw new Error(locked)
  if (
    (returned && (create || input.edits || input.append || input.headings)) ||
    (!returned && (input.transfers || sent))
  )
    throw new Error("Use only inspected transfers for a return.")
  if (
    [returned, sent].some(
      (log) => log && (log.cover.length !== w.cover.length || log.cover.some((v, i) => v !== w.cover[i])),
    )
  )
    throw new Error(
      `Hold the entire return${input.transfers?.[0] ? ` from returned row ${input.transfers[0].from}` : ""}. The deal or target evidence is missing or differs. Compare the cover details and select the correct working, returned and sent copies.`,
    )
  const targets = new Set<string>()
  const dates = [w.columns.raised, w.columns.date]
  const fallback = input.undated ? undefined : today
  const add = (cell: string, value: string | number, source?: string) => {
    const before = w.sheet.cells[cell] ?? ""
    if (!cell || String(value).trim() === "" || w.sheet.cells[cell] === null || targets.has(cell))
      throw new Error(
        `${w.sheet.name}!${cell || "(missing cell)"} can't be written. It may be merged, repeated or unsupported, or the new value is blank. Confirm one writable cell for each change.`,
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
  // A formula without a result yet, filled down to take over its row.
  const fillsItself = (cell: string) => w.sheet.cells[cell] === ""
  const revised = new Map<number, string>()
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
    if (field === "question" && normalize(edit.value) !== normalize(w.get(field, row))) revised.set(row, edit.value)
    add(edit.cell, edit.value)
    if (!fallback || field !== "answer" || w.get(field, row)) continue
    const date = w.at("date", row)
    const blank = !w.get("date", row) && !fillsItself(date)
    if (date && blank && !edits.some((other) => other.cell === date)) add(date, fallback)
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
        "Adding questions needs Number and Status columns. If the sheet has them under other names, the banker can choose them in Project Settings. Otherwise propose the missing ones in headings.",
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
    const numbered = w.questions.map((row, i) => ({ row, number: blank ? i + 1 : Number(w.get("number", row)) }))
    const other = numbered.filter(({ number }) => !whole(number))
    if (other.length) {
      const rows = new Intl.ListFormat("en-GB").format(other.map(({ row }) => String(row)))
      throw new Error(
        `Adding questions needs whole numbers in the Number column. ${other.length > 1 ? `Rows ${rows} aren't` : `Row ${rows} isn't`} numbered.`,
      )
    }
    for (const { row, number } of numbered) {
      if (numbers.has(number))
        throw new Error(
          `Request row ${row} repeats number ${number}. Resolve the numbering in the workbook and compare again.`,
        )
      numbers.add(number)
      largest = Math.max(largest, number)
      if (blank) add(w.at("number", row), number)
    }
  }
  for (const [i, entry] of (input.append ?? []).entries()) {
    const row = last + i + 1
    if ((entry.row !== undefined && entry.row !== row) || row > 1048576)
      throw new Error(
        `Cannot append at row ${entry.row ?? row}. Confirm the first available row after the request list.`,
      )
    const number = entry.number ?? largest + 1
    if (!whole(number) || numbers.has(number))
      throw new Error(
        `Append row ${row} has an invalid or duplicate request number. Confirm an unused positive whole number.`,
      )
    numbers.add(number)
    largest = Math.max(largest, number)
    checkQuestion(entry.question, row)
    if (entry.raised) checkDate(entry.raised, `Append row ${row}`)
    add(w.at("number", row), number)
    add(w.at("status", row), "Open")
    const raised = entry.raised ?? (w.columns.raised && !fillsItself(w.at("raised", row)) ? fallback : undefined)
    for (const [key, value] of Object.entries({ ...entry, raised })) {
      if (key === "row" || key === "number" || value === undefined) continue
      const cell = w.at(key as Field, row)
      if (!cell)
        throw new Error(
          `Append row ${row} has no ${key} heading. Propose it in headings if the sheet has none, or omit the optional field.`,
        )
      add(cell, value)
    }
  }
  const own = Object.values(working.columns).map((col) => col + working.header)
  return { changes, header: w.header, own, append: input.append?.length ?? 0 }
}
