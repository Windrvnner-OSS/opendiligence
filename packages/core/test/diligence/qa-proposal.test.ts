import { expect, test } from "bun:test"
import { WorkbookEngine } from "@opencode/core/diligence/qa/engine"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { Template } from "@opencode/core/diligence/qa/template"
import { DateTime } from "effect"

type Prepare = Parameters<typeof Workbook.prepare>
type Sheet = Prepare[0]["working"]["sheet"]
const today = "2026-12-22"
const prepare = (logs: Prepare[0], input: Prepare[1]) => Workbook.prepare(logs, input, today)
const question = "Please provide the audited accounts."
const sheet = {
  name: "Requests",
  visibility: "visible" as const,
  editable: true,
  internal: false,
  lastHidden: 0,
  cells: {
    A1: "Project Alder",
    A2: "Number",
    B2: "Question",
    C2: "Answer",
    D2: "Status",
    E2: "File reference",
    F2: "Response Date",
    A3: 7,
    B3: "Please provide the schedule.",
    D3: "Open",
    E3: "North",
    A4: 2,
    B4: "Please provide the schedule.",
    D4: "Open",
    E4: "South",
    C4: "Already replied",
  },
}

test("append uses the mapped headings under a title, takes the next number and preserves literal text", () => {
  const working = Workbook.log([sheet], sheet.name)
  const batch = prepare({ working }, { append: [{ question: "=New question" }] })
  expect(batch.changes).toMatchObject([
    { cell: "A5", value: 8 },
    { cell: "D5", value: "Open" },
    { cell: "B5", value: "=New question" },
  ])
  expect(() => prepare({ working }, { append: [{ question: "Please provide the schedule." }] })).toThrow()
  expect(() => prepare({ working }, { edits: [{ cell: "C4", value: "Overwrite" }] })).toThrow()
  expect(() => prepare({ working }, { edits: [{ cell: "J4", value: "Other" }] })).toThrow()
  expect(() => Workbook.log([{ ...sheet, cells: { ...sheet.cells, G2: "Response" } }], sheet.name)).toThrow()
})

test("a new log names the project and appends to the template", () => {
  const create = { working: Workbook.blank(), create: true }
  const changes = (date: string) => [
    { cell: "E3", before: "Project []", value: "Project Alder" },
    { cell: "E6", before: "", value: 1 },
    { cell: "I6", before: "", value: "Open" },
    { cell: "K6", before: "", value: question },
    { cell: "F6", before: "", value: { date } },
  ]
  const first = (raised?: string) => prepare(create, { project: "Alder", append: [{ question, raised }] })
  const own = [..."EFGHIJKLMN"].map((col) => col + "5")
  expect(first("2026-12-21")).toMatchObject({ header: 5, append: 1, changes: changes("2026-12-21") })
  expect(first().own.toSorted()).toEqual(own)
  expect(first().changes).toEqual(changes(today))
  const undated = { project: "PROJECT  Alder", undated: true, append: [{ question }] }
  expect(prepare(create, undated).changes).toEqual(changes(today).slice(0, -1))
  for (const project of [undefined, " ", "Project"])
    expect(() => prepare(create, { project, append: [{ question }] })).toThrow("Supply project")
  const other = { working: Workbook.log([sheet]) }
  expect(prepare(other, { append: [{ question }] }).changes.map((change) => change.cell)).toEqual(["A5", "D5", "B5"])
  expect(() => prepare(other, { project: "Alder", append: [{ question }] })).toThrow("Leave out project")
  expect(Template.bytes().toString("latin1", 0, 2)).toBe("PK")
})

const added = (cells: Sheet["cells"], input: Omit<Prepare[1], "append">, lastHidden = 0) =>
  prepare(
    { working: Workbook.log([{ ...sheet, lastHidden, cells: { ...sheet.cells, ...cells } }]) },
    { ...input, append: [{ question }] },
  ).changes.map((change) => [change.cell, change.value])

