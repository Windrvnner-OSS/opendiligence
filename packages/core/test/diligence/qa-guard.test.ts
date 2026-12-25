import { expect, test } from "bun:test"
import { Diligence } from "@opencode/core/diligence/scope"

test("only a selected lead gets workbook tools and qa_select is offered only without a log", () => {
  const scope = { projectId: "Example", root: "/Example", revision: "1", files: ["Ledger.xlsx"], folders: [] }
  const bound = { ...scope, qa: { file: "Ledger.xlsx", sheet: "Requests", revision: "2", create: false } }
  const tools = (...input: Parameters<typeof Diligence.tools>) =>
    [...Diligence.tools(...input)].filter((name) => name.startsWith("qa_"))
  expect(tools(scope, false, true)).toEqual(["qa_inspect", "qa_select", "qa_propose", "qa_write"])
  expect(tools(bound, false, true)).toEqual(["qa_inspect", "qa_propose", "qa_write"])
  for (const log of [scope, bound])
    for (const [reviewer, workbook] of [
      [true, true],
      [false, false],
    ] as const)
      expect(tools(log, reviewer, workbook)).toEqual([])
})
