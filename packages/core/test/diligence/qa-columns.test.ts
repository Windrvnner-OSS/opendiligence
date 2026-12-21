import { expect, test } from "bun:test"
import { Workbook } from "@opencode/core/diligence/qa/log"

const sheet = {
  name: "Requests",
  visibility: "visible" as const,
  editable: true,
  internal: false,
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

const repeated = Object.fromEntries(Object.entries(sheet.cells).map(([cell, value]) => [cell.replace("3", "9"), value]))
test.each([
  [
    { cells: { ...sheet.cells, C3: "Answer" } },
    columns,
    'The "Seller Response" heading is missing. Check the Q&A log columns in Project Settings.',
  ],
  [{ cells: { ...sheet.cells, G3: "status " } }, columns, 'The "Status" heading appears twice. Rename one in Excel.'],
  [{ cells: { ...sheet.cells, ...repeated } }, columns, "Rows 3 and 9 both contain the Q&A log headings. Remove one."],
  [{ visibility: "hidden" as const, editable: false, cells: {} }, columns, "This sheet is hidden. Unhide it in Excel."],
  [{}, { ...columns, question: null }, "Confirm a unique Q&A sheet and headings in Project Settings."],
])("names the heading or rows that stop a log from being read (%#)", (change, columns, message) => {
  expect(() => Workbook.log([{ ...sheet, ...change }], sheet.name, columns)).toThrow(message)
})

const headings = { A2: "Number", B2: "Question", A14: "ID", B14: "Request" }
test.each([
  [{ visibility: "hidden" as const, editable: false, cells: {} }, false, "This sheet is hidden. Unhide it in Excel."],
  [
    { visibility: "veryHidden" as const, editable: false, cells: {} },
    false,
    "This sheet is hidden and Excel's Unhide menu doesn't list it. Ask whoever made the workbook to unhide it.",
  ],
  [{ editable: false }, false, "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel."],
  [{}, true, "No Question column was found. Choose the heading row and columns."],
  [{ cells: headings }, true, "Rows 2 and 14 both look like heading rows. Remove one, or choose the row."],
])("describes each sheet with one plain reason (%#)", (change, usable, reason) => {
  expect(Workbook.describe({ ...sheet, ...change })).toMatchObject({ name: "Requests", usable, reason })
})

test("recognizes known headings and leaves the rest to the banker", () => {
  const found = Workbook.describe(sheet)
  expect(found.header).toBe(3)
  expect(found.columns).toEqual({ status: "Status", date: "Date Replied" })
  expect(found.rows.map(({ row }) => row)).toEqual([1, 3, 4])
  expect(found.rows[2]?.cells).toEqual([
    { column: "B", text: "Please provide the schedule." },
    { column: "C", text: "Uploaded." },
    { column: "E", text: "Closed" },
  ])
  // Neither of two matching columns is picked.
  expect(Workbook.describe({ ...sheet, cells: { ...sheet.cells, G3: "Response Date" } }).columns).toEqual({
    status: "Status",
  })
  const long = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`A${i + 1}`, "Note"]))
  expect(Workbook.describe({ ...sheet, cells: long }).rows).toHaveLength(20)
  expect(Workbook.describe({ ...sheet, cells: { ...sheet.cells, A8: "ID", B8: "Question" } }).header).toBe(8)
})
