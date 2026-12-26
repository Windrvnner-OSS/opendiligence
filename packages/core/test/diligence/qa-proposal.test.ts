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
  formulas: [],
  reads: [],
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
  const none =
    "There is no free column to the right of the log. In Excel, unhide one or unmerge the cells that go across it."
  expect(() => columns(["G", "XFD"])).toThrow(none)
  expect(() => added({ D2: "", XFD4: "Notes", XFC2: "Notes" }, status)).toThrow(none)
  // The log doesn't need either column.
  expect(added({ A2: "", D2: "" })).toEqual([["B5", question]])
})

test("the banker is told which formulas miss a new question", () => {
  const notes = (reads: Sheet["reads"], change: Partial<Sheet> = {}) => add({}, {}, { reads, ...change }).notes
  const summary = ["Summary!A1", "the name Questions"]
  const missed = "Formulas that will miss new questions: Summary!A1, the name Questions"
  expect(
    notes([
      ["B3", "B4", summary],
      ["A3", "D4", ["Summary!A1"]],
    ]),
  ).toEqual([missed])
  const many = Array.from({ length: 10 }, (_, i) => `A!A${i + 1}`)
  expect(notes([["B3", "B4", many]])).toEqual([
    "Formulas that will miss new questions: A!A1, A!A2, A!A3, A!A4, A!A5, A!A6, A!A7, A!A8, A!A9, A!A10",
  ])
  // An added column counts too, also when it is hidden.
  const reading = { reads: [["H3", "H4", summary]] } as const
  expect(add({ H2: "Amount" }, {}, reading).notes).toEqual([missed])
  const hidden = { hidden: { H2: "Amount" }, hiddenColumns: [["H", "H"]] } as const
  expect(add({}, {}, { ...reading, ...hidden }).notes).toContain(missed)
  // So does one without a heading of its own, as below a merged one.
  expect(add({ H3: 10 }, {}, reading).notes).toEqual([missed])
  // But not the column of another table beside the log.
  const own = { columns: ["A", "F"], rows: [2, 4], totals: false, headings: true } as const
  expect(add({ H2: "Amount" }, {}, { ...reading, tables: [own] }).notes).toEqual([missed])
  const firms = { columns: ["H", "I"], rows: [2, 4], totals: false, headings: true } as const
  expect(add({ H2: "Firm" }, {}, { ...reading, tables: [own, firms] }).notes).toEqual([])
  // One above or below the log doesn't matter.
  for (const rows of [
    [1, 2],
    [9, 11],
  ] as const)
    expect(add({ H2: "Amount" }, {}, { ...reading, tables: [{ ...firms, rows }] }).notes).toEqual([missed])
  // One reads the new row already, one ends above the last question, and one reads a column beside the log.
  expect(
    notes([
      ["B3", "B9", summary],
      ["B2", "B3", summary],
      ["J3", "J4", summary],
    ]),
  ).toEqual([])
  // An empty log. A range that ends at the headings is a title.
  const reads = [
    ["B3", "B5", summary],
    ["A1", "F2", ["the name Title"]],
  ] as const
  const working = Workbook.log([{ ...sheet, cells: { A2: "Number", B2: "Question" }, reads }])
  const append = Array.from({ length: 4 }, (_, i) => ({ question: `${question} ${i}` }))
  expect(prepare({ working }, { append }).notes).toEqual([missed])
  expect(prepare({ working }, { append: append.slice(1) }).notes).toEqual([])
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
    ["A8", 10],
    ["K8", "Open"],
    ["B8", question],
  ])
  expect(batch.notes).toEqual(["Hidden in this sheet: rows 5 and 7, columns H–I"])
  // An answer can be merged across the next columns. The title above it doesn't count.
  const merged = [
    ["A1", "K1"],
    ["G3", "I3"],
  ] as const
  expect(add({ D2: "" }, status, { merged }).changes[0]).toMatchObject({ cell: "J2" })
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
    ["A8", 4],
  ])
  expect(added({ A3: "", A4: "" }, {}, { merged: [["A3", "A4"]] })[0]).toEqual(["A5", 3])
  const many = Array.from({ length: 20 }, (_, i) => i * 2 + 5)
  const rows = {
    hidden: Object.fromEntries(many.map((n) => [`B${n}`, "Hidden."])),
    hiddenRows: many.map((n) => [n, n] as const),
  }
  expect(add({}, {}, rows).notes).toEqual([`Hidden in this sheet: rows ${many.slice(0, -1).join(", ")} and 43`])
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
    "The last question number is 1.1, so the app can't tell the next one. Ask the banker, then supply number.",
  )
  // A hidden number is named with its row.
  const row = { hidden: { A6: 1.7, B6: "Hidden question." }, hiddenRows: [[6, 6]] as const }
  expect(() => add({}, {}, row)).toThrow(
    "The last question number is 1.7 in hidden row 6, so the app can't tell the next one. Ask the banker, then supply number.",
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

test("a filled answer, date or question can be corrected, and only what was asked for changes", () => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, F4: "2026-12-18" } }])
  const edits = [
    { cell: "C4", value: "See VDR 1.4." },
    { cell: "F4", value: "2026-12-19" },
    { cell: "B4", value: "Please provide the signed schedule." },
  ]
  const before = ["Already replied", "2026-12-18", "Please provide the schedule."]
  expect(prepare({ working }, { edits }).changes).toMatchObject([
    { ...edits[0], before: before[0] },
    { cell: "F4", value: { date: "2026-12-19" }, before: before[1] },
    { ...edits[2], before: before[2] },
  ])
  // The date of the first reply stays, also when there is none.
  expect(prepare({ working }, { edits: edits.slice(0, 1) }).changes).toMatchObject([edits[0]!])
  const undated = Workbook.log([sheet])
  expect(prepare({ working: undated }, { edits: edits.slice(0, 1) }).changes).toHaveLength(1)
})

