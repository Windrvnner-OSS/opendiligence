import { expect, test } from "bun:test"
import { Rebuilt } from "@opencode/core/diligence/rebuilt"

// As the Office engine writes them, for .xlsx and for .xls and .xlsb files.
const input = [
  "Assumptions!B1: 0.05 [display: 5%]",
  "Model!A4: Enterprise value",
  "Model!B3: 428.40000000000003 [display: 428.4] [formula =B2*(1-Assumptions!B3); verify result]",
  "Model!B4: 3641.4 [formula =B3*Assumptions!B4; verify result]",
  "Model!B5: [result unresolved] [formula =B4*2; verify result]",
  "[Hidden sheet] [Hidden row] Q1: old's!C2: 10 [approximate formula =C1; verify result]",
  'Model!B6: Pass [formula =IF(B4>0,"Pass","Fail"); verify result]',
  "Model!B7: 7 [formula not readable; verify result]",
].join("\n")
const none = "Not compared with the results saved in the workbook."

test("names the results of a rebuilt model that differ from the workbook", () => {
  const warning = Rebuilt.warning(input, { unchanged: { "Model!B4": 3570, "Model!B3": 428.4 }, up: 1 })
  expect(warning).toEqual({
    summary: "1 result differs from the workbook",
    details: [expect.stringMatching(/^Does not match the workbook: Model!B4 \(saved 3641\.4, calculated 3570\)\./)],
  })
})

test("says nothing if the results match", () => {
  const unchanged = {
    "Model!B4": 3641.4000001,
    "'Model'!$B$3": 428.4,
    "model!b6": "Pass",
    "'Q1: old''s'!C2": 10,
    "Model!B7": 7,
  }
  expect(Rebuilt.warning(input, { unchanged })).toBeUndefined()
})

test("names cells without a saved result apart from those that differ", () => {
  const unchanged = { "Model!B5": 1, "Model!Z9": 2, "Assumptions!B1": 0.05, "Model!B4": null }
  const warning = Rebuilt.warning(input, { unchanged })
  expect(warning?.summary).toBe("1 result differs from the workbook, 3 results not compared")
  expect(warning?.details[0]).toStartWith("Does not match the workbook: Model!B4 (saved 3641.4, calculated null).")
  expect(warning?.details[1]).toBe(
    "Could not be compared, because the workbook has no saved formula result there: Model!B5, Model!Z9, Assumptions!B1.",
  )
})

test("says that nothing was compared, but only for a workbook with formulas", () => {
  for (const result of [3570, null, { enterpriseValue: 3570 }, { unchanged: {} }, { unchanged: 3570 }])
    expect(Rebuilt.warning(input, result)).toEqual({ summary: "Not compared with the workbook", details: [none] })
  expect(Rebuilt.warning(input, { unchanged: { "Assumptions!B1": 0.05 } })?.details).toContain(none)
  expect(Rebuilt.warning("Data!A1: 5\nData!A2: 6", 11)).toBeUndefined()
})
