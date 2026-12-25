import { expect, test } from "bun:test"
import { Rebuilt } from "@opencode/core/diligence/rebuilt"

// As the Office engine writes them, for .xlsx and for .xls and .xlsb files.
const input = [
  "Assumptions!B1: 0.05 [display: 5%]",
  "Model!A4: Enterprise value",
  "Model!B3: 428.40000000000003 [display: 428.4] [formula =B2*(1-Assumptions!B3); verify result]",
  "Model!B4: 3641.4 [formula =B3*Assumptions!B4; verify result]",
  "Model!B5: [result unresolved] [formula =B4*2; verify result]",
  "[Hidden sheet] [Hidden row] Q1 old's!C2: 10 [approximate formula =C1; verify result]",
  'Model!B6: Pass [formula =IF(B4>0,"Pass","Fail"); verify result]',
  "Model!B7: 7 [formula not readable; verify result]",
  "Model!B9: [value unavailable] [formula =B4*2; verify result]",
  'Model!B8: [empty] [formula =IF(B4<0,B4,""); verify result]',
  // A number format and a text can hold line breaks, and a text can mention a cell.
  "Model!C1: 1234 [display: USD\n1,234] [formula =B3*2; verify result]",
  "Model!C2: See Other!A1: 5\nand more [formula =A1&A2; verify result]",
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
    "'Q1 old''s'!C2": 10,
    "Model!B7": 7,
    "Model!B8": "",
    "Model!C1": 1234,
    "Model!C2": "See Other!A1: 5\nand more",
  }
  expect(Rebuilt.warning(input, { unchanged })).toBeUndefined()
})

test("compares a result whose format has a line break", () => {
  expect(Rebuilt.warning(input, { unchanged: { "Model!C1": 999 } })?.details[0]).toContain(
    "Model!C1 (saved 1234, calculated 999)",
  )
})

test("tells an empty text from a zero", () => {
  const warning = Rebuilt.warning(input, { unchanged: { "Model!B8": 0, "Model!B6": "" } })
  for (const text of ["Model!B8 (saved [empty], calculated 0)", "Model!B6 (saved Pass, calculated [empty])"])
    expect(warning?.details[0]).toContain(text)
})

test("names cells without a saved result apart from those that differ", () => {
  const unchanged = { "Model!B5": 1, "Model!B9": 1, "Model!Z9": 2, "Assumptions!B1": 0.05, "Model!B4": null }
  const warning = Rebuilt.warning(input, { unchanged })
  expect(warning?.summary).toBe("1 result differs from the workbook, 4 results not compared")
  expect(warning?.details[0]).toStartWith("Does not match the workbook: Model!B4 (saved 3641.4, calculated null).")
  expect(warning?.details[1]).toBe(
    "Could not be compared, because the workbook has no formula result there: Model!B5, Model!B9, Model!Z9, Assumptions!B1.",
  )
})

test("does not call the app's own calculation a saved result", () => {
  const differs = Rebuilt.warning(input, { unchanged: { "Model!B4": 3570 } }, true)
  expect(differs?.summary).toBe("1 result differs from the app's own calculation")
  expect(differs?.details).toEqual([
    expect.stringMatching(/^Does not match the app's own calculation: Model!B4 \(app 3641\.4, calculated 3570\)\./),
    expect.stringContaining("not with results saved by Excel"),
  ])
  expect(JSON.stringify(differs)).not.toContain("(saved")
  // A match is no proof against Excel, so it is said, but quietly.
  expect(Rebuilt.warning(input, { unchanged: { "Model!B4": 3641.4 } }, true)).toEqual({
    summary: "Compared with the app's own calculation only",
    details: [expect.stringContaining("not with results saved by Excel")],
    minor: true,
  })
})

test("says that nothing was compared, but only for a workbook with formulas", () => {
  for (const result of [3570, null, { enterpriseValue: 3570 }, { unchanged: {} }, { unchanged: 3570 }])
    expect(Rebuilt.warning(input, result)).toEqual({
      summary: "Not compared with the workbook",
      details: [none],
      minor: true,
    })
  // A result that was meant to be compared is no plain total.
  const unknown = Rebuilt.warning(input, { unchanged: { "Assumptions!B1": 0.05 } })
  expect(unknown?.details).toContain(none)
  expect(unknown).not.toHaveProperty("minor")
  expect(Rebuilt.warning("Data!A1: 5\nData!A2: 6", 11)).toBeUndefined()
})