test("a filled cell can be cleared", () => {
  const working = Workbook.log([
    { ...sheet, cells: { ...sheet.cells, B3: "Please provide the schedule.", F4: "2026-12-18" } },
  ])
  const clear = (...cells: string[]) =>
    prepare({ working }, { edits: cells.map((cell) => ({ cell, value: "" })) }).changes
  expect(clear("C4", "F4")).toEqual([
    { cell: "C4", value: "", before: "Already replied", source: undefined },
    { cell: "F4", value: "", before: "2026-12-18", source: undefined },
  ])
  // Two that are cleared aren't the same question.
  expect(clear("B3", "B4").map(({ source }) => source)).toEqual([undefined, undefined])
  // An answer's date stays unless it is cleared too, and the approval says so.
  const notes = (...cells: string[]) =>
    prepare({ working }, { edits: cells.map((cell) => ({ cell, value: "" })) }).notes
  expect(notes("C4")).toEqual(["C4 is cleared, but its date in F4 stays"])
  expect(notes("C4", "F4")).toEqual([])
  // Nothing to clear, so no answer to date either.
  expect(clear("C3")).toEqual([])
})

test("questions in a later table without headings are part of the log", () => {
  const cells = { ...sheet.cells, A5: 8, B5: "Provide the leases.", A6: 9, B6: "Provide the permits." }
  const later = (totals: boolean) =>
    [{ columns: ["A", "F"], rows: [5, totals ? 7 : 6], totals, headings: false }] as const
  for (const totals of [false, true]) {
    const working = Workbook.log([{ ...sheet, cells, tables: later(totals) }])
    expect(working.questions).toEqual([3, 4, 5, 6])
    const { changes, notes } = prepare({ working }, { append: [{ question }] })
    expect(changes.map(({ cell }) => cell)).toContain("B7")
    expect(notes).toEqual(totals ? [expect.stringContaining("The totals row moves down to row 8")] : [])
  }
})

test("a row whose question was cleared can still be corrected", () => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, B4: "" } }])
  const edit = (cell: string, value: string) => prepare({ working }, { edits: [{ cell, value }] }).changes
  expect(edit("B4", question)).toMatchObject([{ cell: "B4", value: question, before: "" }])
  expect(edit("C4", "")).toMatchObject([{ cell: "C4", value: "", before: "Already replied" }])
  // Rows without a question or an answer aren't part of the log.
  expect(() => edit("B9", question)).toThrow("B9 is outside an existing request")
})

