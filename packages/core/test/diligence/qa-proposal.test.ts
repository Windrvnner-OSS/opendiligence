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
    ["A8", 10],
    ["K8", "Open"],
    ["B8", question],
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
    ["A8", 4],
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
    "The last question number is 1.1, so the app can't tell the next one. Ask the banker, then supply number.",
  )
  // The model never sees a hidden number.
  const row = { hidden: { A6: 1.7, B6: "Hidden question." }, hiddenRows: [[6, 6]] as const }
  expect(() => add({}, {}, row)).toThrow(
    "The last question number is in hidden row 6, so the app can't tell the next one. Ask the banker, then supply number.",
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
  const without = (cells: Sheet["cells"]) =>
    prepare(
      { working: Workbook.log([{ ...sheet, cells: { ...sheet.cells, ...cells } }]), returned },
      { transfers: [{ from: 2, to: 3 }] },
    )
  // No Response Date column, or a merged cell in it.
  for (const cells of [{ F2: "" }, { F3: null }] as Sheet["cells"][])
    expect(without(cells).changes).toMatchObject([
      { cell: "C3", source: expect.stringContaining('date "2025-05-30" left out') },
    ])
  expect(() => without({ C2: "", C4: "" })).toThrow("This log has no Answer column, so it can't take replies.")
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
  // What follows the name isn't part of it.
  for (const title of [" - Q&A Log", ": Responses 18 December", ", draft", " | Q&A", " (sent)", " q&a log"])
    expect(propose(log("Project Alder" + title, "Target: Alder Ltd – UK", "Included.")).notes).toEqual([])
  for (const name of ["Project Alder II - Q&A Log", "Project Alder-Pine"])
    expect(() => propose(log(name, "", "Included."))).toThrow("deal")
  expect(() => propose(log("Project Pine", "Target: Alder Ltd", "Included."))).toThrow("deal")
  expect(() => propose(log("Project Alder", "Target: Pine Ltd", "Included."))).toThrow("deal")
  expect(() => propose(good, log("Project Pine", "Target: Pine Ltd"))).toThrow("deal")
})

test("a deal that only one workbook names is mentioned, and doesn't hold the return", () => {
  const cover = (...names: string[]) => ({
    ...sheet,
    name: "Cover",
    cells: Object.fromEntries(names.map((name, i) => [`A${i + 1}`, name])),
  })
  const untitled = { ...sheet, cells: { ...sheet.cells, A1: "Enquiries" } }
  const note = "Deal not checked: the log or the returned copy doesn't name it"
  for (const [working, returned, notes] of [
    [["Project Alder", "Target: Alder Ltd"], ["Project Alder"], []],
    [["Project Alder"], [], [note]],
    [[], ["Project Alder"], [note]],
    [[], [], [note]],
  ] as const) {
    const logs = {
      working: Workbook.log([cover(...working), untitled]),
      returned: Workbook.log([cover(...returned), replies]),
    }
    const batch = prepare(logs, { transfers: [{ from: 2, to: 3 }] })
    expect(batch.changes.map((change) => change.cell)).toEqual(["C3", "F3"])
    expect(batch.notes).toEqual([...notes])
  }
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
  const hidden = { hidden: { B5: question }, hiddenRows: [[5, 5]] as const }
  expect(add({}, {}, hidden).changes.at(-1)).toMatchObject({ cell: "B6", source: "Same question as hidden row 5" })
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
    [{ tables: [{ columns: ["A", "C"], rows: [9, 11], totals: true }] }, { A9: "Firm", B9: "Contact", B10: "X" }, "A9"],
  ] as const)
    expect(() => row(change, more)).toThrow(
      `Requests!${cell} has content below the last question. Move or delete it in Excel first.`,
    )
  // Another table can be between the questions.
  const between = { tables: [{ columns: ["A", "C"], rows: [5, 6], totals: false }] }
  expect(row(between, { A5: "Firm", B5: "Contact", B6: "X" }).changes[0]).toMatchObject({ cell: "A8", value: 3 })
  // The helper moves the totals row of the log's own table down if the new questions don't fit above it.
  const table = (last: number, totals = true, [from, to] = ["A", "F"]): Sheet["tables"][number] => ({
    columns: [from!, to!],
    rows: [2, last],
    totals,
  })
  const totals = (own: ReturnType<typeof table>, count: number, hiddenRows: Sheet["hiddenRows"] = []) => {
    const working = Workbook.log([{ ...sheet, tables: [own], hiddenRows }])
    return prepare({ working }, { append: Array.from({ length: count }, (_, i) => ({ question: `New ${i}` })) }).notes
  }
  expect(totals(table(5), 1)).toEqual(["The totals row moves down to row 6"])
  expect(totals(table(7), 2)).toEqual([])
  expect(totals(table(7), 4)).toEqual(["The totals row moves down to row 9"])
  expect(totals(table(5, true, ["H", "I"]), 1)).toEqual([])
  // It stays hidden, and the question that takes its row is shown.
  expect(totals(table(5), 2, [[5, 6]])).toEqual(["The totals row moves down to row 7", "New question in hidden row 6"])
  expect(totals(table(5, true, ["H", "I"]), 1, [[5, 5]])).toEqual(["New question in hidden row 5"])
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
  // The question's line shows the number, unless its row is hidden from the model.
  const lines = (question: string, change: Partial<Sheet> = {}) => {
    const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, A5: 13 }, ...change }])
    return prepare({ working }, { append: [{ question }] }).changes.find((c) => c.cell === "B5")?.source
  }
  expect(lines(question)).toBe("keeps No. 13")
  expect(lines("Please provide the schedule.")).toBe("keeps No. 13 · Same question as row 3")
  expect(lines(question, { cells: sheet.cells, hidden: { A5: 13 }, hiddenRows: [[5, 5]] })).toBe("keeps its number")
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
    [{ ...empty, A4: "Q2", A5: "Total 2" }, "A5"],
    [{ ...empty, A3: "", A12: "Version 1.2" }, "A12"],
    // A question has the number, or gets it now.
    [{ A3: 11, A4: 12, A5: "12" }, "A5"],
    [{ A3: "Q1", A4: "Q2", A5: "q1" }, "A5"],
    [{ A3: "", A4: "", A5: 2 }, "A5"],
  ] as const)
    expect(() => fill(cells)).toThrow(`Requests!${cell} has content below the last question.`)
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

