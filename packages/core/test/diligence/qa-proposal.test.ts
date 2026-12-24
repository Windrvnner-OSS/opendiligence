import { expect, test } from "bun:test"
import { WorkbookEngine } from "@opencode/core/diligence/qa/engine"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { Template } from "@opencode/core/diligence/qa/template"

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
  hidden: {},
  hiddenRows: [],
  hiddenColumns: [],
  tables: [],
  merged: [],
  totals: [],
  formulas: [],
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
  expect(first().notes).toEqual(["Left blank in new questions: Asking Party / Firm, Category, Priority"])
  const known = { question, party: "Tax adviser", category: "Tax", priority: "High" }
  expect(prepare(create, { project: "Alder", append: [known] }).notes).toEqual([])
  expect(prepare(create, { project: "Alder", append: [known, { ...known, party: undefined }] }).notes).toEqual([
    "Left blank in new questions: Asking Party / Firm",
  ])
  const filled = Workbook.log([
    { ...sheet, cells: { ...sheet.cells, G2: "Category", G4: "Tax", G5: "" }, formulas: [["G4", "G5"]] },
  ])
  expect(prepare({ working: filled }, { append: [{ question }] }).notes).toEqual([])
  const undated = { project: "PROJECT  Alder", undated: true, append: [{ question }] }
  expect(prepare(create, undated).changes).toEqual(changes(today).slice(0, -1))
  for (const project of [undefined, " ", "Project"])
    expect(() => prepare(create, { project, append: [{ question }] })).toThrow("Supply project")
  const other = { working: Workbook.log([sheet]) }
  expect(prepare(other, { append: [{ question }] }).changes.map((change) => change.cell)).toEqual(["A5", "D5", "B5"])
  expect(() => prepare(other, { project: "Alder", append: [{ question }] })).toThrow("Leave out project")
  expect(Template.bytes().toString("latin1", 0, 2)).toBe("PK")
})

test("a formula fills in the number and status of new questions, and a filled-down one also the date", () => {
  // Only the first new row has them.
  const cells = { ...sheet.cells, A5: 3, D5: null, G2: "Date of Question", G4: "2026-12-18", G5: "" }
  const formulas = ["A", "D", "G"].map((col) => [col + 4, col + 5])
  const working = Workbook.log([{ ...sheet, formulas, cells }])
  const add = (raised?: string) => prepare({ working }, { append: [{ question, raised }, { question: "Other" }] })
  const copied = { formulaRow: 4 }
  const second = { A6: copied, D6: copied, B6: "Other", G6: { date: today } }
  const written = (batch: ReturnType<typeof add>) => Object.fromEntries(batch.changes.map((c) => [c.cell, c.value]))
  expect(written(add())).toEqual({ B5: question, ...second })
  expect(add().notes).toEqual([])
  expect(written(add("2026-12-21"))).toEqual({ B5: question, ...second })
  expect(add("2026-12-21").notes).toEqual(["Requests!G5 keeps its formula instead of 2026-12-21"])
  // Only a status is continued past a value that was typed over it.
  const typed = Workbook.log([{ ...sheet, formulas: [["A3"], ["D3"]] }])
  const { changes } = prepare({ working: typed }, { append: [{ question }] })
  expect(changes.map(({ cell, value }) => [cell, value])).toEqual([
    ["A5", 8],
    ["D5", { formulaRow: 3 }],
    ["B5", question],
  ])
})

const add = (cells: Sheet["cells"], input: Omit<Prepare[1], "append"> = {}, change: Partial<Sheet> = {}) =>
  prepare(
    { working: Workbook.log([{ ...sheet, ...change, cells: { ...sheet.cells, ...cells } }]) },
    { ...input, append: [{ question }] },
  )
const added = (...input: Parameters<typeof add>) => add(...input).changes.map((change) => [change.cell, change.value])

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
  // A hidden column is passed over.
  const columns = (...hiddenColumns: Sheet["hiddenColumns"]) => added({ D2: "" }, status, { hiddenColumns })
  expect(columns(["G", "H"], ["K", "XFD"])[0]).toEqual(["I2", "Status"])
  const none = "There is no visible free column to the right of the log. Unhide one in Excel to add a heading."
  expect(() => columns(["G", "XFD"])).toThrow(none)
  expect(() => added({ D2: "", XFD4: "Notes", XFC2: "Notes" }, status)).toThrow(none)
  // The log doesn't need either column.
  expect(added({ A2: "", D2: "" })).toEqual([["B5", question]])
})

test("new rows, headings and numbers go around hidden content, and the banker is told where it is", () => {
  const status = { headings: ["status" as const] }
  // Nothing else is in column H, and rows 100 and below are blank.
  const hidden = { H2: "Internal", H4: "Call first", A5: 9, B5: "Hidden question.", J7: "Note" }
  const areas = {
    hiddenRows: [
      [5, 5],
      [7, 7],
      [100, 1048576],
    ],
    hiddenColumns: [
      ["H", "I"],
      ["Z", "XFD"],
    ],
  } as const
  const batch = add({ D2: "" }, status, { hidden, ...areas })
  expect(batch.changes.map((change) => [change.cell, change.value])).toEqual([
    ["K2", "Status"],
    ["A6", 10],
    ["K6", "Open"],
    ["B6", question],
  ])
  expect(batch.notes).toEqual(["Hidden in this sheet: rows 5 and 7, columns H–I"])
  // Row 5 is hidden and free.
  expect(add({}, {}, { hiddenRows: [[5, 6]] }).notes).toEqual(["New question in hidden row 5"])
  expect(() => add({ D2: "" }, status, { hidden: { H2: "status" } })).toThrow(
    "Requests!H2 is already the Status heading. Unhide its column in Excel.",
  )
  // Without any numbers, hidden questions get one too.
  expect(added({ A3: "", A4: "" }, {}, { hidden: { ...hidden, A5: "" } }).slice(0, 4)).toEqual([
    ["A3", 1],
    ["A4", 2],
    ["A5", 3],
    ["A6", 4],
  ])
  const many = Array.from({ length: 20 }, (_, i) => i * 2 + 5)
  const rows = {
    hidden: Object.fromEntries(many.map((n) => [`B${n}`, "Hidden."])),
    hiddenRows: many.map((n) => [n, n] as const),
  }
  expect(add({}, {}, rows).notes).toEqual(["Hidden in this sheet: rows 5, 7, 9, 11, 13, 15, 17, 19 and 12 more"])
  const edits = [{ cell: "D3", value: "Closed" }]
  expect(prepare({ working: Workbook.log([{ ...sheet, hidden }]) }, { edits }).notes).toEqual([])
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
  ["the largest whole number, past a repeat and a question without one", { A4: 7, A5: "", B5: "Supply it." }, 8],
  ["digits after text", { A3: "Q08", A4: "Q09" }, "Q10"],
  ["more digits", { A4: "Q99" }, "Q100"],
  ["a section and a number", { A3: "1.09", A4: "2.09" }, "2.10"],
  ["digits typed as text", { A3: 3, A4: "002", A5: "004 ", B5: "Supply it." }, "005"],
  ["past the numbers in use", { A3: "q3", A4: "Q2" }, "Q4"],
])("a new question continues %s", (_, cells, number) => {
  const column = added(cells).filter(([cell]) => String(cell).startsWith("A"))
  expect(column.map(([, value]) => value)).toEqual([number])
})

