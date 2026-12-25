import { expect, test } from "bun:test"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { Replies } from "@opencode/core/diligence/qa/replies"
import { WorkbookTools } from "@opencode/core/tool/plugin/qa"

type Sheet = Parameters<typeof Workbook.log>[0][number]
type Cells = Record<string, string | number>
const columns = {
  ...{ raised: null, party: null, category: null, priority: null, reference: null },
  ...{ number: "No.", question: "Question", answer: "Reply", date: "Replied on", status: "Status" },
}
// Two lists with their own titles. The lower one has its columns in another order, and no Status.
const cells: Cells = {
  A1: "Project Alder",
  ...{ A3: "Legal", A4: "No.", B4: "Question", C4: "Reply", D4: "Replied on", E4: "Status" },
  ...{ A5: 1, B5: "Provide the leases.", E5: "Open", A6: 2, B6: "Provide the permits.", E6: "Open" },
  ...{ B10: "Tax", B11: "Reply", C11: "Question", D11: "No.", E11: "Response Date" },
  ...{ C12: "Provide the tax returns.", D12: 3, C13: "Confirm the tax residence.", D13: 4 },
}
const sheet = (cells: Cells, change?: Partial<Sheet>): Sheet => ({
  ...{ name: "Q&A", visibility: "visible", editable: true, internal: false, hidden: {}, hiddenRows: [] },
  ...{ hiddenColumns: [], tables: [], merged: [], formulas: [], reads: [] },
  cells,
  ...change,
})
const read = (list: number, all = cells, change?: Partial<Sheet>) =>
  Workbook.log([sheet(all, change)], "Q&A", columns, undefined, undefined, undefined, list)
const add = (working: ReturnType<typeof read>, count = 1) =>
  Workbook.prepare(
    { working },
    { append: Array.from({ length: count }, (_, i) => ({ question: `New ${i + 1}` })), undated: true },
    "2026-12-22",
  )

test("each list has its own title, columns and questions", () => {
  expect(read(4)).toMatchObject({ title: "Legal", questions: [5, 6], missing: [] })
  expect(read(11)).toMatchObject({
    ...{ title: "Tax", questions: [12, 13], missing: ["status"], others: [{ header: 4, title: "Legal" }] },
    columns: { answer: "B", question: "C", number: "D", date: "E" },
  })
  expect(Workbook.listed(read(4)).map(({ row }) => row)).toEqual([5, 6])
  expect(() => Workbook.log([sheet(cells)], "Q&A", columns)).toThrow(
    "Q&A has several lists of questions: “Legal” with headings in row 4 and “Tax” with headings in row 11.",
  )
  // Settings and qa_select use the headings the banker chose.
  expect(Workbook.checkLog([sheet(cells)], "Q&A", columns).header).toBe(4)
})

test("a title directly below a list isn't its last question", () => {
  const { A5, A6, D12, D13, ...plain } = cells
  // Without numbers, only the row above the headings can be told from a question.
  for (const all of [cells, plain]) {
    const joined = { ...all, B7: "Provide the plans.", ...(all === cells && { A7: 5 }), B10: "" }
    expect(read(4, { ...joined, B9: "Tax" })).toMatchObject({ questions: [5, 6, 7], next: 9 })
  }
  expect(read(11, { ...cells, B9: "Part 2" })).toMatchObject({ title: "Part 2 / Tax" })
})

test("a last question that is read as the next title is shown in full with both lists", () => {
  const question = "Provide every environmental permit for the northern site, with any notices since 2019."
  const { A5, A6, B10, D12, D13, ...plain } = cells
  const all = { ...plain, B10: question }
  expect(WorkbookTools.page(read(4, all), "Log.xlsx", 1)?.otherLists).toEqual([{ header: 11, title: question }])
  expect(WorkbookTools.page(read(11, all), "Log.xlsx", 1)?.title).toBe(question)
})

test("each list has its own hidden columns and no hidden rows of the others", () => {
  // The number columns of both lists are hidden, the lower one under a name that only the app knows.
  const { A4, A5, A6, D11, D12, D13, ...visible } = cells
  const hidden = { A4: "No.", A5: 1, A6: 2, D11: "Number", D12: 3, D13: 4 }
  const hiddenColumns: Sheet["hiddenColumns"] = [
    ["A", "A"],
    ["D", "D"],
  ]
  const list = (header: number) =>
    Workbook.copy("Return.xlsx", [sheet(visible, { hidden, hiddenColumns })], undefined, columns, header)
  expect(list(4).all.columns.number).toBe("A")
  expect(list(11).all.columns).toMatchObject({ number: "D", question: "C", answer: "B" })
  expect(Workbook.listed(list(4)).map(({ row }) => row)).toEqual([5, 6])
  expect(Workbook.listed(list(11)).map(({ row, values }) => [row, values[0]])).toEqual([
    [12, "[hidden column D] 3"],
    [13, "[hidden column D] 4"],
  ])
  // Hidden content above the first list, or with a list's own title, is still listed.
  const above: Partial<Sheet> = { hidden: { F1: "Internal", F9: "Draft" }, hiddenColumns: [["F", "F"]] }
  expect(Workbook.listed(read(4, cells, above)).map(({ row }) => row)).toEqual([1, 5, 6])
  expect(Workbook.listed(read(11, cells, above)).map(({ row }) => row)).toEqual([9, 12, 13])
  expect(read(11, cells, above).title).toBe("[hidden column F] Draft / Tax")
})