test("a reply that can't be matched or conflicts is left out with its reason, and the others are copied", () => {
  const cover = { ...sheet, name: "Cover", cells: { A1: "Project Alder" } }
  // Rows 2 to 4: a good reply, one to a request that has an answer, and one that the log doesn't have.
  const book = {
    ...replies.cells,
    ...{ A3: sheet.cells.B4, C3: "South", D3: "2025-05-30", E3: "Another reply." },
    ...{ A4: "Something else.", C4: "West", E4: "Done." },
  }
  const transfer = (cells: Record<string, string | number>, change: Partial<Sheet> = {}) =>
    prepare(
      {
        working: Workbook.log([{ ...sheet, ...change }]),
        returned: Workbook.log([{ ...replies, cells: { ...book, ...cells } }, cover]),
      },
      { transfers: [2, 3, 4].map((from) => ({ from, to: Math.min(from + 1, 4) })) },
    )
  const good = [{ cell: "C3", value: "Copy to follow." }, { cell: "F3" }]
  const [conflict, unmatched] = [
    "Not copied: returned row 3 · the log has another answer",
    "Not copied: returned row 4 · no single matching question",
  ]
  expect(transfer({})).toMatchObject({ changes: good, notes: [conflict, unmatched] })
  for (const date of ["2025-02-30", "0202-12-18", "tbc"]) {
    const [reply, ...others] = transfer({ D2: date }).changes
    expect(reply).toMatchObject({
      value: "Copy to follow.",
      source: expect.stringContaining(`date "${date}" left out`),
    })
    expect(others).toEqual([])
  }
  // The same request twice in the copy, or an answer cell that the app can't write.
  const twice = { A5: book.A2!, C5: "North", E5: "Second response." }
  expect(transfer(twice).notes).toEqual([unmatched.replace("4", "2"), conflict, unmatched])
  const merged = transfer({}, { cells: { ...sheet.cells, C3: null } })
  expect(merged.notes[0]).toBe("Not copied: returned row 2 · C3 is merged or a formula")
  // A row without a reply isn't one that was left out.
  expect(transfer({ E3: "", E4: " " })).toMatchObject({ changes: good, notes: [] })
  // Without references in the copy, the same question twice in the log can't be told apart.
  expect(transfer({ C1: "" }).notes).toHaveLength(3)
})

