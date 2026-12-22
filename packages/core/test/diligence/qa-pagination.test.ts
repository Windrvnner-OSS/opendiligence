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
        totals: [],
        merged: [],
        formulas: [],
        filledDown: [],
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
