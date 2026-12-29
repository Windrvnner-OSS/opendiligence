import { expect, test } from "bun:test"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { WorkbookTools } from "@opencode/core/tool/plugin/qa"

test("workbook pages keep different physical row offsets and stop independently", () => {
  const log = (header: number, count: number) =>
    Workbook.log([
      {
        name: "Requests",
        visibility: "visible",
        editable: true,
        internal: false,
        hidden: {},
        hiddenRows: [],
        hiddenColumns: [],
        tables: [],
        merged: [],
        formulas: [],
        reads: [],
        cells: Object.fromEntries([
          [`A${header}`, "Question"],
          [`B${header}`, "Answer"],
          [`D${header + 1}`, "Call first"],
          ...Array.from({ length: count }, (_, i) => [`A${header + i + 1}`, `Request ${i + 1}`]),
        ]),
      },
    ])
  const working = log(5, 72)
  const returned = log(1, 38)
  const sent = log(2, 2)
  const page = WorkbookTools.page
  const w1 = page(working, "working.xlsx", 1)
  const r1 = page(returned, "returned.xlsx", 1)
  const s1 = page(sent, "sent.xlsx", 1)
  expect([w1.more, r1.more, s1.more]).toEqual([true, true, false])
  expect(w1.headings).toEqual({ A: "Question", B: "Answer", D: null })
  const w2 = page(working, "working.xlsx", 2)
  const r2 = page(returned, "returned.xlsx", 2)
  expect(w2.rows.map(([row]) => row)).toEqual(Array.from({ length: 35 }, (_, i) => 41 + i))
  expect(r2.rows.map(([row]) => row)).toEqual([37, 38, 39])
  expect(r2.more).toBe(false)
  expect(page(sent, "sent.xlsx", 2).rows).toEqual([])
  expect(page(working, "working.xlsx", 3).rows.map(([row]) => row)).toEqual([76, 77])
})

const sheet = {
  ...{ name: "Requests", visibility: "visible", editable: true, internal: true },
  ...{ tables: [], merged: [["B9", "B10"]], formulas: [], reads: [], hiddenColumns: [["F", "F"]] },
  hiddenRows: [
    [3, 3],
    [12, 14],
  ],
  // The helper gives null for a cell it can't read, such as #REF!, and for the rest of a merged area.
  cells: {
    ...{ A1: "Number", B1: "Question", C1: "Answer", D1: "Response Date", E1: "Status" },
    ...{ A2: 1, B2: "Provide the schedule.", C2: "Uploaded.", D2: "2026-12-04", E2: "Closed" },
    ...{ A4: 3, B4: "Provide the leases.", C4: null, E4: "Open" },
    ...{ A5: 4, B5: 2025, C5: "See VDR 4.", A6: 5, B6: "2026-12-01", A7: 6, B7: null, C7: "Yes." },
    ...{ C8: "Also VDR 5.", A9: 7, B9: "Provide the permits.", C9: "VDR 6", B10: null, C10: "VDR 7", A11: 8 },
  },
  hidden: { A3: 2, B3: "Any audits?", C3: "None.", D3: "2026-12-05", F3: "Call first", F2: "Internal", A13: "Note" },
} satisfies Parameters<typeof Workbook.log>[0][number]

const none = { raised: null, party: null, category: null, priority: null, reference: null }
const named = { number: "Number", question: "Question", answer: "Answer", date: "Response Date", status: "Status" }
const log = () => Workbook.log([sheet], sheet.name, { ...none, ...named })

test("a page leaves out no question or hidden cell, and says what is hidden or can't be read", () => {
  const unreadable = "(can't be read)"
  const hidden = "[hidden row 3]"
  for (const file of ["Log.xlsx", "Return.xlsx"]) {
    const page = WorkbookTools.page(log(), file, 1)
    expect(page.rows).toEqual([
      [2, "1", "Provide the schedule.", "", "Uploaded.", "2026-12-04", "Closed", "F2: [hidden column F] Internal"],
      [
        ...[3, `${hidden} 2`, `${hidden} Any audits?`, "", `${hidden} None.`, `${hidden} 2026-12-05`, ""],
        "F3: [hidden row 3, column F] Call first",
      ],
      [4, "3", "Provide the leases.", "", unreadable, "", "Open"],
      [5, "4", "2025", "", "See VDR 4.", "", "", "the question is only a number or date"],
      [6, "5", "2026-12-01", "", "", "", "", "the question is only a number or date"],
      [7, "6", unreadable, "", "Yes.", "", ""],
      [8, "", "", "", "Also VDR 5.", "", "", "no question in this row"],
      [9, "7", "Provide the permits.", "", "VDR 6", "", ""],
      [10, "", "", "", "VDR 7", "", "", "no question in this row"],
      [13, "[hidden row 13] Note", "", "", "", "", "", "no question in this row"],
    ])
  }
})