test("a reference that the other side filled in, completed or cleared doesn't stop its reply", () => {
  const cover = { ...sheet, name: "Cover", cells: { A1: "Project Alder" } }
  const { A4, B4, C4, D4, E4, ...asked } = sheet.cells
  const transfer = (log: Record<string, string | number>, copy: Record<string, string | number>) =>
    prepare(
      {
        working: Workbook.log([{ ...sheet, cells: { ...asked, ...log } }]),
        returned: Workbook.log([{ ...replies, cells: { ...replies.cells, ...copy } }, cover]),
      },
      { transfers: [{ from: 2, to: 3 }] },
    )
  const reference = "North/Schedule.pdf"
  const added = transfer({ E3: "" }, { B2: 7, C2: reference })
  expect(added.changes.map((change) => change.cell)).toEqual(["C3", "F3"])
  expect(added.changes[0]!.source).toContain(`their reference: "${reference}"`)
  expect(transfer({}, { B2: 7, C2: reference }).changes).toHaveLength(2)
  expect(transfer({}, { B2: 7, C2: "" }).changes[0]!.source).toContain("their reference: none")
  expect(transfer({}, { B2: "", C2: "" }).changes).toHaveLength(2)
  expect(transfer({}, {}).changes[0]!.source).not.toContain("their reference")
  // The same words about another document.
  const refused = (reason: string) => ({ changes: [], notes: ["Not copied: returned row 2 · " + reason] })
  for (const other of [
    { B2: 2, C2: reference },
    { B2: 2, C2: "" },
    { B2: "", C2: "South" },
  ])
    expect(transfer({}, other)).toMatchObject(refused("the files have different references or numbers"))
  // Two questions with the same words still need the reference. A blank one isn't enough.
  expect(transfer({ A4: 2, B4, E4 }, { C2: "" })).toMatchObject(refused("no single matching question"))
  expect(transfer({ E3: "", A4: 2, B4, E4 }, { C2: "", B2: 2 })).toMatchObject(refused("no single matching question"))
})

test("a question that another row or file repeats is only matched by its reference", () => {
  const { A3, B3, D3, E3, A4, B4, C4, D4, E4, ...top } = sheet.cells
  const [north, south] = [
    { A3: 1, B3, E3: "North" },
    { A4: 2, B4: B3, E4: "South" },
  ]
  const log = (cells: Sheet["cells"], hidden: Sheet["cells"] = {}) => {
    const rows = Object.keys(hidden).map((cell) => Number(cell.slice(1)))
    const hiddenRows: Sheet["hiddenRows"] = rows.length ? [[Math.min(...rows), Math.max(...rows)]] : []
    return Workbook.log([{ ...sheet, cells: { ...top, ...cells }, hidden, hiddenRows }])
  }
  const answered = log({ ...north, C3: "North answer.", ...south, C4: "South answer." })
  const from = (row: number, logs: Omit<Prepare[0], "returned">, returned = answered, to = 3) =>
    prepare({ returned, ...logs }, { transfers: [{ from: row, to, ...(logs.sent && { sent: row }) }] }).changes
  // North was deleted from the log after sending, and South renumbered or without its reference.
  const sent = log({ ...north, ...south })
  expect(from(3, { working: log({ A3: 1, B3, E3: "South" }), sent })).toEqual([])
  expect(from(3, { working: log({ A3: 2, B3 }), sent })).toEqual([])
  expect(from(4, { working: log({ A3: 1, B3, E3: "South" }), sent })).toMatchObject([{ cell: "C3" }])
  // The log's only row with these words was added after sending, and the copy says nothing about the reference.
  const cleared = log({ A3: 1, B3, C3: "North answer." })
  const later = { working: log({ A3: 5, B3, E3: "South" }), sent: log(north) }
  expect(from(3, later, cleared)).toEqual([])
  // Two rows without references aren't told apart by a number, which can change after sending.
  const plain = log({ A3: 1, B3, C3: "North answer.", A4: 2, B4: B3, C4: "South answer." })
  expect(from(3, { working: log({ A3: 1, B3 }) }, plain)).toEqual([])
  // South is hidden in the log or North in the copy, so the model sees only the other one.
  const copy = (reference: string) => log({ A3: 2, B3, C3: "South answer.", E3: reference })
  expect(from(3, { working: log({ A3: 1, B3 }, south) }, copy("South"))).toEqual([])
  expect(from(3, { working: log(north, south) }, copy(""))).toEqual([])
  const half = log({ ...south, C4: "South answer." }, { A3: 1, B3, C3: "North answer." })
  expect(from(4, { working: log({ A3: 1, B3 }) }, half)).toEqual([])
  // The log and the copy each changed the reference after sending, and the number is another one.
  const working = log({ A3: 5, B3, E3: "North" })
  const blank = log({ A3: 1, B3 })
  const moved = log({ A3: 1, B3, C3: "South answer.", E3: "South" })
  expect(from(3, { working, sent: blank }, moved)).toEqual([])
  expect(from(3, { working: blank, sent: blank }, moved)).toMatchObject([{ cell: "C3" }])
  // The log agrees with each copy, but the copies don't agree with each other.
  const renumbered = { working: log(north), sent: log({ A3: 2, B3, E3: "North" }) }
  expect(from(3, renumbered, moved)).toEqual([])
  // The log's question has lost its reference, so it can be another one.
  expect(from(3, { working: log({ A3: 1, B3 }), sent: log(north) }, log({ ...north, C3: "North answer." }))).toEqual([])
})