test("a missing Status heading is added first and used by the same batch", () => {
  const status = { headings: ["status" as const] }
  expect(added({ D2: "" }, status)).toEqual([
    ["G2", "Status"],
    ["A5", 8],
    ["G5", "Open"],
    ["B5", question],
  ])
  // Only new questions are dated.
  expect(added({ D2: "" }, { headings: ["raised", "status"] })).toEqual([
    ["G2", "Date of Question"],
    ["H2", "Status"],
    ["A5", 8],
    ["H5", "Open"],
    ["B5", question],
    ["G5", { date: today }],
  ])
  // The helper reads a merged cell without a value as null.
  for (const [cells, cell] of [
    [{ G2: null }, "H2"],
    [{ Z2: "Notes" }, "AA2"],
    [{ AZ2: "Notes" }, "BA2"],
    // Notes without a heading don't become statuses.
    [{ G4: "Call first" }, "H2"],
    [{ H4: "Call first" }, "G2"],
  ] as const)
    expect(added({ D2: "", ...cells }, status)[0]).toEqual([cell, "Status"])
  expect(() => added({ D2: "", XFD4: "Notes", XFC2: "Notes" }, status)).toThrow("There is no free column to the right.")
  expect(() => added({ D2: "" }, {})).toThrow(
    "Adding questions needs Number and Status columns. If the sheet has them under other names, the banker can choose them in Project Settings. Otherwise propose the missing ones in headings.",
  )
})

test("headings and numbers are refused only beside hidden content the app can't see", () => {
  const status = { headings: ["status" as const] }
  const unhide = "This sheet has hidden rows or columns with content. Unhide them, or clear the filter, in Excel first."
  expect(() => added({ D2: "" }, status, 2)).toThrow(unhide)
  expect(() => added({ A3: "", A4: "" }, {}, 4)).toThrow(unhide)
  // A hidden Number column looks missing.
  expect(() => added({ A2: "" }, {}, 2)).toThrow(unhide)
  expect(added({ D2: "" }, status, 1)[0]).toEqual(["G2", "Status"])
  expect(added({}, {}, 4)[0]).toEqual(["A5", 8])
  // A log without questions has no numbers to fill in.
  const cells = { A2: "Number", B2: "Question", D2: "Status" }
  const working = Workbook.log([{ ...sheet, lastHidden: 2, cells }])
  expect(prepare({ working }, { append: [{ question }] }).changes).toMatchObject([{ cell: "A3", value: 1 }, {}, {}])
})

test("a heading the log already has is refused, even if the banker marked it not in this sheet", () => {
  expect(() => added({}, { headings: ["answer"] })).toThrow("Requests!C2 is already the Answer heading.")
  expect(() => added({ D2: "" }, { headings: ["status", "status"] })).toThrow("Requests!G2 is already the Status")
  expect(() => prepare({ working: Workbook.log([sheet]) }, { append: [{ question, category: "Tax" }] })).toThrow(
    "Append row 5 has no category heading. Propose it in headings if the sheet has none, or omit the optional field.",
  )
  // The number column has no heading, or one merged down from the row above.
  for (const cells of [{ A2: "" }, { A1: "Number", A2: null }, { A2: 2026, A3: "", A4: "101" }] as Sheet["cells"][])
    expect(() => added(cells, { headings: ["number"] })).toThrow(
      "Column A has numbers but no heading in row 2. Give it one in Excel. If these are the question numbers, also choose it in Project Settings.",
    )
  const none = { raised: null, party: null, category: null, status: null, priority: null, reference: null }
  const chosen = { ...none, number: "Number", question: "Question", answer: "Answer", date: null }
  const working = Workbook.log([sheet], sheet.name, chosen)
  expect(() => prepare({ working }, { headings: ["status"] })).toThrow("Requests!D2 is already the Status heading.")
  expect(prepare({ working }, { headings: ["raised"] }).changes).toMatchObject([{ cell: "G2" }])
})

test.each([
  ["blank", {}, {}, "A", []],
  ["missing with its heading", { A2: "" }, { headings: ["number" as const] }, "G", [["G2", "Number"]]],
])("blank numbers are filled in row order and new questions continue (%s)", (_, cells, input, column, headings) => {
  expect(added({ A3: "", A4: "  ", ...cells }, input)).toEqual([
    ...headings,
    [column + 3, 1],
    [column + 4, 2],
    [column + 5, 3],
    ["D5", "Open"],
    ["B5", question],
  ])
})

