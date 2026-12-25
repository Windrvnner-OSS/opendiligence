import { expect, test } from "bun:test"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { Replies } from "@opencode/core/diligence/qa/replies"

const sheet = {
  name: "Requests",
  visibility: "visible" as const,
  editable: true,
  internal: false,
  hidden: {},
  hiddenRows: [],
  hiddenColumns: [],
  tables: [],
  merged: [],
  formulas: [],
  reads: [],
  cells: {
    A1: "Project Alder",
    A3: "Q #",
    B3: "Questions",
    C3: "Seller Response",
    D3: "Date Replied",
    E3: "Status",
    F3: "VDR Ref",
    A4: 1,
    B4: "Please provide the schedule.",
    C4: "Uploaded.",
    E4: "Closed",
  },
}
const columns = {
  number: "Q #",
  raised: null,
  party: null,
  category: null,
  status: "Status",
  priority: null,
  question: "Questions",
  date: "Date Replied",
  answer: "Seller Response",
  reference: "VDR Ref",
}

test("finds columns by heading text after they move", () => {
  const cells = {
    // The banker chose "Not in this sheet" for Priority, so its heading stays unused.
    A5: "Priority",
    B5: "VDR Ref",
    C5: " seller  RESPONSE",
    D5: "Status",
    E5: "Date Replied",
    F5: "Questions",
    H5: "Q #",
    C6: "Uploaded.",
    F6: "Please provide the schedule.",
    H6: 1,
  }
  const log = Workbook.log([{ ...sheet, cells }], sheet.name, columns)
  expect(log.header).toBe(5)
  expect(log.columns).toEqual({ reference: "B", answer: "C", status: "D", date: "E", question: "F", number: "H" })
  expect(log.questions).toEqual([6])
  expect(log.get("answer", 6)).toBe("Uploaded.")
})

const lower = Object.fromEntries(Object.entries(sheet.cells).map(([cell, value]) => [cell.replace("3", "40"), value]))
test.each([
  [
    { cells: { ...sheet.cells, C3: "Answer" } },
    columns,
    'The "Seller Response" heading is missing. Add or restore it in Excel, or check the Q&A log columns in Project Settings.',
  ],
  [{ cells: { ...sheet.cells, G3: "status " } }, columns, 'The "Status" heading appears twice. Rename one in Excel.'],
  [
    // The title has as many chosen headings as the heading row.
    { cells: { A1: "Questions", A3: "Q #", B3: "Question", C3: "Reply" } },
    { ...columns, status: null },
    'The "Questions" heading is missing.',
  ],
  [
    // The question row has the chosen heading as its Type, and more text than the heading row.
    { cells: { A3: "Request", B3: "Type", A4: "Supply the lease.", B4: "Request", C4: "Urgent" } },
    { ...columns, number: null, status: null, question: "Request", date: null, answer: null, reference: null },
    "Rows 3 and 4 both contain the Q&A log headings. Remove one.",
  ],
  [
    {},
    { ...columns, priority: "Status" },
    'The "Status" heading is chosen for two columns. Choose a different heading for each.',
  ],
  [{ visibility: "hidden" as const, editable: false, cells: {} }, columns, "This sheet is hidden. Unhide it in Excel."],
  [{}, { ...columns, question: null }, "Confirm a unique Q&A sheet and headings in Project Settings."],
  [
    { name: "Log" },
    columns,
    'The workbook has no sheet named "Requests". If it was renamed, choose the log again in Project Settings.',
  ],
  [
    // Status is in a hidden column, which ends in the heading row.
    { cells: { ...sheet.cells, E3: "" }, hidden: { E3: "Status" } },
    columns,
    'The "Status" heading is missing. If its column is hidden, unhide it in Excel. Add or restore it in Excel, or check',
  ],
])("names the heading or rows that stop a log from being read (%#)", (change, columns, message) => {
  expect(() => Workbook.log([{ ...sheet, ...change }], sheet.name, columns)).toThrow(message)
})