test("only the banker knows what follows other numbers", () => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, A4: 1.1 } }])
  const propose = (number?: string | number) =>
    prepare({ working }, { append: [{ question, number }, { question: "Other" }] }).changes
  expect(() => propose()).toThrow(
    "The last question number is 1.1, so the app can't tell the next one. If row 4 isn't a question, supply notesRow. If it is, ask the banker, then supply number.",
  )
  // The model never sees a hidden number.
  const row = { hidden: { A6: 1.7, B6: "Hidden question." }, hiddenRows: [[6, 6]] as const }
  expect(() => add({}, {}, row)).toThrow(
    "The last question number is in hidden row 6, so the app can't tell the next one. If row 6 isn't a question, supply notesRow. If it is, ask the banker, then supply number.",
  )
  expect(propose("1.2")).toMatchObject([{ cell: "A5", value: "1.2" }, {}, {}, { cell: "A6", value: "1.3" }, {}, {}])
  expect(() => propose(7)).toThrow("Question number 7 is already in use.")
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
])("answers from the chat are dated today (Response Date %s)", (name, cells, edits, changes) => {
  const formulas = name.includes("formula") ? [["F3"]] : []
  const working = Workbook.log([{ ...sheet, formulas, cells: { ...sheet.cells, ...cells } }])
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
  expect(WorkbookEngine.encode()).toBe("null")
  const sent = JSON.parse(WorkbookEngine.encode({ ...batch, notes: ["For the banker"] }))
  expect(sent).toEqual({ ...batch, changes: [{ ...change(date), value: { days } }, change(date)] })
  const [read] = WorkbookEngine.sheets(
    Buffer.from(JSON.stringify([{ ...sheet, cells: { F6: sent.changes[0].value } }])),
  )
  expect(read!.cells.F6).toBe(date)
})

test("a question that is asked twice is added or corrected, and its line says so", () => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, B4: "Confirm the date." } }])
  const change = { cell: "B3", value: "Supply the annex." }
  const sources = (input: Prepare[1]) =>
    prepare({ working }, input).changes.flatMap(({ cell, source }) => (cell.startsWith("B") ? [[cell, source]] : []))
  expect(sources({ edits: [{ cell: "B3", value: " confirm  the DATE. " }] })).toEqual([
    ["B3", "Same question as row 4"],
  ])
  expect(sources({ edits: [change], append: [{ question: "Supply the annex." }, { question }] })).toEqual([
    ["B3", "Same question as row 5"],
    ["B5", "Same question as row 3"],
    ["B6", undefined],
  ])
  // The wording it had before the correction doesn't count.
  const old = { question: "Please provide the schedule." }
  expect(sources({ edits: [change], append: [old] }).at(-1)).toEqual(["B5", undefined])
  expect(sources({ append: [old] })).toEqual([["B5", "Same question as row 3"]])
  // Another firm's question needs its own answer, so its firm is beside its row.
  const firms = { ...sheet.cells, G2: "Asking Party", B3: question, G3: "Apollo", B4: question, G4: "Stone Peak" }
  const asked = Workbook.log([{ ...sheet, cells: firms }])
  const added = prepare({ working: asked }, { append: [{ question, party: "Brookfield" }] })
  expect(added.changes.find(({ cell }) => cell === "B5")!.source).toBe(
    "Same question as row 3 (Apollo), row 4 (Stone Peak)",
  )
  const hidden = { hidden: { B5: question }, hiddenRows: [[5, 5]] as const }
  expect(add({}, {}, hidden).changes.at(-1)).toMatchObject({ cell: "B6", source: "Same question as hidden row 5" })
})