test.each([
  [{ A4: "" }, "Row 4 isn't numbered."],
  [{ A3: "Q12", A4: 1.01 }, "Rows 3 and 4 aren't numbered."],
  [{ A3: "", B5: "Supply the lease.", A5: 0 }, "Rows 3 and 5 aren't numbered."],
  [{ A3: "", A4: "", B5: "Supply the lease.", A5: "1a" }, "Rows 3, 4 and 5 aren't numbered."],
])("partly numbered logs name the rows to fix (%#)", (cells, rows) => {
  expect(() => added(cells, {})).toThrow("Adding questions needs whole numbers in the Number column. " + rows)
})

const answer = { cell: "C3", value: "Included." }
const dated = (date: string) => ({ cell: "F3", value: { date } })
test.each([
  ["blank", {}, [answer], [answer, dated(today)]],
  ["set after it", {}, [answer, { cell: "F3", value: "2026-12-18" }], [answer, dated("2026-12-18")]],
  ["filled", { F3: "2026-12-18" }, [answer], [answer]],
  ["filled with the date supplied", { F3: "2026-12-18" }, [{ cell: "F3", value: "2026-12-18" }], []],
  ["a formula without a result", { F3: "" }, [answer], [answer]],
  ["only spaces", { F3: "  " }, [answer], [answer, { ...dated(today), before: "  " }]],
  ["not in the log", { F2: "" }, [answer], [answer]],
  ["blank, and the answer is there", { C3: "Included." }, [answer], []],
])("answers from the chat are dated today (Response Date %s)", (_, cells, edits, changes) => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, ...cells } }])
  expect(prepare({ working }, { edits }).changes).toMatchObject(changes)
  const supplied = changes.filter((change) => edits.some((edit) => edit.cell === change.cell))
  expect(prepare({ working }, { edits, undated: true }).changes).toMatchObject(supplied)
})

test("an answer beside a merged Response Date needs the banker to leave the date blank", () => {
  // The helper reads a merged cell without a value as null.
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, F3: null } }])
  expect(() => prepare({ working }, { edits: [answer] })).toThrow("Requests!F3 can't be written. It may be merged")
  expect(prepare({ working }, { edits: [answer], undated: true }).changes).toMatchObject([answer])
})

test.each([
  ["1900-03-01", -25508],
  ["1970-01-01", 0],
  ["2026-12-21", 20808],
  ["9999-12-31", 2932896],
])("the helper gets %s as days and it reads back the same", (date, days) => {
  const change = (value: string | { date: string }) => ({ cell: "F6", before: "", value })
  const batch = { sheet: "Q&A", header: 5, own: [], append: 1, changes: [change({ date }), change(date)] }
  // 21:00 on 21 December in New York.
  const now = DateTime.makeZonedUnsafe("2026-12-22T02:00:00Z", { timeZone: "America/New_York" })
  expect(WorkbookEngine.encode(now)).toBe("null")
  const sent = JSON.parse(WorkbookEngine.encode(now, batch))
  expect(sent).toEqual({ ...batch, now: 20808.875, changes: [{ ...change(date), value: { days } }, change(date)] })
  const [read] = WorkbookEngine.sheets(
    Buffer.from(JSON.stringify([{ ...sheet, cells: { F6: sent.changes[0].value } }])),
  )
  expect(read!.cells.F6).toBe(date)
})

const replies = {
  ...sheet,
  name: "Return",
  cells: {
    A1: "Question",
    B1: "Request ID",
    C1: "File reference",
    D1: "Date replied",
    E1: "Response",
    A2: sheet.cells.B3,
    B2: 2,
    C2: "North",
    D2: "2025-05-30",
    E2: "Copy to follow.",
  },
}
test("confirmed roles produce exact source and destination cells without importing status", () => {
  const working = Workbook.log([sheet], sheet.name)
  const returned = Workbook.log([replies, { ...sheet, name: "Cover", cells: { A1: "Project Alder" } }], replies.name)
  const proposal = prepare({ working, returned }, { transfers: [{ from: 2, to: 3 }] })
  expect(proposal.changes).toMatchObject([
    { cell: "C3", value: "Copy to follow." },
    { cell: "F3", value: { date: "2025-05-30" } },
  ])
  expect(proposal.changes[0].source).toContain("Return!E2")
  const undated = Workbook.log([{ ...sheet, cells: { ...sheet.cells, F2: "" } }])
  expect(() => prepare({ working: undated, returned }, { transfers: [{ from: 2, to: 3 }] })).toThrow(
    "has no Response Date column. Inspect the log without the return, add the heading, save, then compare again.",
  )
  expect(() => prepare({ working, returned }, { transfers: [{ from: 2, to: 4 }] })).toThrow()
  expect(() => prepare({ working, returned }, { edits: [{ cell: "C3", value: "Invented" }] })).toThrow()
})