test("a reply is only matched to a question that the files show is the same", () => {
  const { A3, B3, D3, E3, A4, B4, C4, D4, E4, ...top } = sheet.cells
  const { E2, ...unreferenced } = top
  const chosen = {
    ...{ number: "Number", question: "Question", answer: "Answer", reference: "File reference", status: "Status" },
    ...{ raised: null, party: null, category: null, priority: null, date: null },
  }
  const log = (number: string | number, reference: string, change: Partial<Sheet> = {}) =>
    Workbook.log([{ ...sheet, cells: { ...top, A3: number, B3, E3: reference }, ...change }], undefined, chosen)
  const copy = (number: string | number, reference: string, change: Partial<Sheet> = {}) =>
    Workbook.copy(
      "Return.xlsx",
      [{ ...sheet, cells: { ...top, A3: number, B3, C3: "Uploaded.", E3: reference }, ...change }],
      undefined,
      chosen,
    )
  type Log = Prepare[0]["working"]
  const from = (working: Log, returned: Log, sent?: Log, to = 3, prior = 3) =>
    prepare({ working, returned, sent }, { transfers: [{ from: 3, to, ...(sent && { sent: prior }) }] })
  const copied = { changes: [{ value: "Uploaded." }] }
  const refused = { changes: [], notes: [expect.stringContaining("the files have different references or numbers")] }
  const unmatched = { changes: [], notes: [expect.stringContaining("no single matching question")] }

  // North was replaced in the log after sending by the same words about another document, with its number.
  expect(from(log(1, "South"), copy(1, "North"))).toMatchObject(refused)
  expect(from(log(1, "South"), copy(1, ""), log(1, "North"))).toMatchObject(refused)
  expect(from(log(1, ""), copy(1, "North"), log(1, "North"))).toMatchObject(refused)
  expect(from(log(1, "4.2/South"), copy(1, "4.2/North"), log(1, "4.2"))).toMatchObject(refused)
  // Without references, only the sent copy shows that the number changed.
  expect(from(log(1, ""), copy(2, ""))).toMatchObject(refused)
  expect(from(log(1, ""), copy(2, ""), log(2, ""))).toMatchObject(copied)
  expect(from(log(1, ""), copy(2, "4.2/Leases.pdf"), log(2, ""))).toMatchObject(copied)
  expect(from(log(1, "South"), copy(2, "North"), log(2, ""))).toMatchObject({ changes: [] })
  // A formula changes the numbers when the other side adds a row.
  const formulas = [["A3"]]
  const counted = copy(2, "", { cells: { ...top, A3: 2, B3, C3: "Uploaded." }, formulas })
  expect(from(log(1, "", { cells: { ...top, A3: 1, B3 }, formulas }), counted)).toMatchObject(copied)
  // The other side completed the reference, or wrote another one.
  for (const [ours, theirs, result] of [
    ["4.2", "4.2.1 Leases.pdf", copied],
    ["4.2", "VDR 4.2", copied],
    ["4.2", "(4.2)", copied],
    ["4.2/Leases", "4.2\\Leases.pdf", copied],
    ["4.2, 4.3", "4.2.1, 4.3.5", copied],
    ["North / Schedule", "North/2024/Schedule.pdf", copied],
    ["4.2", "n/a", copied],
    ["TBC", "4.2", copied],
    ["Leases.pdf", "4.2/Leases.pdf", copied],
    ["North/Leases.pdf", "North/", copied],
    ["4.2", "4.21", refused],
    ["2.1", "4.2.1", refused],
    ["4-2", "1-4-2", refused],
    ["4.2, 4.3", "4.3.5, 4.2.1", refused],
  ] as const)
    for (const number of [1, ""]) expect(from(log(1, ours), copy(number, theirs))).toMatchObject(result)
  expect(from(log(1, "TBC"), copy(2, "TBC"))).toMatchObject(refused)

  // The copy has no reference column, or a hidden one.
  const without = (number: number) => copy(number, "", { cells: { ...unreferenced, A3: number, B3, C3: "Uploaded." } })
  expect(from(log(1, "North"), without(2))).toMatchObject(refused)
  expect(from(log(2, "North"), without(2))).toMatchObject(copied)
  expect(from(log(1, "North"), without(2), log(2, "North"))).toMatchObject(copied)
  const concealed = (number: number, reference: string) =>
    copy(number, "", {
      cells: { ...unreferenced, A3: number, B3, C3: "Uploaded." },
      hidden: { E2, E3: reference },
      hiddenColumns: [["E", "E"]],
    })
  expect(from(log(1, "North"), concealed(1, "South"))).toMatchObject(refused)
  expect(from(log(1, "North"), concealed(2, "North"))).toMatchObject(copied)
  expect(from(log(1, "North"), concealed(1, "North/Leases.pdf")).changes[0]!.source).not.toContain("Leases")
  // The model names a row that it can't see.
  const covered = { hidden: { A4: 5, B4: B3, E4: "North" }, hiddenRows: [[4, 4]] } satisfies Partial<Sheet>
  expect(from(log(1, "South", covered), copy(2, "North"), undefined, 4)).toMatchObject(unmatched)
  expect(from(log(1, "North"), copy(1, "North"), log(1, "South", covered), 3, 4)).toMatchObject(unmatched)

  // The log completed the reference after sending, and has a new question with the old one.
  const twins = (reference: string) =>
    log(1, "", { cells: { ...top, A3: 5, B3, E3: "North", A4: 1, B4: B3, E4: reference } })
  expect(from(twins("North/Leases.pdf"), copy(1, "North"), log(1, "North"))).toMatchObject(unmatched)
  for (const reference of ["South", ""])
    expect(from(twins(reference), copy(1, "North"), log(1, "North"))).toMatchObject(copied)
  expect(from(twins(""), copy("", "North"))).toMatchObject(copied)
  // The number tells the one without a reference apart, but not if a copy has no reference column.
  const reordered = { ...top, A3: 1, B3, C3: "Uploaded.", A4: 5, B4: B3, E4: "North" }
  expect(from(twins(""), copy(1, "", { cells: reordered }), undefined, 4)).toMatchObject(copied)
  const bare = copy(1, "", { cells: { ...unreferenced, A3: 1, B3 } })
  for (const sent of [undefined, bare]) expect(from(twins(""), without(1), sent, 4)).toMatchObject(unmatched)
  // The number shows that the other side gave the first question the second one's reference.
  const pair = (one: string, two: string, first = 1) => ({
    cells: { ...top, A3: first, B3, C3: "", E3: one, A4: first + 1, B4: B3, E4: two },
  })
  const answered = (one: string, two: string) => {
    const { cells } = pair(one, two)
    return copy(1, "", { cells: { ...cells, C3: "Uploaded." } })
  }
  for (const reference of ["", "West"])
    for (const sent of [undefined, log(1, "", pair("", "South"))])
      expect(from(log(1, "", pair("", "South")), answered("South", reference), sent, 4, 4)).toMatchObject(unmatched)
  // The log has a new question above two whose references are alike.
  for (const sent of [undefined, log(1, "", pair("4.2", "4.2.1"))])
    expect(from(log(1, "", pair("4.2", "4.2.1", 2)), answered("4.2", "4.2.1"), sent)).toMatchObject(copied)
  // Another table on the sheet has the same question. The log's own status with the same words isn't one.
  const second = {
    tables: [{ columns: ["H", "I"], rows: [2, 3], totals: false }],
    cells: { H2: "Closed", H3: B3, I2: "VDR", I3: "North" },
  } satisfies Partial<Sheet>
  const both = (reference: string) =>
    log(1, "", { ...second, cells: { ...top, A3: 1, B3, E3: reference, ...second.cells } })
  for (const [ours, number, theirs] of [
    ["", 1, "North"],
    ["", 1, ""],
    ["South", 1, ""],
    ["South", 7, "South"],
    ["South", "", "South"],
  ] as const)
    expect(from(both(ours), copy(number, theirs))).toMatchObject(unmatched)
  expect(from(both("South"), copy(1, "South"))).toMatchObject(copied)
  const below = {
    tables: [2, 6].map((row) => ({ columns: ["A", "E"], rows: [row, row + 1], totals: false })),
    cells: { ...top, A3: 1, B3, A6: "Number", B6: "Question", A7: 1, B7: B3, E7: "North" },
  } satisfies Partial<Sheet>
  expect(from(log(1, "", below), copy(1, ""))).toMatchObject(unmatched)
  const own = { tables: below.tables.slice(0, 1), cells: { ...top, A3: 1, B3, D3: B3, E3: "North" } }
  expect(from(log(1, "", own), copy(1, ""))).toMatchObject(copied)
  // A title with the same words isn't a question.
  expect(from(log(1, "", { ...own, cells: { ...top, A1: B3, A3: 1, B3 } }), copy(1, "North"))).toMatchObject(copied)
})