const shifted = Object.entries(lower).flatMap(([cell, value]) =>
  cell.endsWith("40") ? [[String.fromCharCode(cell.charCodeAt(0) + 1) + "40", value]] : [],
)
test.each<[string, Record<string, string | number>]>([
  ["the same", lower],
  ["edited in the first", { ...lower, E3: "State" }],
  ["incomplete in the second", { ...lower, E40: "" }],
  ["complete, one column to the right", Object.fromEntries(shifted)],
  ["edited in the first, one column to the right", { ...Object.fromEntries(shifted), E3: "State" }],
  ["incomplete in the second, one column to the right", { ...Object.fromEntries(shifted), F40: "" }],
])("a repeated heading row starts another list (%s)", (_, change) => {
  const cells = { ...sheet.cells, ...change }
  const read = (list?: number) =>
    Workbook.log([{ ...sheet, cells }], sheet.name, columns, undefined, undefined, undefined, list)
  expect(read(3)).toMatchObject({ header: 3, questions: [4], others: [{ header: 40, title: "" }] })
  expect(read(40)).toMatchObject({ header: 40, others: [{ header: 3 }] })
  expect(() => read()).toThrow("headings in row 3 and headings in row 40. Name one by its heading row.")
  expect(() => read(4)).toThrow("Name one by its heading row.")
})

test("a question whose Type repeats a heading is not a heading row", () => {
  const cells = { A1: "Request", B1: "Response", C1: "Type", A2: "Supply the lease.", C2: "Request" }
  const chosen = { ...columns, number: null, status: null, date: null, reference: null }
  const log = Workbook.log([{ ...sheet, cells }], sheet.name, { ...chosen, question: "Request", answer: "Response" })
  expect(log).toMatchObject({ header: 1, questions: [2] })
})

const lists = { ...sheet, name: "Lists", visibility: "hidden" as const, editable: false, cells: {} }
// The banker removed Status before sending. The other side added a column with a name the app knows.
const returned = {
  A1: "Project Alder",
  A2: "Seller Response",
  B2: "Questions",
  C2: "Date Replied",
  D2: "Q #",
  E2: "VDR Ref",
  F2: "Response",
  A3: "4 March.",
  B3: "Confirm the lease date.",
  C3: "2026-12-18",
  F3: "Final",
}
test("reads a returned copy with the log's own headings", () => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, B5: returned.B3 } }], sheet.name, columns)
  const read = (other: typeof lists | typeof sheet, name?: string) => {
    const copy = Workbook.copy("Return.xlsx", [other, { ...sheet, name: "Return", cells: returned }], name, columns)
    return Replies.prepare({ working, returned: copy }).changes
  }
  const reply = [
    { cell: "C5", value: "4 March." },
    { cell: "D5", value: { date: "2026-12-18" } },
  ]
  expect(read(lists)).toMatchObject(reply)
  expect(read(sheet, "Return")).toMatchObject(reply)
  // Only the question and the answer are needed. The date has another heading here.
  const { D2, E2, F2, F3, ...short } = returned
  const copy = Workbook.copy("Return.xlsx", [{ ...sheet, cells: { ...short, C2: "Sent on" } }], undefined, columns)
  expect(copy.columns).toEqual({ answer: "A", question: "B" })
  const { changes } = Replies.prepare({ working, returned: copy })
  expect(changes).toMatchObject([reply[0]!])
})

test.each([
  [
    [{ ...sheet, cells: { ...returned, B2: "Points" } }],
    columns,
    'The "Questions" heading is missing. Rename that column in this copy to match the log.',
  ],
  [
    [{ ...sheet, cells: { ...returned, A2: "Comments" } }],
    columns,
    'The "Seller Response" heading is missing. Rename that column in this copy to match the log.',
  ],
  [[sheet, { ...sheet, name: "Return" }], columns, "This copy has more than one sheet. Name the one with the replies."],
  [[sheet], undefined, "Confirm a unique Q&A sheet and headings in Project Settings."],
])("names the copy and what stops it from being read (%#)", (book, columns, message) => {
  expect(() => Workbook.copy("Return.xlsx", book, undefined, columns)).toThrow("Return.xlsx: " + message)
})

