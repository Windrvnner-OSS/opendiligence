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
  const w1 = page(working, "working.xlsx", 1)!
  const r1 = page(returned, "returned.xlsx", 1)!
  const s1 = page(sent, "sent.xlsx", 1)!
  expect([w1.next, r1.next]).toEqual([41, 37])
  expect(s1.next).toBeUndefined()
  expect(w1.headings).toEqual({ A: "Question", B: "Answer", D: null })
  const w2 = page(working, "working.xlsx", w1.next)!
  const r2 = page(returned, "returned.xlsx", r1.next)!
  expect(w2.rows.map(([row]) => row)).toEqual(Array.from({ length: 35 }, (_, i) => 41 + i))
  expect(r2.rows.map(([row]) => row)).toEqual([37, 38, 39])
  expect(page(sent, "sent.xlsx", s1.next)).toBeUndefined()
  expect(page(returned, "returned.xlsx", r2.next)).toBeUndefined()
  expect(page(working, "working.xlsx", w2.next)?.rows.map(([row]) => row)).toEqual([76, 77])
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

test("a page of the log leaves out no question, and says which rows are hidden or can't be read", () => {
  const unreadable = "(can't be read)"
  const page = WorkbookTools.page(log(), "Log.xlsx", 1, true)!
  expect(page.rows).toEqual([
    [2, "1", "Provide the schedule.", "", "Uploaded.", "2026-12-04", "Closed"],
    [3, "2", "Any audits?", "", "None.", "2026-12-05", "", "hidden row"],
    [4, "3", "Provide the leases.", "", unreadable, "", "Open"],
    [5, "4", "2025", "", "See VDR 4.", "", "", "the question is only a number or date"],
    [6, "5", "2026-12-01", "", "", "", "", "the question is only a number or date"],
    [7, "6", unreadable, "", "Yes.", "", ""],
    [8, "", "", "", "Also VDR 5.", "", "", "no question in this row"],
    [9, "7", "Provide the permits.", "", "VDR 6", "", ""],
    [10, "", "", "", "VDR 7", "", "", "no question in this row"],
  ])
  expect(JSON.stringify(page)).not.toMatch(/Call first|Internal|Note/)
})

test("a page of a copy names its hidden rows without what they say", () => {
  const page = WorkbookTools.page(log(), "Return.xlsx", 1)!
  expect(page.rows.map(([row]) => row)).toEqual([2, 4, 5, 6, 7, 8, 9, 10])
  expect(page.hidden).toBe("row 3")
  expect(JSON.stringify(page)).not.toContain("audits")
})
