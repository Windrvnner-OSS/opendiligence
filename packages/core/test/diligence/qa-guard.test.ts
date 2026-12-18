import { expect, test } from "bun:test"
import { Diligence } from "@opencode/core/diligence/scope"

test("only a selected lead gets workbook tools and an unbound source can only be inspected", () => {
  const scope = { projectId: "Example", root: "/Example", revision: "1", files: ["Ledger.xlsx"], folders: [] }
  const bound = { ...scope, qa: { file: "Ledger.xlsx", sheet: "Requests", revision: "2", create: false } }
  expect(Diligence.tools(scope, false, true).has("qa_inspect")).toBe(true)
  expect(Diligence.tools(scope, false, true).has("qa_propose")).toBe(false)
  expect(Diligence.tools(bound, false, true).has("qa_write")).toBe(true)
  expect(Diligence.tools(bound, false, false).has("qa_write")).toBe(false)
  expect(Diligence.tools(bound, true, true).has("qa_write")).toBe(false)
})