test("a log without an Answer column can't take replies, whichever copy is read", () => {
  const read = () => Workbook.copy("Return.xlsx", [sheet], undefined, { ...columns, answer: null })
  expect(read).toThrow(/^This log has no Answer column, so it can't take replies\.$/)
})

test("a sheet that was renamed, hidden or protected after setup says so, with or without a map", () => {
  const cells = { A1: "Number", B1: "Question", C1: "Answer" }
  const log = { ...sheet, cells }
  const chosen = { ...columns, number: "Number", question: "Question", answer: "Answer" }
  const map = { ...chosen, status: null, date: null, reference: null }
  for (const columns of [undefined, map]) {
    const read = (change: object) => Workbook.log([{ ...log, ...change }], sheet.name, columns)
    expect(() => read({ name: "Log" })).toThrow(
      'The workbook has no sheet named "Requests". If it was renamed, choose the log again in Project Settings.',
    )
    expect(() => read({ visibility: "hidden", cells: {} })).toThrow("This sheet is hidden. Unhide it in Excel.")
    const edits = [{ cell: "C2", value: "Yes." }]
    expect(() => Workbook.prepare({ working: read({ editable: false }) }, { edits }, "2026-12-22")).toThrow(
      "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel.",
    )
    expect(() => Workbook.copy("Return.xlsx", [log], "Replies", columns)).toThrow(
      'Return.xlsx: The workbook has no sheet named "Replies". Name the sheet with the replies.',
    )
  }
})

// Merged group headings above the real ones, in B2:C2 and D2:E2, and a merged title in A1:E1.
const grouped = {
  ...sheet,
  merged: [
    ["A1", "E1"],
    ["B2", "C2"],
    ["D2", "E2"],
  ] as [string, string][],
  cells: {
    A1: "Project Alder Q&A list - 10 December",
    B1: null,
    B2: "Question",
    C2: null,
    D2: "Answer",
    E2: null,
    A3: "Number",
    B3: "Question",
    C3: "Reference",
    D3: "Answer",
    E3: "Response Date",
    A4: 1,
    B4: "Provide the lease.",
    C4: "Lease.pdf",
  },
}
const map = {
  ...columns,
  number: "Number",
  status: null,
  question: "Question",
  date: "Response Date",
  answer: "Answer",
}
test("merged group headings are read only with a map", () => {
  const found = { number: "A", question: "B", reference: "C", answer: "D", date: "E" }
  const log = Workbook.checkLog([grouped], sheet.name)
  expect(log).toMatchObject({ header: 3, columns: found, questions: [4], cover: [] })
  expect(Workbook.describe(grouped).reason).toBe(
    "Rows 2 and 3 both look like heading rows. Remove one, or choose the row.",
  )
  // The sheet's own heading can be merged too.
  const own = { ...grouped, merged: [...grouped.merged, ["B3", "B3"] as [string, string]] }
  expect(() => Workbook.log([own], sheet.name)).toThrow("Confirm a unique Q&A sheet")
  expect(Workbook.log([own], sheet.name, { ...map, reference: "Reference" }).columns).toEqual(found)
})

test("a log without a map reads formulas, but not as headings", () => {
  const cells = {
    A1: "Number",
    B1: "Question",
    C1: "Status",
    A2: 1,
    B2: "Provide the lease.",
    A40: "Number",
    B40: "Question",
  }
  const log = Workbook.checkLog([{ ...sheet, formulas: [["A2"], ["A40"], ["B40"]], cells }], sheet.name)
  expect(log.header).toBe(1)
  expect(log.get("number", 2)).toBe("1")
})

test("a merged heading isn't added again to a log without a map", () => {
  const cells = { A1: "Number", B1: "Question", C1: "Status", D1: null }
  const working = Workbook.log([{ ...sheet, merged: [["C1", "D1"]], cells }], sheet.name)
  expect(working.columns).toEqual({ number: "A", question: "B" })
  expect(() => Workbook.prepare({ working }, { headings: ["status"] }, "2026-12-22")).toThrow(
    "Requests!C1 is already the Status heading.",
  )
})

test("a merged answer in a log without a map is read", () => {
  const cells = {
    A1: "Number",
    B1: "Question",
    C1: "Answer",
    A2: 1,
    B2: "Provide the lease.",
    C2: "See VDR 2",
    D2: null,
  }
  const working = Workbook.log([{ ...sheet, merged: [["C2", "D2"]], cells }], sheet.name)
  expect(Workbook.unread(working)).toEqual([])
  const change = { edits: [{ cell: "C2", value: "See VDR 3" }] }
  expect(Workbook.prepare({ working }, change, "2026-12-22").changes).toMatchObject([
    { cell: "C2", before: "See VDR 2", value: "See VDR 3" },
  ])
})

test.each([
  ["merged", { merged: grouped.merged }],
  ["a formula", { merged: grouped.merged.slice(1), formulas: [["A1"]] }],
])("a title that is %s doesn't hold a return with another date", (_, marks) => {
  const answered = { A1: "Project Alder Q&A list - 18 December", D4: "Uploaded." }
  for (const columns of [undefined, { ...map, reference: "Reference" }]) {
    const working = Workbook.log([{ ...grouped, ...marks }], sheet.name, columns)
    const copy = [{ ...grouped, ...marks, cells: { ...grouped.cells, ...answered } }]
    const returned = Workbook.copy("Return.xlsx", copy, sheet.name, columns)
    const { changes } = Replies.prepare({ working, returned })
    expect(changes).toMatchObject([{ cell: "D4", value: "Uploaded." }])
  }
})

const headings = { A2: "Number", B2: "Question", A14: "ID", B14: "Request" }
test.each([
  [{ visibility: "hidden" as const, editable: false, cells: {} }, false, "This sheet is hidden. Unhide it in Excel."],
  [
    { visibility: "veryHidden" as const, editable: false, cells: {} },
    false,
    "This sheet is hidden and Excel's Unhide menu doesn't list it. Ask whoever made the workbook to unhide it.",
  ],
  [
    { editable: false, cells: {} },
    false,
    "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel.",
  ],
  [{ cells: {} }, false, "This sheet has no headings. Choose another sheet."],
  [{ cells: { A1: 1, B1: 2 } }, false, "This sheet has no headings. Choose another sheet."],
  [{}, true, "No Question column was found. Choose the heading row and columns."],
  [{ cells: headings }, true, "Rows 2 and 14 both look like heading rows. Each starts a list of questions."],
  [
    { cells: { ...headings, A14: "question ", B14: "Number" } },
    true,
    "Rows 2 and 14 both look like heading rows. Each starts a list of questions.",
  ],
  [
    { cells: { ...headings, A14: "Number", B14: "Question", C14: "Answer" } },
    true,
    "Rows 2 and 14 both look like heading rows. Each starts a list of questions.",
  ],
])("describes each sheet with one plain reason (%#)", (change, usable, reason) => {
  expect(Workbook.describe({ ...sheet, ...change })).toMatchObject({ name: "Requests", usable, reason })
})

test("recognizes known headings and leaves the rest to the banker", () => {
  const found = Workbook.describe(sheet)
  expect(found.header).toBe(3)
  expect(found.rows.map(({ row, columns }) => [row, columns])).toEqual([
    [1, {}],
    [3, { status: "Status", date: "Date Replied" }],
    [4, {}],
  ])
  expect(found.rows[2]?.cells).toEqual(["Please provide the schedule.", "Uploaded.", "Closed"])
  // Neither of two matching columns is picked.
  const twice = Workbook.describe({ ...sheet, cells: { ...sheet.cells, G3: "Response Date" } })
  expect(twice.rows[1]?.columns).toEqual({ status: "Status" })
  const long = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`A${i + 1}`, "Note"]))
  expect(Workbook.describe({ ...sheet, cells: long }).rows).toHaveLength(20)
  const title = { B1: "Private", C1: "Draft" }
  const low = Workbook.describe({
    ...sheet,
    cells: { ...long, ...title, A30: "Question", AA30: "Owner", B30: "Status" },
  })
  expect(low).toMatchObject({ reason: undefined, header: 30 })
  expect(low.rows).toHaveLength(21)
  expect(low.rows.at(-1)?.cells).toEqual(["Question", "Status", "Owner"])
  const lower = Workbook.describe({ ...sheet, cells: { ...sheet.cells, A8: "ID", B8: "Question" } })
  expect(lower.header).toBe(8)
  expect(lower.rows.at(-1)?.columns).toEqual({ number: "ID", question: "Question" })
  // Both rows that the reason names can be chosen.
  const both = { A3: "ID", B3: "Question", A50: "No.", B50: "Question" }
  const two = Workbook.describe({ ...sheet, cells: { ...long, ...both } })
  expect(two.reason).toStartWith("Rows 3 and 50 both")
  expect(two.second).toBe(50)
  expect(two.rows.slice(19).map(({ row }) => row)).toEqual([20, 50])
})