test("new questions follow the last one, whatever is between the others, and content below moves down", () => {
  // Row 3 is a section, and rows 4 to 6 are empty.
  const { A4, B4, C4, D4, E4, ...first } = sheet.cells
  const cells = { ...first, A3: "Tax", B3: "", D3: "", E3: "", A7: A4, B7: B4 }
  const row = (
    change: { totals?: readonly (readonly unknown[])[]; [key: string]: unknown },
    more: Sheet["cells"] = {},
    append: Prepare[1]["append"] = [{ question }],
    notesRow?: number,
  ) => {
    // The ranges are over the questions, unless the test names others.
    const totals = (change.totals ?? []).map(
      ([cell, end, columns = ["B", "B"]]) => [cell, end, columns] as Sheet["totals"][number],
    )
    const working = Workbook.log([{ ...sheet, cells: { ...cells, ...more }, ...change, totals }])
    return prepare({ working }, { append, notesRow })
  }
  expect(row({}).changes[0]).toMatchObject({ cell: "A8", value: 3 })
  // A formula below is part of the list if any question has the same one. The others can be edited or typed over.
  const days = { G2: "Days", B4: "Supply it.", G4: 6, G7: 5, G8: 0, G9: null }
  for (const formulas of [[["G4", "G8", "G9"]], [["G7", "G8", "G9"]], [["G4", "G8", "G9"], ["G7"]]])
    expect(row({ formulas }, days).changes[0]).toMatchObject({ cell: "A8" })
  const two = [{ question }, { question: "Other" }]
  const counts = "The range in G10 will also include all new questions"
  const sum = { formulas: [["G9"]], totals: [["G9", 7]] }
  for (const [change, more, ...notes] of [
    [{}, { A9: "Total" }, 'Row 9 moves down to row 10: "Total"'],
    [sum, { F9: "Total", G9: 5 }, 'Row 9 moves down to row 10: "Total"', counts],
    // It is a total even if a cell without a question has the same formula.
    [
      { ...sum, formulas: [["G1", "G9"]] },
      { G1: 5, F9: "Total", G9: 5 },
      'Row 9 moves down to row 10: "Total"',
      counts,
    ],
    [
      { ...sum, formulas: [["G3", "G9"]] },
      { G3: 5, F9: "Total", G9: 5 },
      'Row 9 moves down to row 10: "Total"',
      counts,
    ],
    // A count or a total can be below a column of formulas.
    [
      { formulas: [["A4", "A7"], ["A8"]], totals: [["A8", 7]] },
      { B4: "Supply it.", A8: 2, C8: "Total" },
      'Row 8 moves down to row 9: "Total"',
      counts.replace("G10", "A9"),
    ],
    [{}, { C8: null }, "Row 8 moves down to row 9"],
    // A count or a date in the Question column isn't a question.
    [
      { formulas: [["B9"]], totals: [["B9", 7]] },
      { B9: 2 },
      "Row 9 moves down to row 10",
      counts.replace("G10", "B10"),
    ],
    // A name or a cell in another sheet stays where it is.
    [
      {
        totals: [
          ["Summary!B2", 7],
          ["Statuses", 7],
          ["Print_Area", 9],
        ],
      },
      { A9: "Note" },
      'Row 9 moves down to row 10: "Note"',
      "The ranges in Summary!B2 and Statuses will also include all new questions",
    ],
    // Another table can have numbers of its own.
    [
      { tables: [{ columns: ["A", "C"], rows: [9, 12], totals: false }] },
      { A9: "No.", B9: "Document", A10: 1, B10: "X", A11: 2, B11: "Y", A12: 3, B12: "Z" },
      'Rows 9–12 move down to rows 10–13: "No.", "Document", "X", …',
    ],
    // A number that follows no other, with its label in a column of the log or far below, is a total.
    [{}, { A9: 12, E9: "Open items" }, 'Row 9 moves down to row 10: "Open items"'],
    [{}, { A9: "Notes", A12: 12, H12: "Open items" }, 'Rows 9–12 move down to rows 10–13: "Notes", "Open items"'],
    // So are two counts beside their status.
    [
      {
        formulas: [["A9", "A10"]],
        totals: [
          ["A9", 7],
          ["A10", 7],
        ],
      },
      { A9: 1, D9: "Open", A10: 0, D10: "Closed" },
      'Rows 9–10 move down to rows 10–11: "Open", "Closed"',
      "The ranges in A10 and A11 will also include all new questions",
    ],
    [{}, { B9: "2026-12-18" }, 'Row 9 moves down to row 10: "2026-12-18"'],
    // The text in another table isn't a question.
    [
      { tables: [{ columns: ["A", "C"], rows: [9, 11], totals: true }] },
      { A9: "Firm", B9: "Contact", B10: "X", C10: "Y" },
      'Rows 9–11 move down to rows 10–12: "Firm", "Contact", "X", …',
    ],
    // Hidden rows move too. The model never sees what they hold.
    [
      {
        hidden: { A8: "Draft", A12: "Internal" },
        hiddenRows: [
          [8, 8],
          [12, 12],
        ],
      },
      { A10: "Agreed. ".repeat(9) },
      `Rows 8–12 move down to rows 9–13: "${"Agreed. ".repeat(8).slice(0, 60)}…"`,
      "Hidden in this sheet: rows 9 and 13",
    ],
  ] as const) {
    const batch = row(change, more)
    expect(batch.notes).toEqual([...notes])
    expect(batch.insert).toMatchObject({ row: 8, count: 1 })
    expect<unknown[]>([3, { formulaRow: 7 }]).toContainEqual(batch.changes[0]!.value)
    expect(batch.changes.map(({ cell, before }) => [cell, before])).toEqual([
      ["A8", ""],
      ["D8", ""],
      ["B8", ""],
    ])
  }
  // The number of such a total or a note isn't in use, but the banker sees that it is there.
  const items = { A9: "Notes", A12: 12, H12: "Open items", A13: 3, E13: "Firms" }
  expect(row({}, items, two).changes).toMatchObject([
    { value: 3 },
    {},
    { source: "No. 3 is also in row 15" },
    { cell: "A9", value: 4 },
    {},
    { source: undefined },
  ])
  // The model never sees a hidden one, so the app goes past it.
  const unseen = { hidden: { A10: 3, E10: "Draft" }, hiddenRows: [[10, 10]] }
  expect(row(unseen, { A9: "Notes" }).changes).toMatchObject([{ value: 4 }, {}, { source: undefined }])
  expect(row(unseen, { A9: "Notes" }, undefined, 9).changes).toMatchObject([{ value: 3 }, {}, { source: undefined }])
  // Each running number has rows of its own, also below typed ones.
  const running = { formulas: [["A8", "A9"]], totals: [["A8", 7] as const, ["A9", 8] as const] }
  expect(row(running, { A8: 3, A9: 4 })).toMatchObject({ insert: undefined, changes: [{ cell: "D8" }, { cell: "B8" }] })
  // Only the model can tell that text in the Question column is a note, a total or another list.
  for (const [notesRow, change, more, ...notes] of [
    [9, {}, { B9: "See the data room." }, 'Row 9 moves down to row 10: "See the data room."'],
    [
      8,
      { formulas: [["D8"]], totals: [["D8", 7]] },
      { B8: "Total", D8: 1 },
      'Row 8 moves down to row 9: "Total"',
      counts.replace("G10", "D9"),
    ],
    [9, {}, { A9: 12 }, "Row 9 moves down to row 10"],
    [8, { formulas: [["G4", "G7", "G8"]] }, days, "Rows 8–9 move down to rows 9–10"],
    [10, {}, { A9: "Notes", A10: 1, B10: "Final." }, 'Rows 9–10 move down to rows 10–11: "Notes", "Final."'],
    [
      9,
      { formulas: [["A9", "A10"]] },
      { A9: 1, B9: "Open", A10: 0, B10: "Closed" },
      'Rows 9–10 move down to rows 10–11: "Open", "Closed"',
    ],
  ] as const) {
    const batch = row(change, more, undefined, notesRow)
    expect(batch).toMatchObject({ insert: { row: 8, count: 1 }, notes: [...notes] })
    expect(batch.changes[0]).toMatchObject({ cell: "A8", value: 3 })
  }
  for (const [notesRow, more, refusal] of [
    [2, {}, "The headings are in row 2, and notesRow is below the last question."],
    [
      3,
      { A3: 1, B3: "Supply it." },
      "Row 3 goes on with the question numbers, so row 3 isn't below the last question.",
    ],
    [
      4,
      { A3: 1, B3: "Supply it." },
      "Row 7 goes on with the question numbers, so row 4 isn't below the last question.",
    ],
    [8, { B8: "Note", A9: 3 }, "Row 9 goes on with the question numbers, so row 8 isn't below the last question."],
  ] as const)
    expect(() => row({}, more, undefined, notesRow)).toThrow(refusal)
  // Without the model's word it is a question, and the banker sees if it has no number.
  const unnumbered = row({}, { B8: "Supply it." })
  expect(unnumbered.changes[0]).toMatchObject({ cell: "A9", value: 3 })
  expect(unnumbered).toMatchObject({
    insert: undefined,
    notes: ['New questions go below row 8, which has no number: "Supply it."'],
  })
  for (const number of ["2a", "TBC"])
    expect(() => row({}, { A8: number, B8: "Supply it." })).toThrow(
      `The last question number is ${number}, so the app can't tell the next one. If row 8 isn't a question, supply notesRow. If it is, ask the banker, then supply number.`,
    )
  expect(row({}, { A8: "J. Smith", B8: "Firm A" }, [{ question, number: 3 }]).notes).toEqual([
    'New questions go below row 8, which has no number: "Firm A"',
  ])
  // A number can be a formula that no other question has, and that Excel hasn't calculated yet.
  for (const A8 of [3, null]) {
    const batch = row({ formulas: [["A8"]] }, { A8, B8: "Supply it." })
    expect(batch).toMatchObject({ changes: { 0: { cell: "A9", value: { formulaRow: 8 } } }, notes: [] })
  }
  // Questions without a number can have their status or date only once they are answered.
  const plain = {
    A2: "Question",
    B2: "Answer",
    C2: "Status",
    A3: "One",
    B3: "Yes",
    C3: "Closed",
    A4: "Two",
    A5: "Three",
  }
  const open = prepare({ working: Workbook.log([{ ...sheet, cells: plain }]) }, { append: [{ question }] })
  expect(open).toMatchObject({ insert: undefined, changes: [{ cell: "C6" }, { cell: "A6" }] })
  // It can still be a question that gets an answer in the same batch.
  const working = Workbook.log([{ ...sheet, cells: { ...cells, A9: "Contacts", B10: "J. Smith", B12: "K. Smith" } }])
  const edits = [
    { cell: "C7", value: "See VDR 1.3." },
    { cell: "C10", value: "See VDR 1.4." },
  ]
  const both = prepare({ working }, { edits, append: [{ question }], notesRow: 10 })
  expect(both.changes.map(({ cell }) => cell)).toEqual(["C7", "F7", "C11", "F11", "A8", "D8", "B8"])
  // Rows with formulas and empty ones are used first. An empty one stays above the note.
  const filled = { formulas: [["G4", "G7", "G8"], ["G9"]], totals: [["G9", 7]] }
  const total = { ...days, F9: "Total", G9: 11 }
  const missed = "The range in G9 won't include all new questions"
  expect(row(filled, total)).toMatchObject({ insert: undefined, notes: [missed] })
  expect(row(filled, total, two)).toMatchObject({
    insert: { row: 9, count: 1 },
    notes: ['Row 9 moves down to row 10: "Total"', missed.replace("G9", "G10")],
  })
  expect(row({ ...filled, totals: [["G9", 8]] }, total, two)).toMatchObject({
    insert: { row: 9, count: 1 },
    notes: ['Row 9 moves down to row 10: "Total"', counts],
  })
  // A total can be above the headings or beside the questions, or a formula of each question.
  const above = {
    formulas: [["G1"], ["H4", "H7", "H9"], ["F4", "F7", "F8"]],
    totals: ["G1", "H4", "H7", "H9", "F4", "F7", "F8"].map((cell) => [cell, 7] as const),
  }
  const ranks = { B4: "Supply it.", G1: 2, H4: 1, H7: 1, F4: 1, F7: 1 }
  expect(row(above, ranks).notes).toEqual(["The ranges in G1, H4, H7 and 3 others won't include all new questions"])
  const moved = row(above, { ...ranks, F8: 1, C9: "Rank", H9: 1 }, two)
  expect(
    row(
      {
        formulas: [["F4", "F7", "F8"]],
        totals: [
          ["F7", 6],
          ["F8", 7],
        ],
      },
      { ...ranks, F8: 1 },
    ).notes,
  ).toEqual([])
  expect(moved).toMatchObject({
    insert: { row: 9, count: 1 },
    notes: [
      'Row 9 moves down to row 10: "Rank"',
      "The ranges in G1, H4, H7 and 3 others won't include all new questions",
    ],
  })
  const many = Array.from({ length: 6 }, (_, i) => [`I${i + 3}`, 7] as const)
  expect(row({ totals: many }).notes).toEqual(["The ranges in I3, I4, I5 and 3 others won't include all new questions"])
  // Two totals can end at different rows.
  const totalsOf = (...totals: [string, number][]) =>
    row({ formulas: [["G11"], ["H11"]], totals }, { F11: "Total", G11: 1, H11: 1 }, two).notes.slice(1)
  expect(totalsOf(["G11", 7], ["H11", 7])).toEqual(["The ranges in G13 and H13 will also include all new questions"])
  expect(totalsOf(["G11", 7], ["H11", 8])).toEqual([counts.replace("G10", "G13")])
  expect(row({ formulas: [["G11"]], totals: [["G11", 10]] }, { F11: "Total", G11: 1 }, two)).toMatchObject({
    insert: undefined,
    notes: [],
  })
  const summary = ["I4", "I7", "I8", "I9"]
  const counted = { formulas: [summary], totals: summary.map((cell) => [cell, 7] as const) }
  const aside = row(counted, { B4: "Supply it.", I2: "Count", I4: 1, I7: 1, I8: 1, I9: 1 })
  const left = "The ranges in I4, I7, I8 and I9 won't include all new questions"
  expect(aside).toMatchObject({ insert: undefined, notes: [left] })
  expect(aside.changes.map(({ cell }) => cell)).toEqual(["A8", "D8", "B8"])
  expect(row({}, { A10: "Note" }).insert).toBeUndefined()
  expect(row({}, { A10: "Note" }, two)).toMatchObject({ insert: { row: 8, count: 2 } })
  // So does a summary, whose ranges the approval names.
  const summed = { formulas: [["I8"], ["I9"]], totals: [["I8", 7] as const, ["I9", 200] as const] }
  expect(row(summed, { H8: "Open", I8: 2, H9: "All", I9: 2 })).toMatchObject({
    insert: undefined,
    notes: ["The range in I8 won't include all new questions"],
  })
  // Text in the margin belongs to its row.
  const inner = { B2: "Question", C2: "Answer", D2: "Status", B3: "One", D3: "Open", A4: "All answers are final." }
  const rowsOf = [["Summary!A1", 3, ["A", "XFD"]]] as const
  const margin = Workbook.log([{ ...sheet, cells: inner, totals: rowsOf }])
  expect(prepare({ working: margin }, { append: two })).toMatchObject({
    insert: { row: 4, count: 2 },
    notes: ['Row 4 moves down to row 6: "All answers are final."', counts.replace("G10", "Summary!A1")],
  })
  // The text below the totals row of the log's table isn't a question, unless the numbers go on there.
  const closed = { tables: [{ columns: ["A", "G"], rows: [3, 8], totals: true }] }
  const under = { A8: "Total", B9: "Open questions", D9: 2, B11: "Contact: Alex Example" }
  expect(row(closed, under)).toMatchObject({
    insert: { row: 8, count: 1 },
    changes: { 0: { cell: "A8", value: 3 } },
    notes: ['Rows 8–11 move down to rows 9–12: "Total", "Open questions", "Contact: Alex Example"'],
  })
  expect(row(closed, { ...under, A11: 3 }).changes[0]).toMatchObject({ cell: "A12", value: 4 })
  // Another table can be above a log without numbers.
  const team = { tables: [{ columns: ["A", "C"], rows: [1, 3], totals: true }] as const }
  const lower = { A1: "Firm", B1: "Contact", B2: "Alex", B5: "Question", C5: "Answer", B6: "One", B7: "Two" }
  const beneath = Workbook.log([{ ...sheet, ...team, cells: lower }])
  const saved = prepare({ working: beneath }, { edits: [{ cell: "C6", value: "Yes." }], append: two })
  expect(saved.changes.map(({ cell }) => cell)).toEqual(["C6", "B8", "B9"])
  // A question is never left out for a formula in its cell that is blank now, or for a merged area. The file can leave out
  // the cells of that area.
  for (const formulas of [[["B8"]], [["B7", "B8"]]])
    expect(row({ formulas }, { B8: "" })).toMatchObject({
      insert: { row: 8, count: 1 },
      changes: { 2: { cell: "B8", value: question } },
      notes: ["Row 8 moves down to row 9"],
    })
  const none = { raised: null, party: null, category: null, priority: null, date: null, reference: null }
  const chosen = { ...none, number: "Number", question: "Question", answer: "Answer", status: "Status" }
  const across = (area: [string, string], more: Sheet["cells"] = {}, ...others: [string, string][]) => {
    const merged = [area, ...others]
    const working = Workbook.log([{ ...sheet, cells: { ...cells, ...more }, merged }], sheet.name, chosen)
    return prepare({ working }, { append: [{ question }] })
  }
  expect(across(["B8", "C8"])).toMatchObject({ insert: { row: 8, count: 1 }, changes: { 2: { cell: "B8" } } })
  expect(across(["A8", "D8"], { A8: 3 }).changes.map(({ cell }) => cell)).toContain("B8")
  // The app can't write a merged question, even if the others are merged too.
  expect(across(["B8", "C8"], { B8: null }, ["B7", "C7"]).insert).toMatchObject({ row: 8, count: 1 })
  expect(() => across(["B8", "C8"], { A8: 3, B8: null }, ["B7", "C7"])).toThrow("Requests!B8 can't be written.")
  // An area that the questions have too is ready for a new one, with or without a number.
  const broad = (more: Sheet["cells"], ...rows: number[]) =>
    row({ merged: rows.map((row) => ["E" + row, "F" + row]) }, { E8: null, E9: null, ...more }, two)
  expect(broad({}, 7, 8, 9).insert).toBeUndefined()
  expect(broad({ A8: 3, A9: 4 }, 7, 8, 9)).toMatchObject({
    insert: undefined,
    changes: { 1: { source: "keeps No. 3" } },
  })
  expect(broad({}, 8, 9)).toMatchObject({ insert: { row: 8, count: 2 } })
  // The app would leave out a number, a date or a status there.
  const joint = (...merged: [string, string][]) => row({ merged }, { E2: "Date raised" }).insert
  expect(joint(["A7", "A8"], ["A9", "A10"])).toMatchObject({ row: 9, count: 1 })
  for (const [from, to] of ["CD", "EF"])
    expect(joint([from + "7", to + "7"], [from + "8", to + "8"])).toMatchObject({ row: 8, count: 1 })
  // In a row with a number, the approval says what is left out.
  expect(row({ merged: [["D8", "E8"]] }, { A8: 3, D8: null, E8: null })).toMatchObject({
    insert: undefined,
    changes: [{ cell: "B8" }],
    notes: ["Left blank in new questions: Status"],
  })
  // A merged note can start left of the log and its margin.
  const inset = { D2: "Question", E2: "Answer", D3: "One" }
  const outer = Workbook.log([{ ...sheet, cells: { ...inset, A4: "Notes" }, merged: [["A4", "H4"]] }])
  expect(prepare({ working: outer }, { append: two }).insert).toMatchObject({ row: 4, count: 2 })
  // Numbers without a heading would go on without the new questions, but a note can move.
  expect(row({}, { A2: "", A8: "Note" }).insert).toMatchObject({ row: 8, count: 1 })
  expect(() => row({}, { A2: "", A8: 3 })).toThrow(
    "Column A has numbers but no heading in row 2. Give it one in Excel.",
  )
  // Numbers in another column are a summary or a count.
  const bare = { A2: "", A3: "", A7: "" }
  expect(row({}, { ...bare, G7: 1, G8: 2, B9: "Note" }, two, 9).insert).toMatchObject({ row: 8 })
  expect(row({}, { ...bare, B8: "Total", C8: 7 }, two, 8).insert).toMatchObject({ row: 8 })
  // A number below a label is a phone number or a count, unless it goes on from the last question.
  for (const A9 of [442071234567, 250])
    expect(row({}, { A8: "Contact: Jane", A9 })).toMatchObject({
      insert: { row: 8, count: 1 },
      changes: { 0: { cell: "A8", value: 3 } },
    })
  // The ranges for an empty log start at the row below its headings, so the first question goes there.
  const { A2, B2, C2, D2 } = sheet.cells
  const headed = (more: Sheet["cells"]) =>
    prepare({ working: Workbook.log([{ ...sheet, cells: { A2, B2, C2, D2, ...more } }]) }, { append: two })
  expect(headed({ A4: "Notes" })).toMatchObject({
    insert: { row: 4, count: 1 },
    changes: { 0: { cell: "A3" } },
    notes: ['Row 4 moves down to row 5: "Notes"'],
  })
  // Without that row, the app can't tell which ranges are for the questions.
  expect(() => headed({ A3: "Notes" })).toThrow("Row 3, right below the headings, isn't empty. Move its content")
  expect(headed({ G2: "Open", H2: 0, G3: "All", H3: 0 }).insert).toBeUndefined()
  // Another list beside the log stays in one piece, and its ranges have nothing to do with the questions.
  const list = { H2: "List", H7: "Open", H8: "Closed", H9: "On hold" }
  const lookup = { totals: [["I2", 7, ["H", "H"]]] as const }
  expect(row(lookup, list, two)).toMatchObject({ insert: undefined, notes: [], changes: { 0: { cell: "A8" } } })
  expect(row(lookup, { ...list, A8: "Note" }).notes).toEqual([
    'Rows 8–9 move down to rows 9–10: "Closed", "Note", "On hold"',
  ])
  // The last answer can be merged over the rows below it.
  const wide = { merged: [["C7", "C9"]] as const }
  expect(row(wide)).toMatchObject({ insert: undefined, changes: { 0: { cell: "A10", value: 3 } } })
  expect(row(wide, { A10: "Note" })).toMatchObject({ insert: { row: 10, count: 1 }, changes: { 0: { cell: "A10" } } })
  // So can a note.
  const note = row({ merged: [["A9", "F10"]] }, { A9: "Note" }, two)
  expect(note).toMatchObject({
    insert: { row: 8, count: 2 },
    changes: { 3: { cell: "A9", value: 4 } },
    notes: ["Rows 9–10 move down to rows 11–12"],
  })
  // The notes below an empty log can be numbered, and a range that ends at the headings doesn't count questions.
  const unasked = { A3: "", A7: "", B7: "", A4: "Notes", A5: 1, B5: "Final." }
  expect(row({ totals: [["Print_Titles", 2]] }, unasked, two, 5)).toMatchObject({
    insert: { row: 4, count: 1 },
    changes: { 0: { cell: "A3", value: 1 }, 2: { source: "No. 1 is also in row 6" } },
    notes: ['Rows 4–7 move down to rows 5–8: "Notes", "Final."'],
  })
  // Prepared rows go on below a section, and beside other text.
  const prepared = { A9: 3, A10: 4 }
  const beside: Sheet["cells"][] = [{ A8: "Legal" }, { G8: "Key", G9: "Open", G10: "Closed" }]
  for (const more of beside)
    expect(row({}, { ...prepared, ...more }, two)).toMatchObject({ insert: undefined, changes: { 1: { cell: "B9" } } })
  expect(row({}, { A8: "Legal", ...prepared, A11: "Total" }, [...two, { question: "Third" }])).toMatchObject({
    insert: { row: 11, count: 1 },
    notes: ['Row 11 moves down to row 12: "Total"'],
  })
  // The first of them comes first.
  expect(row({}, { ...prepared, A11: "Tax", A12: 5 })).toMatchObject({
    insert: undefined,
    changes: { 1: { cell: "B9" } },
  })
  // A row that goes on from the last question can have a value that a question has or a blank formula, which stay. Two
  // rows can also have another category. A single one is a count.
  const topics = { G2: "Category", G7: "Tax", G8: "Tax", G9: "Tax", A8: 3, A9: 4 }
  const tax = row({}, topics, [{ question, category: "Legal" }, { question }])
  expect(tax).toMatchObject({ insert: undefined, notes: ["Requests!G8 keeps its value instead of Legal"] })
  expect(tax.changes.map(({ cell }) => cell)).toEqual(["D8", "B8", "D9", "B9"])
  for (const more of [{ C7: "None", C8: "None" }, { B8: null }] as Sheet["cells"][])
    expect(row({ formulas: [["B8"]] }, { ...topics, ...more })).toMatchObject({
      insert: { row: 8, count: 1 },
      changes: { 0: { cell: "A8", value: 5 }, 2: { source: undefined } },
    })
  const pensions = { ...topics, C8: "", G8: "Pensions", G9: "Pensions" }
  const spare = row({ formulas: [["C8"]] }, pensions, [...two, { question: "Third" }])
  expect(spare).toMatchObject({ insert: undefined, changes: { 1: { source: "keeps No. 3" }, 3: { cell: "B9" } } })
  expect(row({}, { ...pensions, A9: "" }).insert).toMatchObject({ row: 8, count: 1 })
  const count = { ...topics, G9: "", A9: "" }
  expect(row({ formulas: [["A8"]] }, count)).toMatchObject({ insert: { row: 8, count: 1 } })
  const series = { formulas: [["A4", "A7", "A8", "A9"]] }
  expect(row(series, { B4: "Supply it.", ...topics }, two).insert).toBeUndefined()
  expect(row(series, { B4: "Supply it.", ...topics, G8: "Total" }).insert).toMatchObject({ row: 8, count: 1 })
  const joined = row({ merged: [["D7", "E8"]] }, { A8: 3, D8: null, E8: null })
  expect(joined).toMatchObject({ insert: undefined, changes: [{ cell: "B8" }] })
  // Hidden text can be about something else.
  const held = row({ hidden: { G8: "Hold" }, hiddenColumns: [["G", "G"]] }, { A8: 3, A9: 4 })
  expect(held).toMatchObject({ insert: undefined, changes: { 1: { cell: "B9" } } })
  // Another table can be between the questions.
  const between = { tables: [{ columns: ["A", "C"], rows: [5, 6], totals: false }] }
  expect(row(between, { A5: "Firm", B5: "Contact", B6: "X" }).changes[0]).toMatchObject({ cell: "A8", value: 3 })
  // The totals row of the log's own table moves down if the new questions don't fit above it.
  const table = (last: number, totals = true, [from, to] = ["A", "F"]): Sheet["tables"][number] => ({
    columns: [from!, to!],
    rows: [2, last],
    totals,
  })
  const totals = (
    own: ReturnType<typeof table>,
    count: number,
    hiddenRows: Sheet["hiddenRows"] = [],
    below: Sheet["cells"] = {},
  ) => {
    const working = Workbook.log([{ ...sheet, tables: [own], hiddenRows, cells: { ...sheet.cells, ...below } }])
    return prepare({ working }, { append: Array.from({ length: count }, (_, i) => ({ question: `New ${i}` })) }).notes
  }
  expect(totals(table(5), 1)).toEqual(["The totals row moves down to row 6"])
  expect(totals(table(7), 2)).toEqual([])
  expect(totals(table(7), 4)).toEqual(["The totals row moves down to row 9"])
  expect(totals(table(5, true, ["H", "I"]), 1)).toEqual([])
  expect(totals(table(5), 1, [], { A7: "Note" })).toEqual(['Rows 5–7 move down to rows 6–8: "Note"'])
  expect(totals(table(5), 1, [], { A7: 8 })).toEqual(["Rows 5–7 move down to rows 6–8"])
  expect(totals(table(7, false), 4, [], { A8: "Note" })).toEqual(['Row 8 moves down to row 9: "Note"'])
  // An address elsewhere that ends above it also counts the new questions.
  const elsewhere = { ...sheet, tables: [table(5)], formulas: [["G1"]], totals: [["G1", 4, ["A", "A"]] as const] }
  const outside = prepare({ working: Workbook.log([elsewhere]) }, { append: [{ question }] })
  expect(outside.notes).toEqual(["The totals row moves down to row 6", counts.replace("G10", "G1")])
  // It stays hidden, and the questions are shown.
  expect(totals(table(5), 2, [[4, 6]])).toEqual(["The totals row moves down to row 7"])
  expect(totals(table(5, true, ["H", "I"]), 1, [[5, 5]])).toEqual(["New question in hidden row 5"])
  // Prepared rows can go on below the log's table. Hidden questions there move with what is visible.
  const section = { tables: [table(7, false)] }
  expect(row(section, { A9: "Tax", A10: 3 })).toMatchObject({ insert: undefined, changes: { 1: { cell: "B10" } } })
  expect(row({ ...section, hidden: { B11: "Draft" }, hiddenRows: [[11, 11]] }, { A9: "Note" })).toMatchObject({
    insert: { row: 8, count: 1 },
    notes: ['Rows 9–11 move down to rows 10–12: "Note"', "Hidden in this sheet: row 12"],
  })
  // The refusal has the row of the file as it is.
  const secret = { ...section, hidden: { A11: "Q-", B11: "Draft" }, hiddenRows: [[11, 11]] }
  expect(() => row(secret, { A9: "Note" })).toThrow("The last question number is in hidden row 11, so")
  // Hidden content in the log's columns moves down too.
  const hide = (hidden: Sheet["hidden"], own = table(4, false), cells = {}, change = {}) => {
    const hides = { tables: [own], hidden, hiddenRows: [[6, 6]] as const, ...change }
    const working = Workbook.log([{ ...sheet, ...hides, cells: { ...sheet.cells, ...cells } }])
    const batch = prepare({ working }, { append: [{ question }] })
    return [batch.changes.at(-1)?.cell, batch.insert?.row, batch.notes[0]]
  }
  const down = "Row 6 moves down to row 7"
  const kept = "Hidden in this sheet: row 6"
  for (const cell of ["B6", "E6"]) expect(hide({ [cell]: "Note" })).toEqual(["B5", 5, down])
  expect(hide({ E6: "Note" }, undefined, {}, { hiddenRows: [], hiddenColumns: [["E", "E"]] })).toEqual(["B5", 5, down])
  // Without a table of its own, the log only has to stay out of another one.
  const other = { tables: [{ ...table(7, false), rows: [6, 7] }], hiddenRows: [[6, 7]] }
  const rows = "Rows 6–7 move down to rows 7–8"
  expect(hide({ B6: "Contact", B7: "X" }, undefined, {}, other)).toEqual(["B5", 5, rows])
  // A hidden total in the table's last row would be continued as the formula of its column.
  expect(hide({ E6: null }, table(6, false), {}, { formulas: [["E6"]] })).toEqual(["B5", undefined, kept])
  // A prepared row, an empty one of the table above it and other columns don't need that.
  expect(hide({ A6: 8, D6: "Open" })).toEqual(["B6", undefined, kept])
  expect(hide({ E6: "Note" }, table(6, false))).toEqual(["B5", undefined, kept])
  expect(hide({ H6: "Note" })).toEqual(["B5", undefined, kept])
  // A totals row always does.
  expect(hide({ H6: "Note" }, table(5))).toEqual(["B5", 5, "Rows 5–6 move down to rows 6–7"])
  // Visible questions can be below the table already.
  expect(hide({ B6: "Note" }, undefined, { A7: 8, B7: "Supply it." })).toEqual(["B8", undefined, kept])
  // An empty log takes over its prepared formulas.
  const empty = { A2: "Number", B2: "Question", A3: "", A4: null }
  const start = (formulas: Sheet["formulas"]) =>
    prepare({ working: Workbook.log([{ ...sheet, cells: empty, formulas }]) }, { append: [{ question }] }).changes
  expect(start([["A3", "A4"]])).toMatchObject([{ cell: "B3" }])
  expect(start([["A1", "A4"], ["A3"]])).toMatchObject([{ cell: "B3" }])
})