test("a formula that Excel hasn't calculated yet isn't an error", () => {
  const cells = { ...sheet.cells, A9: null, E9: null, C9: null }
  const waiting = { ...sheet, cells, formulas: [["A9", "C9", "E9"]], uncalculated: ["A9", "C9", "E9"] }
  const read = Workbook.log([waiting], sheet.name, { ...none, ...named })
  // Only an answer is needed before Excel opens the workbook.
  expect(Workbook.unread(read)).toContain("cells that can't be read: C4, B7 and C9")
  const later = "(not calculated yet)"
  expect(WorkbookTools.page(read, "Log.xlsx", 1).rows).toContainEqual([
    ...[9, later, "Provide the permits.", "", later, "", later],
  ])
})

test("the banker is told which cells of a log aren't read as they are", () => {
  expect(WorkbookTools.warning([{ file: "Log.xlsx", log: log() }])).toEqual({
    summary: "Some cells of the Q&A log can't be read",
    details: [
      "Log.xlsx: Cells that can't be read: C4 and B7",
      "Log.xlsx: Questions that are only a number or date: B5 and B6",
      "Log.xlsx: Answers without a question in their row: C8 and C10",
    ],
  })
  const chosen = { ...none, ...named, date: null, status: null }
  const cells = { A1: "Number", B1: "Question", C1: "Answer", A2: 1, B2: "Any audits?" }
  const warned = (more: object) => {
    const plain = { ...sheet, cells: { ...cells, ...more }, hidden: {} }
    return WorkbookTools.warning([{ file: "Log.xlsx", log: Workbook.log([plain], sheet.name, chosen) }])
  }
  expect(warned({})).toBeUndefined()
  expect(warned({ C4: "VDR 2" })).toEqual({
    summary: "Some rows of the Q&A log have no text question",
    details: ["Log.xlsx: Answers without a question in their row: C4"],
  })
})

test("a page says which question numbers are used more than once", () => {
  const twice = { ...sheet, cells: { ...sheet.cells, A7: " 3 ", A9: 2 } }
  const chosen = { ...none, ...named }
  const page = WorkbookTools.page(Workbook.log([twice], sheet.name, chosen), "Log.xlsx", 1)
  expect(page.repeated).toBe("Number 2 is used in rows 3 (hidden) and 9; number 3 is used in rows 4 and 7")
  expect(WorkbookTools.page(log(), "Log.xlsx", 1).repeated).toBeUndefined()
})

test("a page says which rows it leaves out because they are a separate table", () => {
  const table = { columns: ["A", "C"], rows: [7, 9], totals: false, headings: true } as const
  const page = (headings: boolean) =>
    WorkbookTools.page(
      Workbook.log([{ ...sheet, tables: [{ ...table, headings }] }], sheet.name, { ...none, ...named }),
      "Log.xlsx",
      1,
    )
  expect(page(true).separate).toBe("rows 7–9")
  expect(page(true).rows.map(([row]) => row)).not.toContain(7)
  expect(page(false).separate).toBeUndefined()
  expect(page(false).rows.map(([row]) => row)).toContain(7)
})

test("the headings of hidden columns are listed with their mark", () => {
  const { hidden, ...rest } = sheet
  const working = Workbook.log([{ ...rest, hidden: { ...hidden, F1: "Comments" } }], sheet.name, { ...none, ...named })
  const page = WorkbookTools.page(working, "Log.xlsx", 1)
  expect(page.headings).toMatchObject({ E: "Status", F: "[hidden column F] Comments" })
})

test("every comparison page includes the mapped asking party when the workbook has it", () => {
  const columns = { ...none, ...named, party: "Investor" }
  const rows = Array.from({ length: 36 }, (_, i) => [`B${i + 2}`, `Question ${i}`])
  const cells = { ...sheet.cells, ...Object.fromEntries(rows), F1: "Investor", F2: "Apollo", F37: "KKR" }
  const visible = { ...sheet, cells, hidden: {}, hiddenRows: [], hiddenColumns: [] }
  const working = Workbook.log([visible], sheet.name, columns)
  const buyer = Workbook.copy("Buyer.xlsx", [visible], sheet.name, columns)
  const sent = Workbook.copy("Sent.xlsx", [visible], sheet.name, columns)
  for (const book of [working, buyer, sent]) {
    expect(book.all.columns.party).toBe("F")
    expect(WorkbookTools.page(book, "Log.xlsx", 1).rows[0]![7]).toBe("Apollo")
    expect(WorkbookTools.page(book, "Log.xlsx", 2).rows[0]![7]).toBe("KKR")
  }
  const hidden = { ...sheet.hidden, F1: "Investor", F2: "KKR" }
  const copy = Workbook.copy("Buyer.xlsx", [{ ...sheet, hidden }], sheet.name, columns)
  expect(WorkbookTools.page(copy, "Buyer.xlsx", 1).rows[0]![7]).toBe("[hidden column F] KKR")
})