test("new questions go into the free rows of their list and never into the next one", () => {
  const { changes, notes } = add(read(4), 3)
  expect(changes.filter(({ cell }) => /^[AB]/.test(cell)).map(({ cell, value }) => [cell, value])).toEqual([
    ...[
      ["A7", 5],
      ["B7", "New 1"],
      ["A8", 6],
      ["B8", "New 2"],
      ["A9", 7],
      ["B9", "New 3"],
    ],
  ])
  expect(notes).toEqual(["List: “Legal” with headings in row 4"])
  const full = "In Excel, insert 2 rows above row 10, then try again."
  expect(() => add(read(4), 5)).toThrow(`Q&A has too few free rows for the new questions. ${full}`)
  // A total stays below the questions.
  expect(() => add(read(4, { ...cells, A7: "Total", B7: 2 }))).toThrow("insert a row above row 7, then try again.")
  // The last list goes on as before.
  const last = add(read(11))
  expect(last.changes.map(({ cell, value }) => [cell, value])).toEqual([
    ["D14", 5],
    ["C14", "New 1"],
  ])
  expect(last.notes).toContain("Headings this list doesn't have: Status")
})

test("a heading added to one list isn't demanded from the others", () => {
  const { changes } = Workbook.prepare({ working: read(11) }, { headings: ["category"], undated: true }, "2026-12-22")
  expect(changes).toEqual([{ cell: "F11", value: "Category", before: "" }])
  const saved = { ...cells, F11: "Category" }
  // The save adds the heading to the log's columns.
  const chosen = { ...columns, category: "Category" }
  const list = (header: number, all: Cells = saved) =>
    Workbook.log([sheet(all)], "Q&A", chosen, undefined, undefined, undefined, header)
  expect(list(4)).toMatchObject({ questions: [5, 6], missing: ["category"] })
  expect(list(11)).toMatchObject({ columns: { category: "F" }, missing: ["status"] })
  expect(Workbook.checkLog([sheet(saved)], "Q&A", chosen).header).toBe(4)
  // Renamed or deleted in every list, it is still missed.
  expect(() => list(4, cells)).toThrow('The "Category" heading is missing.')
})

test("a list with another name for Question can have the most of the chosen headings", () => {
  const all = {
    ...{ A1: "No.", B1: "Question", C1: "Reply", A2: 1, B2: "Provide the leases." },
    ...{ A5: "No.", B5: "Request", C5: "Reply", D5: "Category", A6: 2, B6: "Provide the permits." },
  }
  const chosen = { ...columns, date: null, status: null, category: "Category" }
  const list = (header: number) => Workbook.log([sheet(all)], "Q&A", chosen, undefined, undefined, undefined, header)
  expect(list(1)).toMatchObject({ questions: [2], missing: ["category"] })
  expect(list(5)).toMatchObject({ questions: [6], missing: [], columns: { question: "B", category: "D" } })
  // Only a chosen name counts, not another one for the same field.
  expect(() => Workbook.checkLog([sheet({ ...all, D5: "Topic" })], "Q&A", chosen)).toThrow(
    '"Category" heading is missing',
  )
})

test("the list with the most of the chosen headings can have another name for Answer", () => {
  const all = {
    ...{ A1: "No.", B1: "Question", C1: "Reply", A2: 1, B2: "Provide the leases." },
    ...{ A5: "No.", B5: "Question", C5: "Response", D5: "Status", A6: 2, B6: "Provide the permits.", C6: "Attached." },
  }
  const chosen = { ...columns, date: null }
  const list = (all: Cells, header?: number) =>
    Workbook.log([sheet(all)], "Q&A", chosen, undefined, undefined, undefined, header)
  expect(list(all, 1)).toMatchObject({ columns: { answer: "C" }, missing: ["status"] })
  expect(list(all, 5)).toMatchObject({ columns: { answer: "C", status: "D" }, missing: [] })
  // With one list, only the chosen name counts.
  const { A5, B5, C5, D5, ...one } = all
  expect(() => list({ ...one, C1: "Response", D1: "Status" })).toThrow('The "Reply" heading is missing.')
})

test("the chosen headings are found in whichever list has them", () => {
  const all = { ...cells, F11: " category " }
  const log = Workbook.checkLog([sheet(all)], "Q&A", { ...columns, category: "Category" })
  expect(log.spelled).toMatchObject({ status: "Status", category: " category ", question: "Question", party: null })
})

