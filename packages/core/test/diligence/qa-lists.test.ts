import { expect, test } from "bun:test"
import { Workbook } from "@opencode/core/diligence/qa/log"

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
test("different question lists must not become one editable log or a single set of replies", () => {
  const book = [sheet(cells)]
  expect(() => Workbook.log(book, "Q&A")).toThrow("unique Q&A sheet")
  for (const chosen of [columns, { ...columns, question: "Question", date: null }]) {
    expect(() => Workbook.checkLog(book, "Q&A", chosen)).toThrow("Rows 4 and 11")
    expect(() => Workbook.copy("Return.xlsx", book, "Q&A", chosen)).toThrow("Return.xlsx: Rows 4 and 11")
  }
  // The lower list may not repeat any chosen names.
  const different = { ...cells, B11: "Response", C11: "Request", D11: "ID" }
  expect(() => Workbook.log([sheet(different)], "Q&A", columns)).toThrow("Rows 4 and 11")
})

test("different sheets can still be chosen for the log and its returned copy", () => {
  const legal = sheet({ A1: "No.", B1: "Question", C1: "Reply", A2: 1, B2: "Provide the lease." })
  const tax = sheet({ A1: "Question", B1: "Reply", A2: "Tax rate?", B2: "20%" }, { name: "Tax" })
  const book = [legal, tax]
  expect(Workbook.log(book, "Q&A").get("question", 2)).toBe("Provide the lease.")
  expect(Workbook.copy("Return.xlsx", book, "Tax").get("answer", 2)).toBe("20%")
})

test("a second list can mix the chosen heading with a known alias", () => {
  const book = [
    sheet({
      A1: "Q #",
      B1: "Points",
      C1: "Seller Feedback",
      D1: "State",
      E1: "VDR ID",
      A2: 1,
      B2: "Why?",
      A4: "Tax",
      B5: "Points",
      C5: "Answer",
      B6: "Tax rate?",
      C6: "20%",
    }),
  ]
  const chosen = {
    ...columns,
    number: "Q #",
    question: "Points",
    answer: "Seller Feedback",
    status: "State",
    reference: "VDR ID",
    date: null,
  }
  expect(() => Workbook.log(book, "Q&A", chosen)).toThrow("Rows 1 and 5 both contain Q&A headings")
})