test("a cell with an error value is refused with that reason, and the approval names what isn't read as a question", () => {
  const cells = { ...sheet.cells, C3: null, D4: null, A5: 9, B5: null, A6: 10, B6: 2025, A7: 11, B7: question }
  const working = Workbook.log([{ ...sheet, cells }])
  expect(() => prepare({ working }, { edits: [answer] })).toThrow(
    "Requests!C3 holds a value that can't be read, such as #REF!. Clear it in Excel first.",
  )
  const [unread, plain] = ["Cells that can't be read: C3, D4 and B5", "Questions that are only a number or date: B6"]
  expect(prepare({ working }, { append: [{ question }] }).notes).toEqual(expect.arrayContaining([unread, plain]))
  expect(prepare({ working: Workbook.log([sheet]) }, { append: [{ question }] }).notes.join()).not.toContain("read")
})

test("an answer beside a merged Response Date needs the banker to leave the date blank", () => {
  // The helper reads a merged cell without a value as null.
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, F3: null }, merged: [["F3", "F4"]] }])
  expect(() => prepare({ working }, { edits: [answer] })).toThrow("Requests!F3 can't be written. It may be merged")
  expect(prepare({ working }, { edits: [answer], undated: true }).changes).toMatchObject([answer])
  // The file can leave out the cell.
  const across = Workbook.log([{ ...sheet, merged: [["E3", "F3"]] }])
  expect(() => prepare({ working: across }, { edits: [answer] })).toThrow("Requests!F3 can't be written.")
  expect(prepare({ working: across }, { edits: [answer], undated: true }).changes).toMatchObject([answer])
})

test.each([
  ["1900-03-01", -25508],
  ["1970-01-01", 0],
  ["2026-12-21", 20808],
  ["9999-12-31", 2932896],
])("the helper gets %s as days and it reads back the same", (date, days) => {
  const change = (value: string | { date: string }) => ({ cell: "F6", before: "", value })
  const batch = { sheet: "Q&A", header: 5, own: [], asked: [], append: 1, changes: [change({ date }), change(date)] }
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

test("a question in a hidden row can be answered, and the approval says that the row is hidden", () => {
  const { A4, B4, C4, D4, E4, ...cells } = sheet.cells
  const row = { cells, hidden: { A4, B4, D4, E4 }, hiddenRows: [[4, 4]] as const }
  const edit = (hidden: Sheet["hidden"]) =>
    prepare({ working: Workbook.log([{ ...sheet, ...row, hidden }]) }, { edits: [{ cell: "C4", value: "VDR 2" }] })
  expect(edit(row.hidden).changes).toEqual([
    { cell: "C4", value: "VDR 2", before: "", source: "hidden row 4" },
    { cell: "F4", value: { date: today }, before: "", source: "hidden row 4" },
  ])
  // An answer that is there can be corrected.
  expect(edit({ ...row.hidden, C4: "VDR" }).changes).toMatchObject([{ before: "VDR", source: "hidden row 4" }])
})

test("a proposal says which question numbers are used more than once", () => {
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, A4: 7 } }])
  const note = "Number 7 is used in rows 3 and 4"
  expect(prepare({ working }, { edits: [{ cell: "C3", value: "VDR 1" }] }).notes).toContain(note)
  expect(prepare({ working }, { append: [{ question }] }).notes).toContain(note)
  expect(prepare({ working: Workbook.log([sheet]) }, { append: [{ question }] }).notes.join()).not.toContain(
    "is used in",
  )
})

