export * as Rebuilt from "./rebuilt.js"

import { isRecord } from "@opencode/util/record"
import type { DealSearch } from "./search.js"

const formula = / \[(?:approximate )?formula (?:=|not readable;)/
// `[Hidden sheet] Model!B4: 3641.4 [display: 3,641] [formula =B3*2; verify result]`, as the Office engine writes a cell.
// Excel allows none of the excluded characters in a sheet's name.
const line = /^(?:\[[^\]]*\] )*([^[\]:\\/?*\n]+![A-Z]+\d+): (.*)$/s
// A cell can hold line breaks itself.
const next = /\n(?=(?:\[[^\]]*\] )*[^[\]:\\/?*\n]+![A-Z]+\d+: )/

// A script can write a cell as 'My Sheet'!$B$4.
const address = (cell: string) => {
  const at = cell.lastIndexOf("!")
  const sheet = cell.slice(0, at).replace(/^'(.*)'$/s, "$1")
  return `${sheet.replaceAll("''", "'")}!${cell.slice(at + 1).replaceAll("$", "")}`.toLowerCase()
}

/**
 * What to say about a calculation on a workbook's text. A script that rebuilds formulas returns its results for the
 * unchanged inputs as `unchanged`, by cell. They must be the ones that the workbook holds. The chat shows `summary` on
 * the calculation's row, and `details` when it is opened. `own` is for a file whose figures the app calculated, because
 * Excel saved none or asks for it.
 */
export function warning(input: string, result: unknown, own = false): DealSearch.Warning | undefined {
  if (!formula.test(input)) return
  const unchanged = isRecord(result) && isRecord(result.unchanged) ? Object.entries(result.unchanged) : []
  const wanted = new Set(unchanged.map(([cell]) => address(cell)))
  const saved = new Map(
    (wanted.size ? input.split(next) : []).flatMap((row) => {
      const [, cell, text] = line.exec(row) ?? []
      const end = text?.search(/ \[(?:display: |(?:approximate )?formula )/) ?? -1
      if (!cell || !text || !wanted.has(address(cell)) || !formula.test(text)) return []
      const value = text.slice(0, end)
      return ["[result unresolved]", "[value unavailable]"].includes(value) ? [] : [[address(cell), value] as const]
    }),
  )
  const compared = unchanged.flatMap(([cell, calculated]) => {
    const value = saved.get(address(cell))
    return value === undefined ? [] : [{ cell, saved: value, calculated }]
  })
  const different = compared.filter((item) => !matches(item.saved, item.calculated))
  const missing = unchanged.flatMap(([cell]) => (saved.has(address(cell)) ? [] : [cell]))
  const reference = own ? "the app's own calculation" : "the workbook"
  const list = different.map(
    (item) => `${item.cell} (${own ? "app" : "saved"} ${item.saved}, calculated ${shown(item.calculated)})`,
  )
  const details = [
    ...(list.length
      ? [
          `Does not match ${reference}: ${list.join(", ")}. The calculation can have left something out, or ${own ? "the app calculates a formula differently" : "the saved values are out of date"}.`,
        ]
      : []),
    ...(missing.length
      ? [`Could not be compared, because the workbook has no formula result there: ${missing.join(", ")}.`]
      : []),
    ...(compared.length ? [] : ["Not compared with the results saved in the workbook."]),
    ...(own && compared.length
      ? [
          "Compared with the app's own calculation, not with results saved by Excel: the file has none for some formulas, or asks to be calculated when it opens.",
        ]
      : []),
  ]
  if (!details.length) return
  // Plain totals get this too. As a minor note, it doesn't take attention from real differences.
  if (!compared.length)
    return { summary: "Not compared with the workbook", details, ...(!unchanged.length && { minor: true }) }
  const summary = [
    ...(list.length
      ? [`${list.length} ${list.length === 1 ? "result differs" : "results differ"} from ${reference}`]
      : []),
    ...(missing.length ? [`${missing.length} ${missing.length === 1 ? "result" : "results"} not compared`] : []),
  ]
  if (!summary.length) return { summary: "Compared with the app's own calculation only", details, minor: true }
  return { summary: summary.join(", "), details }
}

// An empty text, as the Office engine writes it.
const shown = (value: unknown) => String(value) || "[empty]"

// The same tolerance as the recalculation in the Office engine.
function matches(saved: string, calculated: unknown) {
  if (typeof calculated !== "number") return saved.toLowerCase() === shown(calculated).toLowerCase()
  const difference = Math.abs(Number(saved) - calculated)
  return difference <= 1e-6 * Math.max(Math.abs(Number(saved)), Math.abs(calculated)) || difference <= 1e-9
}