test("a valid returned reply cannot carry an unrelated edit, append or new-log headers", () => {
  const working = Workbook.log([sheet])
  const returned = Workbook.log([replies, { ...sheet, name: "Cover", cells: { A1: "Project Alder" } }], replies.name)
  const transfers = [{ from: 2, to: 3 }]
  const edits = [{ cell: "D4", value: "Closed" }]
  const append = [{ question: "Supply a different schedule." }]
  expect(prepare({ working }, { edits }).changes).toMatchObject(edits)
  expect(() => prepare({ working, returned }, { transfers, edits })).toThrow("transfers")
  expect(() => prepare({ working, returned }, { transfers, append })).toThrow("transfers")
  expect(() => prepare({ working, returned }, { transfers, headings: ["raised"] })).toThrow("transfers")
  const blank = Workbook.blank()
  const reply = Workbook.log([replies])
  expect(() => prepare({ working: blank, returned: reply, create: true }, { transfers: [] })).toThrow("transfers")
})

test("a return cannot cross deals when the project and target are above the column headings", () => {
  const log = (project: string, target: string, answer = "") =>
    Workbook.log([{ ...sheet, cells: { ...sheet.cells, A1: project, B1: target, C3: answer } }])
  const working = log("Project Alder", "Target: Alder Ltd")
  const propose = (returned: typeof working, sent?: typeof working) =>
    prepare({ working, returned, sent }, { transfers: [{ from: 3, to: 3, ...(sent && { sent: 3 }) }] })
  const good = log(" Project Alder ", "TARGET: Alder Ltd", "Included.")
  expect(propose(good).changes).toMatchObject([{ cell: "C3", value: "Included." }])
  expect(() => propose(log("Project Pine", "Target: Alder Ltd", "Included."))).toThrow("deal")
  expect(() => propose(log("Project Alder", "Target: Pine Ltd", "Included."))).toThrow("deal")
  expect(() => propose(good, log("Project Pine", "Target: Pine Ltd"))).toThrow("deal")
})

test("repeating a project label cannot stand in for the missing target", () => {
  const cover = (target: string) => ({
    ...sheet,
    name: "Cover",
    cells: { A1: "Project Alder", A2: target },
  })
  const working = Workbook.log([cover("Target: Alder Ltd"), sheet])
  const returned = Workbook.log([cover("Project Alder"), replies])
  expect(() => prepare({ working, returned }, { transfers: [{ from: 2, to: 3 }] })).toThrow("deal")
})

test("clarify duplicate wording introduced by a correction or a mixed batch", () => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, B4: "Confirm the date." } }])
  const change = { cell: "B3", value: "Supply the annex." }
  expect(() => prepare({ working }, { edits: [{ cell: "B3", value: " confirm  the DATE. " }] })).toThrow("duplicate")
  expect(() => prepare({ working }, { edits: [change], append: [{ question: "Supply the annex." }] })).toThrow(
    "duplicate",
  )
  expect(() => prepare({ working }, { edits: [change, { cell: "B4", value: "Supply the annex." }] })).toThrow(
    "duplicate",
  )
  expect(prepare({ working }, { edits: [change] }).changes).toHaveLength(1)
  expect(
    prepare({ working: Workbook.log([sheet]) }, { edits: [{ cell: "C3", value: "Done." }] }).changes,
  ).toMatchObject([
    { cell: "C3", value: "Done." },
    { cell: "F3", value: { date: today } },
  ])
})