test("Project Settings gets the headings of every list on a sheet", () => {
  const long = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`C${14 + i}`, `Question ${i}`]))
  const third = { A60: "No.", B60: "Question", C60: "Answer", D60: "Category" }
  expect(Workbook.describe(sheet({ ...cells, ...long, ...third })).rows.at(-1)).toMatchObject({
    row: 60,
    columns: { category: "Category" },
  })
})

test("the totals row of a list above another one stays where it is", () => {
  const list = (header: number, last: number) =>
    read(header, cells, {
      tables: [{ columns: ["A", "E"], rows: [4, last], totals: true, headings: true }],
    })
  // The total in row 8 leaves one free row.
  expect(add(list(4, 8)).changes.map(({ cell }) => cell)).toContain("B7")
  expect(() => add(list(4, 8), 2)).toThrow(
    "too few free rows for the new questions. In Excel, insert a row above row 8,",
  )
  expect(() => add(list(4, 7))).toThrow("too few free rows for the new question. In Excel, insert a row above row 7,")
  expect(add(list(11, 7)).changes.map(({ cell }) => cell)).toContain("C14")
})

test("numbers go on over the sheet, unless the lists have their own", () => {
  const number = (working: ReturnType<typeof read>) => add(working).changes.map(({ value }) => value)
  expect(number(read(4))).toContain(5)
  const own = { ...cells, D12: 1, D13: 2 }
  expect(number(read(4, own))).toContain(3)
  expect(number(read(11, own))).toContain(3)
  // An empty list goes on too.
  const { C12, C13, D12, D13, ...empty } = cells
  expect(number(read(11, empty))).toEqual([3, "New 1"])
  // So do questions that have no number yet.
  const { D12: _, D13: __, ...unnumbered } = cells
  expect(number(read(11, unnumbered))).toEqual([3, 4, 5, "New 1"])
  // Only the banker knows what follows 1.1, but the other questions still need a number that is free.
  expect(number(read(11, { ...unnumbered, A6: 1.1 }))).toEqual([2, 3, 4, "New 1"])
})

test("a prepared number is used before the next list", () => {
  const prepared = { ...cells, A7: 3, A8: 4, D12: 5, D13: 6 }
  expect(add(read(4, prepared), 2).changes.map(({ cell }) => cell)).toEqual(["E7", "B7", "E8", "B8"])
  expect(() => add(read(4, prepared), 4)).toThrow("insert a row above row 10")
})

test("only the cells of the list can be changed", () => {
  const edit = (list: number, cell: string) =>
    Workbook.prepare({ working: read(list) }, { edits: [{ cell, value: "Done." }], undated: true }, "2026-12-22")
  expect(edit(11, "B12").changes).toMatchObject([{ cell: "B12", value: "Done." }])
  expect(() => edit(4, "B12")).toThrow("B12 is outside an existing request")
  expect(() => edit(11, "C5")).toThrow("C5 is outside an existing request")
})

test("other headings right above the headings don't start a list", () => {
  const group = { A3: "Question", C3: "Answer" }
  const log = Workbook.log([sheet({ ...group, A4: "No.", B4: "Query", C4: "Reply", A5: 1, B5: "Why?" })], "Q&A", {
    ...columns,
    ...{ question: "Query", date: null, status: null },
  })
  expect(log).toMatchObject({ header: 4, questions: [5], others: [] })
})

test("a later list can have other headings right above its own too", () => {
  const all = {
    ...{ A1: "No.", B1: "Query", C1: "Reply", D1: "Status", A2: 1, B2: "Why?" },
    ...{ A4: "Tax", B5: "Question", C5: "Answer" },
    ...{ A6: "No.", B6: "Query", C6: "Reply", D6: "Status", A7: 2, B7: "When?" },
  }
  const chosen = { ...columns, question: "Query", date: null }
  const list = (header: number) => Workbook.log([sheet(all)], "Q&A", chosen, undefined, undefined, undefined, header)
  expect(list(1)).toMatchObject({ questions: [2], next: 4, others: [{ header: 6, title: "Tax" }] })
  expect(list(6)).toMatchObject({ questions: [7], columns: { question: "B", answer: "C" } })
})

test("a returned copy is compared list by list, and the banker sees which one wasn't", () => {
  const copy = (list?: number) =>
    Workbook.copy("Return.xlsx", [sheet({ ...cells, C5: "Uploaded.", B12: "Attached." })], undefined, columns, list)
  expect(() => copy()).toThrow("Return.xlsx: Q&A has several lists of questions")
  const { changes, notes } = Replies.prepare({ working: read(11), returned: copy(11) })
  expect(changes.map(({ cell, value }) => [cell, value])).toContainEqual(["B12", "Attached."])
  expect(changes.some(({ value }) => value === "Uploaded.")).toBe(false)
  expect(notes).toContain("List: “Tax” with headings in row 11")
  expect(notes).toContain("Not compared: the returned copy also has the list “Legal” with headings in row 4")
})