test("new questions follow the last one, whatever is between the others, and only content below stops them", () => {
  // Row 3 is a section, and rows 4 to 6 are empty.
  const { A4, B4, C4, D4, E4, ...first } = sheet.cells
  const cells = { ...first, A3: "Tax", B3: "", D3: "", E3: "", A7: A4, B7: B4 }
  const row = (change: object, more: Sheet["cells"] = {}) => {
    const working = Workbook.log([{ ...sheet, cells: { ...cells, ...more }, ...change }])
    return prepare({ working }, { append: [{ question }] })
  }
  expect(row({}).changes[0]).toMatchObject({ cell: "A8", value: 3 })
  // A formula below is part of the list if any question has the same one. The others can be edited or typed over.
  const days = { B4: "Supply it.", G4: 6, G7: 5, G8: 0, G9: null }
  for (const formulas of [[["G4", "G8", "G9"]], [["G7", "G8", "G9"]], [["G4", "G8", "G9"], ["G7"]]])
    expect(row({ formulas }, days).changes[0]).toMatchObject({ cell: "A8" })
  for (const [change, more, cell] of [
    [{}, { A9: "Total" }, "A9"],
    [{ formulas: [["G9"]] }, { G7: 5, G9: 5 }, "G9"],
    // A count or a total can be below a column of formulas.
    [{ formulas: [["A4", "A7"], ["A8"]] }, { B4: "Supply it.", A8: 2 }, "A8"],
    [{ formulas: [["G4", "G7", "G8"], ["G9"]] }, { ...days, G9: 11 }, "G9"],
    // The one it repeats is above the headings, or on a row without a question.
    [{ formulas: [["G1", "G9"]] }, { G1: 5, G9: 5 }, "G9"],
    [{ formulas: [["G3", "G9"]] }, { G3: 5, G9: 5 }, "G9"],
    [{}, { C8: null }, "C8"],
    // A count or a date in the Question column isn't a question.
    [{ formulas: [["B9"]] }, { B9: 2 }, "B9"],
    [{}, { B9: "2026-12-18" }, "B9"],
    [{ formulas: [["A8"]] }, { A8: 2 }, "A8"],
    // The text in another table isn't a question.
    [
      { tables: [{ columns: ["A", "C"], rows: [9, 11], totals: true, headings: true }] },
      { A9: "Firm", B9: "Contact", B10: "X" },
      "A9",
    ],
  ] as const)
    expect(() => row(change, more)).toThrow(
      `Requests!${cell} has content below the last question. Move or delete it in Excel first.`,
    )
  // Another table can be between the questions.
  const between = { tables: [{ columns: ["A", "C"], rows: [5, 6], totals: false, headings: true }] }
  expect(row(between, { A5: "Firm", B5: "Contact", B6: "X" }).changes[0]).toMatchObject({ cell: "A8", value: 3 })
  // The helper moves the totals row of the log's own table down if the new questions don't fit above it.
  const table = (last: number, totals = true, [from, to] = ["A", "F"]): Sheet["tables"][number] => ({
    columns: [from!, to!],
    rows: [2, last],
    totals,
    headings: true,
  })
  const totals = (
    own: ReturnType<typeof table>,
    count: number,
    hiddenRows: Sheet["hiddenRows"] = [],
    other: Partial<Sheet> = {},
  ) => {
    const working = Workbook.log([{ ...sheet, tables: [own], hiddenRows, ...other }])
    return prepare({ working }, { append: Array.from({ length: count }, (_, i) => ({ question: `New ${i}` })) }).notes
  }
  const stays = "Any comments on it, and charts, colour rules, dropdowns or links that use it, stay with row"
  const moves = (row: number) => `The totals row moves down to row ${row}. ${stays} 5`
  expect(totals(table(5), 1)).toEqual([moves(6)])
  expect(totals(table(7), 2)).toEqual([])
  expect(totals(table(7), 4)).toEqual([`The totals row moves down to row 9. ${stays} 7`])
  expect(totals(table(5, true, ["H", "I"]), 1)).toEqual([])
  // It stays hidden, and the question that takes its row is shown.
  expect(totals(table(5), 2, [[5, 6]])).toEqual([moves(7), "New question in hidden row 6"])
  expect(totals(table(5, true, ["H", "I"]), 1, [[5, 5]])).toEqual(["New question in hidden row 5"])
  // Hidden content beside it can keep the question out of its row.
  const beside = { hidden: { H5: null }, hiddenColumns: [["H", "H"]] } as const
  expect(totals(table(5), 1, [], beside)).toEqual(["Hidden in this sheet: column H", moves(7)])
  // So can an old number below it, and then the totals row stays.
  const old = { cells: { ...sheet.cells, A7: 8 }, hidden: { H7: null }, hiddenColumns: [["H", "H"]] } as const
  expect(totals(table(5), 1, [], old)).toEqual(["Hidden in this sheet: column H"])
  // The helper changes a range that ends at the totals row. One beside the table stays as it is.
  const reads = [
    ["B3", "B5", ["Summary!A1"]],
    ["D3", "D5", ["Summary!A2"]],
  ] as const
  const working = Workbook.log([{ ...sheet, tables: [table(5, true, ["A", "C"])], reads }])
  expect(prepare({ working }, { append: [{ question }, { question: "Other" }] }).notes).toEqual([
    moves(7),
    "Formulas that will miss new questions: Summary!A2",
  ])
  // Below the log's table, hidden content would keep the new question out of it.
  const hide = (hidden: Sheet["hidden"], own = table(4, false), cells = {}) =>
    add(cells, {}, { tables: [own], hidden, hiddenRows: [[6, 6]] }).changes.at(-1)?.cell
  const stop = "Hidden row 6 has content directly below the table. Move or delete it in Excel first."
  for (const cell of ["B6", "E6"]) expect(() => hide({ [cell]: "Note" })).toThrow(stop)
  expect(() => hide({ E6: null }, table(5))).toThrow(stop)
  const column = { tables: [table(4, false)], hidden: { E6: "Note" }, hiddenColumns: [["E", "E"]] as const }
  expect(() => add({}, {}, column)).toThrow("Row 6 has hidden content directly below the table.")
  // Without a table of its own, the log only has to stay out of another one.
  const other = { tables: [{ ...table(7, false), rows: [6, 7] as const }], hiddenRows: [[6, 7]] as const }
  expect(() => add({}, {}, { ...other, hidden: { B6: "Contact", B7: "X" } })).toThrow(
    "Hidden row 6 has content below the last question. Move or delete it in Excel first.",
  )
  // A hidden total in the table's last row would be continued as the formula of its column.
  const total = { tables: [table(6, false)], hidden: { E6: null }, hiddenRows: [[6, 6]] as const }
  expect(() => add({}, {}, { ...total, formulas: [["E6"]] })).toThrow(stop)
  // A prepared row, a note in the table and other columns don't.
  expect(hide({ A6: 8, D6: "Open" })).toBe("B6")
  for (const own of [table(6, false), table(4, false, ["H", "I"])]) expect(hide({ E6: "Note" }, own)).toBe("B7")
  // Visible questions can be below the table already.
  expect(hide({ B6: "Note" }, undefined, { B7: "Supply it." })).toBe("B8")
  // An empty log takes over its prepared formulas.
  const empty = { A2: "Number", B2: "Question", A3: "", A4: null }
  const start = (formulas: Sheet["formulas"]) =>
    prepare({ working: Workbook.log([{ ...sheet, cells: empty, formulas }]) }, { append: [{ question }] }).changes
  expect(start([["A3", "A4"]])).toMatchObject([{ cell: "B3" }])
  expect(() => start([["A1", "A4"], ["A3"]])).toThrow("Requests!A4 has content below the last question.")
})