test("coverless returns require a unique matching question and document reference", () => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, A1: "Enquiries", E3: "Budget.pdf § 2" } }])
  const matching = { ...replies.cells, C2: "Budget.pdf § 2" }
  const propose = (cells: Record<string, string | number>, to = 3) =>
    prepare({ working, returned: Workbook.log([{ ...replies, cells }]) }, { transfers: [{ from: 2, to }] })
  expect(propose(matching).changes.map((change) => change.cell)).toEqual(["C3", "F3"])
  expect(() => propose({ ...matching, C2: "Another.pdf § 2" })).toThrow("unmatched")
  expect(() => propose({ ...matching, A3: matching.A2, C3: matching.C2 })).toThrow("duplicate")

  const withoutReference = Workbook.log([{ ...sheet, cells: { ...sheet.cells, A1: "Enquiries", E3: "" } }])
  const returned = Workbook.log([{ ...replies, cells: { ...matching, C2: "" } }])
  expect(() => prepare({ working: withoutReference, returned }, { transfers: [{ from: 2, to: 3 }] })).toThrow(
    "no cover details or matching document reference",
  )

  const identified = Workbook.log([sheet])
  expect(() => prepare({ working: identified, returned }, { transfers: [{ from: 2, to: 3 }] })).toThrow(
    "deal or target",
  )
})

test("append reports the actual blocking row and supports an explicitly confirmed interior gap", () => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, B3: "", A3: "", D3: "", E3: "" } }])
  expect(() => prepare({ working }, { append: [{ question: "New request." }] })).toThrow("row 3")
  expect(prepare({ working }, { append: [{ question: "New request.", row: 5, number: 3 }] }).changes).toMatchObject([
    { cell: "A5", value: 3 },
    { cell: "D5", value: "Open" },
    { cell: "B5", value: "New request." },
  ])
})

test("equivalent cover labels match, but identical rows alone cannot identify a deal", () => {
  const cover = {
    ...sheet,
    name: "Cover",
    cells: { A1: "Project name", B1: "Alder", A2: "Target company", B2: "Alder Ltd" },
  }
  const rows = { ...sheet, cells: { ...sheet.cells, A1: "Enquiries" } }
  const working = Workbook.log([rows, cover])
  // Only labels in columns A to Y have their value beside them.
  const wide = { ...cover, cells: { ...cover.cells, Z1: "Target", AA1: "Pine Ltd" } }
  expect(Workbook.log([rows, wide]).cover).toEqual(working.cover)
  const returned = Workbook.log([replies, { ...cover, cells: { D3: "Target: ALDER LTD", D4: "Project — Alder" } }])
  const proposed = prepare({ working, returned }, { transfers: [{ from: 2, to: 3 }] })
  expect(proposed.changes.map((change) => change.cell)).toEqual(["C3", "F3"])
  const wrong = Workbook.log([replies, { ...cover, cells: { ...cover.cells, B2: "Alder Holdings Ltd" } }])
  expect(() => prepare({ working, returned: wrong }, { transfers: [{ from: 2, to: 3 }] })).toThrow("deal")
})

test("returns hold duplicate rows and conflicts, and preserve unanswered requests", () => {
  const cover = { ...sheet, name: "Cover", cells: { A1: "Project Alder" } }
  const working = Workbook.log([sheet])
  const transfer = (cells: Record<string, string | number>, to = 3) =>
    prepare({ working, returned: Workbook.log([{ ...replies, cells }, cover]) }, { transfers: [{ from: 2, to }] })
  expect(() => transfer({ ...replies.cells, A3: replies.cells.A2, C3: "North", E3: "Second response" })).toThrow(
    "duplicate",
  )
  expect(() => transfer({ ...replies.cells, C2: "South" }, 4)).toThrow("existing reply")
  expect(transfer({ ...replies.cells, E2: "" }).changes).toEqual([])
  expect(transfer({ ...replies.cells, D2: "" }).changes).toMatchObject([{ cell: "C3", value: "Copy to follow." }])
  for (const date of ["2025-02-30", "0202-12-18"])
    expect(() => transfer({ ...replies.cells, D2: date })).toThrow("row 2")
})

test("a uniquely referenced local edit can be matched through its sent version", () => {
  const cover = { ...sheet, name: "Cover", cells: { A1: "Project Alder" } }
  const sent = Workbook.log([sheet])
  const returned = Workbook.log([replies, cover])
  const transfer = (cells: Record<string, string | number>) =>
    prepare(
      { working: Workbook.log([{ ...sheet, cells }]), returned, sent },
      { transfers: [{ from: 2, to: 3, sent: 3 }] },
    )
  expect(transfer({ ...sheet.cells, B3: "Please supply the expanded schedule." }).changes.map((c) => c.cell)).toEqual([
    "C3",
    "F3",
  ])
  expect(() => transfer({ ...sheet.cells, B3: "Please supply the expanded schedule.", E4: "North" })).toThrow(
    "locally edited",
  )
})