test("a new question goes into the next prepared row and keeps its number and status", () => {
  const fill = (cells: Sheet["cells"], change: Partial<Sheet> = {}, number?: string) => {
    const working = Workbook.log([{ ...sheet, ...change, cells: { ...sheet.cells, ...cells } }])
    const batch = prepare({ working }, { append: [{ question, ...(number && { number }) }, { question: "Other" }] })
    return [Object.fromEntries(batch.changes.map((c) => [c.cell, c.value])), batch.notes]
  }
  // The question's line shows the number, unless its row is hidden from the model.
  const lines = (question: string, change: Partial<Sheet> = {}) => {
    const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, A5: 13 }, ...change }])
    return prepare({ working }, { append: [{ question }] }).changes.find((c) => c.cell === "B5")?.source
  }
  expect(lines(question)).toBe("keeps No. 13")
  expect(lines("Please provide the schedule.")).toBe("keeps No. 13 · Same question as row 3, row 4")
  expect(lines(question, { cells: sheet.cells, hidden: { A5: 13 }, hiddenRows: [[5, 5]] })).toBe("keeps its number")
  const questions = { B5: question, B6: "Other" }
  expect(fill({ A5: 8, D5: "New", A6: 9 })).toEqual([{ ...questions, D6: "Open" }, []])
  expect(fill({ A3: "Q1", A4: "Q2", A5: "Q3" })).toEqual([{ ...questions, D5: "Open", A6: "Q4", D6: "Open" }, []])
  expect(fill({ A5: 8, D5: "New" }, {}, "12")[1]).toEqual(["Requests!A5 keeps its value instead of 12"])
  // The rows can be hidden, or start after an empty one.
  const hidden = { cells: { ...sheet.cells }, hidden: { A5: 8, A6: 9 }, hiddenRows: [[5, 6]] as const }
  expect(fill({}, hidden)).toEqual([
    { ...questions, D5: "Open", D6: "Open" },
    ["Hidden in this sheet: rows 5–6", "New question in hidden row 5", "New question in hidden row 6"],
  ])
  expect(fill({ A3: "", A4: "", A5: 3 })[0]).toEqual({ A3: 1, A4: 2, ...questions, D5: "Open", A6: 4, D6: "Open" })
  // The number can be a formula that is filled down.
  const formulas = [["A3", "A4", "A5", "A6"]]
  expect(fill({ A5: 9, D5: "New", A6: 10 }, { formulas })).toEqual([{ ...questions, D6: "Open" }, []])
  // Two of them are enough if the questions have typed numbers, or none yet.
  const both = { ...questions, D5: "Open", D6: "Open" }
  expect(fill({ A5: 9, A6: 10 }, { formulas: [["A5", "A6"]] })).toEqual([both, []])
  // In an empty log, the number directly below the headings shows how it is numbered.
  const empty = { ...{ B3: "", C3: "", D3: "", E3: "" }, ...{ A4: "", B4: "", C4: "", D4: "", E4: "" }, A3: "Q1" }
  expect(fill({ ...empty, A4: "Q2", D4: "New", A5: "Q3" })).toEqual([{ B3: question, D3: "Open", B4: "Other" }, []])
  expect(fill({ A6: 9, A7: 10 })[0]).toEqual({ B6: question, D6: "Open", B7: "Other", D7: "Open" })
  // Anything else is content, and moves down.
  for (const [cells, A5, A6] of [
    [{ A5: 8, C5: "See above." }, 9, 10],
    [{ D5: "Open" }, 8, 9],
    [{ A5: "End" }, 8, 9],
    [{ A5: 1.5 }, 8, 9],
    // It isn't numbered like the log.
    [{ A5: "Total 12" }, 8, 9],
    [{ A5: "Q3" }, 8, 9],
    [{ A3: "Q1", A4: "Q2", A5: "Total 12" }, "Q3", "Q4"],
    [{ A3: "Q1", A4: "Q2", A5: 3 }, "Q3", "Q4"],
    [{ A3: "", A4: "", A5: "Q3" }, 3, 4],
    // A question has the number, or gets it now.
    [{ A3: 11, A4: 12, A5: "12" }, 13, 14],
    [{ A3: "Q1", A4: "Q2", A5: "q1" }, "Q3", "Q4"],
    [{ A3: "", A4: "", A5: 2 }, 3, 4],
  ] as const) {
    const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, ...cells } }])
    const batch = prepare({ working }, { append: [{ question }, { question: "Other" }] })
    expect(batch.insert).toMatchObject({ row: 5, count: 2 })
    expect(batch.changes).toContainEqual({ cell: "A5", value: A5, before: "" })
    expect(batch.changes).toContainEqual({ cell: "A6", value: A6, before: "" })
  }
  // An empty log uses its prepared or empty rows first.
  expect(fill({ ...empty, A4: "Q2", A5: "Total 2" })).toEqual([
    { B3: question, D3: "Open", B4: "Other", D4: "Open" },
    [],
  ])
  expect(fill({ ...empty, A3: "", A4: "", A12: "Version 1.2" })[1]).toEqual([])
})

test("binding without chosen columns needs an editable sheet with one supported Q&A header", () => {
  expect(Workbook.describe(sheet)).toMatchObject({ usable: true, reason: undefined, header: 2 })
  expect(Workbook.describe({ ...sheet, editable: false }).usable).toBe(false)
  expect(() => Workbook.log([{ ...sheet, cells: { A1: "Summary", B2: 550 } }], sheet.name)).toThrow("unique Q&A sheet")
  expect(() => Workbook.log([{ ...sheet, cells: { ...sheet.cells, G2: "Response" } }], sheet.name)).toThrow("duplicate")
})

test("passes on only the helper's refusals that are meant for the banker", () => {
  const refusal = "Q&A!F8 is hidden, merged or linked"
  expect(WorkbookEngine.reason(`Error: Refused: ${refusal}\n`)).toBe(refusal)
  expect(WorkbookEngine.reason("Error: Changed target\n")).toBeUndefined()
})