test("a new question goes into the next prepared row and keeps its number and status", () => {
  const fill = (cells: Sheet["cells"], change: Partial<Sheet> = {}, number?: string) => {
    const working = Workbook.log([{ ...sheet, ...change, cells: { ...sheet.cells, ...cells } }])
    const batch = prepare({ working }, { append: [{ question, number }, { question: "Other" }] })
    return [Object.fromEntries(batch.changes.map((c) => [c.cell, c.value])), batch.notes]
  }
  // The question's line shows the number, and whether its row is hidden.
  const lines = (question: string, change: Partial<Sheet> = {}) => {
    const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, A5: 13 }, ...change }])
    return prepare({ working }, { append: [{ question }] }).changes.find((c) => c.cell === "B5")?.source
  }
  expect(lines(question)).toBe("keeps No. 13")
  expect(lines("Please provide the schedule.")).toBe("keeps No. 13 · Same question as row 3, row 4")
  expect(lines(question, { cells: sheet.cells, hidden: { A5: 13 }, hiddenRows: [[5, 5]] })).toBe(
    "keeps No. [hidden row 5] 13",
  )
  const questions = { B5: question, B6: "Other" }
  expect(fill({ A5: 8, D5: "New", A6: 9 })).toEqual([{ ...questions, D6: "Open" }, []])
  expect(fill({ A3: "Q1", A4: "Q2", A5: "Q3" })).toEqual([{ ...questions, D5: "Open", A6: "Q4", D6: "Open" }, []])
  expect(fill({ A5: 8, D5: "New" }, {}, "12")[1]).toEqual(["Requests!A5 keeps its number instead of 12"])
  // The rows can be hidden, or start after an empty one.
  const hidden = { cells: { ...sheet.cells }, hidden: { A5: 8, A6: 9 }, hiddenRows: [[5, 6]] as const }
  expect(fill({}, hidden)).toEqual([
    { ...questions, D5: "Open", D6: "Open" },
    ["Hidden in this sheet: rows 5–6", "New question in hidden row 5", "New question in hidden row 6"],
  ])
  // Not with other hidden content below them, so that the questions can be seen.
  const old = { hidden: { A5: 3, A6: 4, B7: "Old" }, hiddenRows: [[5, 7]] as const }
  expect(fill({ A3: 1, A4: 2 }, old, "5")[0]).toMatchObject({ A8: "5", B8: question, A9: "6" })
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
  const later = { B6: question, D6: "Open", B7: "Other", D7: "Open" }
  expect(fill({ A6: 9, A7: 10 })[0]).toEqual(later)
  // So do two alike further down. A title can end in a number too.
  expect(fill({ ...empty, A3: "", A6: "Q1", A7: "Q2" })[0]).toEqual(later)
  expect(fill({ ...empty, A3: "Section 1", A6: "1.1", A7: "1.2", A8: "Section 2", A9: "2.1" })[0]).toEqual(later)
  // The next section can have a title, also in the question column. What is below the new questions doesn't matter.
  const sections = { A3: "1.1", A4: "1.2" }
  expect(fill({ ...sections, A5: "2.1", A6: "2.2" })[0]).toEqual({ ...questions, D5: "Open", D6: "Open" })
  expect(fill({ ...sections, A5: "Tax", A6: "2.1", A7: "2.2", A8: "Total 4" })[0]).toEqual(later)
  expect(fill({ ...sections, B5: "Tax", A6: "2.1", A7: "2.2", B8: "HR", A9: "3.1", A10: "3.2" })[0]).toEqual(later)
  // They don't skip a section, or go on to just above a total.
  const fewer = (cell: string) =>
    `Requests!${cell} has content below the last question. Add fewer questions at a time, or move or delete it in Excel first.`
  expect(() => fill({ ...sections, A5: "1.3", A6: "Tax", A7: "2.1", A8: "2.2" })).toThrow(fewer("A6"))
  expect(() => fill({ ...sections, A5: "Tax", A6: "2.1", C8: "Total" })).toThrow(fewer("C8"))
  // Fewer don't help if the first row has other content.
  expect(() => fill({ A5: 8, C5: "Corp", A6: 9, C6: "Corp" })).toThrow(
    "Requests!C5 has content below the last question. Move or delete it",
  )
  // A hidden section stays as it is, and new questions go below it.
  const tax = { hidden: { A5: "2.1", A6: "2.2" }, hiddenRows: [[5, 6]] as const }
  expect(fill(sections, tax, "1.3")[0]).toMatchObject({ A7: "1.3", B7: question, A8: "1.4", B8: "Other" })
  const next = { cells: { ...sheet.cells, A3: 1.1, A4: 1.2 }, hidden: { A5: 1.3 }, hiddenRows: [[5, 5]] as const }
  expect(() => fill({ A3: 1.1, A4: 1.2 }, next)).toThrow("The last question number is 1.3 in hidden row 5, so")
  // Anything else in the row is content.
  for (const [cells, cell] of [
    [{ A5: 8, C5: "See above." }, "C5"],
    [{ D5: "Open" }, "D5"],
    [{ A5: "End" }, "A5"],
    [{ A5: 1.5 }, "A5"],
    // It isn't numbered like the log.
    [{ A5: "Total 12" }, "A5"],
    [{ A5: "Q3" }, "A5"],
    [{ A3: "Q1", A4: "Q2", A5: "Total 12" }, "A5"],
    [{ A3: "Q1", A4: "Q2", A5: 3 }, "A5"],
    [{ A3: "", A4: "", A5: "Q3" }, "A5"],
    [{ ...empty, A4: "Total 2" }, "A4"],
    [{ ...empty, A3: "", A8: "Version 1", A9: "Version 2" }, "A8"],
    // Titles in the question column of a log without questions.
    [{ ...empty, B3: "Corporate", A3: "", A4: 1, A5: 2, B6: "Tax", A7: 3 }, "A4"],
    [{ ...empty, A3: "", A12: "Version 1.2" }, "A12"],
    [{ ...empty, A3: "Section 1", A4: "Q 1", A5: "Q 2" }, "A3"],
    // A question has the number, or gets it now.
    [{ A3: 11, A4: 12, A5: "12" }, "A5"],
    [{ A3: "Q1", A4: "Q2", A5: "q1" }, "A5"],
    [{ A3: "", A4: "", A5: 2 }, "A5"],
    [{ A3: "", A4: "", A5: 2, A6: 3, A7: 4 }, "A5"],
  ] as const)
    expect(() => fill(cells)).toThrow(`Requests!${cell} has content below the last question.`)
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