test("replies that a hidden row keeps from the model are listed", () => {
  const cover = { ...sheet, name: "Cover", cells: { A1: "Project Alder" } }
  // Hidden in the copy: a reply the log has already, a new one, and a request without a reply.
  const kept = { A3: sheet.cells.B4, C3: "South", E3: "Already replied" }
  const hidden = { ...kept, A4: "Something else.", E4: "Done.", A5: "Another.", C5: "West" }
  // Row 6 of the copy answers a question that is hidden in the log.
  const cells = { ...replies.cells, A6: "Confirm the date.", E6: "18 December." }
  const logs = {
    working: Workbook.log([{ ...sheet, hidden: { B5: "Confirm the date." }, hiddenRows: [[5, 5]] }]),
    returned: Workbook.log([{ ...replies, cells, hidden, hiddenRows: [[3, 5]] }, cover]),
  }
  const notes = [
    "Not copied: returned row 4 · the row is hidden in the copy",
    "Not copied: returned row 6 · the row is hidden in the log",
  ]
  const good = [{ from: 2, to: 3 }]
  expect(prepare(logs, { transfers: good })).toMatchObject({ changes: [{ cell: "C3" }, { cell: "F3" }], notes })
  // Naming the row changes nothing.
  expect(prepare(logs, { transfers: [...good, { from: 6, to: 5 }] }).notes).toEqual(notes)
})

test("a reply to the old words of a question isn't copied", () => {
  const cover = { ...sheet, name: "Cover", cells: { A1: "Project Alder" } }
  const working = Workbook.log([{ ...sheet, cells: { ...sheet.cells, B3: "Please confirm the date." } }])
  const logs = { working, returned: Workbook.log([replies, cover]), sent: Workbook.log([sheet]) }
  expect(prepare(logs, { transfers: [{ from: 2, to: 3, sent: 3 }] })).toMatchObject({
    changes: [],
    notes: ["Not copied: returned row 2 · the question changed since the sent copy"],
  })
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

test("passes on only the helper's refusals that are meant for the banker", () => {
  const refusal = "Q&A!F8 is hidden, merged or linked"
  expect(WorkbookEngine.reason(`Error: Refused: ${refusal}\n`)).toBe(refusal)
  expect(WorkbookEngine.reason("Error: Changed target\n")).toBeUndefined()
})