test("appends hold footers, repeated numbers and occupied targets even with an explicit row", () => {
  const prepare = (cells: Record<string, string | number>) =>
    Workbook.prepare(
      { working: Workbook.log([{ ...sheet, cells }]) },
      { append: [{ question: "Follow up", row: 5, number: 8 }] },
      today,
    )
  expect(() => prepare({ ...sheet.cells, A5: "Totals" })).toThrow("row 5")
  expect(() => prepare({ ...sheet.cells, A4: 7 })).toThrow("row 4")
  expect(() => prepare({ ...sheet.cells, A5: "Totals", B6: "Another request" })).toThrow("row 5")
})

test("34 supplied matches stage only replies and dates across reordered, renumbered logs", () => {
  const count = 34
  const requests = Array.from({ length: count }, (_, i) => ({
    question: `Provide attachment ${i + 1}.`,
    reference: `Folder ${i + 1}`,
    answer: `Attachment ${i + 1} is uploaded.`,
  }))
  const book = (returned = false) =>
    Workbook.log([
      {
        ...sheet,
        cells: {
          A1: "Project Alder",
          A2: "Number",
          B2: "Question",
          C2: "Answer",
          D2: "Status",
          E2: "File reference",
          F2: "Response Date",
          ...Object.fromEntries(
            (returned ? requests.toReversed() : requests).flatMap((request, i) => {
              const row = i + 3
              return [
                [`A${row}`, returned ? 100 + i : i + 1],
                [`B${row}`, request.question],
                [`C${row}`, returned ? request.answer : ""],
                [`D${row}`, returned ? "Closed" : "Open"],
                [`E${row}`, request.reference],
                [`F${row}`, returned ? "2025-05-30" : ""],
              ]
            }),
          ),
        },
      },
    ])
  const working = book()
  const returned = book(true)
  const { changes } = prepare(
    { working, returned },
    {
      transfers: requests.map((_, i) => ({ from: count + 2 - i, to: i + 3 })),
    },
  )
  expect(changes.map(({ cell, value }) => [cell, value])).toEqual(
    requests.flatMap((request, i) => [
      [`C${i + 3}`, request.answer],
      [`F${i + 3}`, { date: "2025-05-30" }],
    ]),
  )
})

test("binding without chosen columns needs an editable sheet with one supported Q&A header", () => {
  expect(Workbook.describe(sheet)).toMatchObject({ usable: true, reason: undefined, header: 2 })
  expect(Workbook.describe({ ...sheet, editable: false }).usable).toBe(false)
  expect(() => Workbook.log([{ ...sheet, cells: { A1: "Summary", B2: 550 } }], sheet.name)).toThrow("unique Q&A sheet")
  expect(() => Workbook.log([{ ...sheet, cells: { ...sheet.cells, G2: "Response" } }], sheet.name)).toThrow("duplicate")
})

test.each([
  ["Q&A!L6 is hidden, merged or linked", "Q&A!L6 is hidden, merged or linked"],
  [
    "Q&A!F8 is outside the log's table or filter. Extend it in Excel first",
    "Q&A!F8 is outside the log's table or filter. Extend it in Excel first",
  ],
  [
    "Q&A!F5 is outside the log's table or filter. Add this heading in Excel, inside the table or filter, then check the columns in Project Settings",
    "Q&A!F5 is outside the log's table or filter. Add this heading in Excel, inside the table or filter, then check the columns in Project Settings",
  ],
  ["Q&A!E7 is a formula", "Q&A!E7 is a formula"],
  [
    "Q&A!J3 holds an array formula that this save would change",
    "Q&A!J3 holds an array formula that this save would change",
  ],
  ["Q&A!J3 would become #REF!", "Q&A!J3 would become #REF!"],
  ["Unexpected change in Q&A!B1", "Unexpected change in Q&A!B1"],
  ["Changed target", undefined],
])("passes on why the helper refused (%s)", (error, reason) => {
  expect(WorkbookEngine.reason(`Error: ${error}\n`)).toBe(reason)
})
