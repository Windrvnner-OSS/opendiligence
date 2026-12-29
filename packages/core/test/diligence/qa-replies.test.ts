import { expect, test } from "bun:test"
import { Workbook } from "@opencode/core/diligence/qa/log"
import { Replies } from "@opencode/core/diligence/qa/replies"
import { Hash } from "@opencode/util/hash"

type Cell = string | number
type Row = Record<string, Cell>
type Options = Partial<typeof Workbook.Sheet.Type> & { hide?: (string | number)[]; title?: string; headings?: string[] }

const chosen = {
  ...{ number: "No.", party: "Firm", raised: "Raised", category: "Category", priority: "Priority", status: "Status" },
  ...{ question: "Question", answer: "Answer", date: "Replied", reference: "Reference" },
}
// A sheet with its headings in row 2 and one question in each row below. `hide` has headings and row numbers.
function sheet(rows: Row[], { hide = [], title = "Project Alder", headings = [], ...change }: Options = {}) {
  const names = [...new Set([...Object.values(chosen), ...headings, ...rows.flatMap(Object.keys)])].filter(
    (name) => !headings.length || headings.includes(name),
  )
  const column = (name: string) => String.fromCharCode(65 + names.indexOf(name))
  const all = Object.entries({
    A1: title,
    ...Object.fromEntries(names.map((name) => [column(name) + "2", name])),
    ...Object.fromEntries(
      rows.flatMap((row, i) => Object.entries(row).map(([name, value]) => [column(name) + (i + 3), value])),
    ),
  })
  const hidden = ([cell]: [string, Cell]) =>
    hide.some((place) =>
      typeof place === "number" ? cell.replace(/\D+/, "") === `${place}` : cell.startsWith(column(place)),
    )
  return {
    ...{ name: "Q&A", visibility: "visible" as const, editable: true, internal: false },
    ...{ tables: [], merged: [], formulas: [], reads: [] },
    hiddenRows: hide.flatMap((place) => (typeof place === "number" ? [[place, place] as const] : [])),
    hiddenColumns: hide.flatMap((place) =>
      typeof place === "string" ? [[column(place), column(place)] as const] : [],
    ),
    hidden: Object.fromEntries(all.filter(hidden)),
    cells: Object.fromEntries(all.filter((entry) => !hidden(entry))),
    ...change,
  }
}
const log = (rows: Row[], options?: Options) => Workbook.log([sheet(rows, options)], "Q&A", chosen)
const copy = (rows: Row[], options?: Options) =>
  Workbook.copy("Return.xlsx", [{ ...sheet(rows, options), name: "Return" }], undefined, chosen)
// What is written to each answer cell's row, what is asked, and what isn't copied.
function compare(
  working: Row[] | ReturnType<typeof log>,
  returned: Row[],
  sent?: Row[],
  picked?: Record<string, string>,
  suggestions?: Parameters<typeof Replies.prepare>[2],
) {
  const logs = {
    working: Array.isArray(working) ? log(working) : working,
    returned: copy(returned),
    sent: sent && copy(sent),
  }
  return summary(Replies.prepare(logs, picked, suggestions))
}
const summary = ({ changes, questions, notes }: ReturnType<typeof Replies.prepare>) => ({
  written: changes
    .flatMap(({ cell, value }) => (typeof value === "string" ? [`${cell.replace(/\D+/, "")}: ${value}`] : []))
    .toSorted(),
  asked: questions.map(({ key, options }) => [key, ...options.map(({ value }) => value)]),
  total: notes[0],
  left: notes.filter((note) => note.startsWith("Not copied: ")).map((note) => note.split(" · ").at(-1)),
})

// The key of the question about a firm.
const firm = (name: string) => `firm ${Hash.sha256(name).slice(0, 16)}`

const lease = "Please provide the lease."
const nameless = ({ Firm, ...row }: Row) => row

const others = ["Provide the articles.", "Provide the audited accounts.", "Confirm the headcount."].map((Question) => ({
  Question,
}))
const numbered = (rows: Row[], first = 1) => rows.map((row, i): Row => ({ "No.": first + i, ...row }))
const answer = (row: Row, Answer: string): Row => ({ ...row, Answer })

test("the same question from two firms is answered for each firm only", () => {
  const [stone, apollo] = ["Stone Peak", "Apollo"].map((Firm) => ({ Question: lease, Firm }))
  const replies = [answer(apollo!, "For Apollo."), answer(stone!, "For Stone Peak.")]
  // The copy lists the firms in the other order, with the other's number.
  expect(compare(numbered([stone!, apollo!]), numbered(replies))).toEqual({
    written: ["3: For Stone Peak.", "4: For Apollo."],
    asked: [],
    total: "2 replies in the returned copy: 2 matched",
    left: [],
  })
  // Apollo's question was deleted from the log, which has another one from Apollo.
  const rest = { Question: "Confirm the headcount.", Firm: "Apollo" }
  expect(compare(numbered([stone!, rest]), numbered(replies))).toEqual({
    written: ["3: For Stone Peak."],
    asked: [],
    total: "2 replies in the returned copy: 1 matched, 1 with no row in the log",
    left: ["in the log, only Stone Peak asked this"],
  })
  // Everything but the firm is the same.
  const same = { "No.": 1, Reference: "VDR 4.2", Raised: "2026-12-04", Category: "Legal" }
  const only = compare([{ ...stone, ...same }, rest], [{ ...apollo, ...same, Answer: "For Apollo." }])
  expect(only).toMatchObject({ written: [], asked: [], left: ["in the log, only Stone Peak asked this"] })
  // Another column that can name firms doesn't replace the chosen one.
  const bidders = [
    { ...stone, Bidder: "TBC" },
    { ...rest, Bidder: "TBC" },
  ]
  expect(compare(bidders, [{ ...apollo, Bidder: "TBC", Answer: "Yes." }])).toMatchObject({ written: [] })
  // The copy names the column in another way, or has one cell for several rows.
  const headings = ["Question", "Answer", "Asking party"]
  const renamed = [{ Question: lease, Answer: "For Apollo.", "Asking party": "Apollo" }]
  const run = (rows: Row[], options: Options) =>
    summary(Replies.prepare({ working: log([stone!, rest]), returned: copy(rows, options) }))
  expect(run(renamed, { headings })).toMatchObject({ written: [], left: ["in the log, only Stone Peak asked this"] })
  // The banker left the column out in the Project Settings, or the log was set up without choosing columns.
  const plain = ["No.", "Question", "Firm", "Answer"]
  const unchosen = { ...Object.fromEntries(Object.keys(chosen).map((key) => [key, null])), question: "Question" }
  for (const columns of [{ ...unchosen, answer: "Answer" } as typeof chosen, undefined])
    expect(
      summary(
        Replies.prepare({
          working: Workbook.log([sheet([stone!, rest], { headings: plain })], "Q&A", columns),
          returned: Workbook.copy(
            "Return.xlsx",
            [sheet([answer(apollo!, "Yes.")], { headings: plain })],
            undefined,
            columns,
          ),
        }),
      ),
    ).toMatchObject({ written: [], left: ["in the log, only Stone Peak asked this"] })
  const block = [answer(rest, "Ten."), answer(apollo!, "For Apollo.")]
  const cells = { ...sheet(block).cells, B4: null }
  expect(run(block, { cells, merged: [["B3", "B4"]] })).toMatchObject({
    written: ["4: Ten."],
    left: ["in the log, only Stone Peak asked this"],
  })
  // The cell can be left out of the file, and an empty merged area says nothing.
  const { B4: _, ...stored } = sheet(block).cells
  expect(run(block, { cells: stored, merged: [["B3", "B4"]] })).toMatchObject({
    left: ["in the log, only Stone Peak asked this"],
  })
  // Two columns can be for the firms, so neither counts.
  const twice = [{ ...answer({ Question: lease }, "One."), "Asking party": "Apollo", "Asking  party": "Stone Peak" }]
  expect(run(twice, { headings: [...headings, "Asking  party"] })).toMatchObject({ written: ["3: One."] })
  const empty = [{ ...others[0]!, Firm: "Stone Peak" }, answer({ Question: lease }, "One.")]
  const returned = copy(empty, { cells: { ...sheet(empty).cells, B4: null }, merged: [["B4", "B4"]] })
  expect(summary(Replies.prepare({ working: log([stone!, apollo!]), returned }))).toMatchObject({
    asked: [["row 4", "3", "4", "none"]],
  })
})

test("a copy without the firms is matched by the rest, or the banker picks the firm's row", () => {
  const [stone, apollo] = ["Stone Peak", "Apollo"].map((Firm) => ({ Question: lease, Firm }))
  const working = [others[0]!, stone!, others[1]!, apollo!]
  const replies = [others[0]!, answer({ Question: lease }, "One."), others[1]!, answer({ Question: lease }, "Two.")]
  // One firm asked it.
  expect(compare([stone!], [replies[1]!])).toMatchObject({ written: ["3: One."], asked: [] })
  // Two did. Order alone cannot tell them apart, even with a sent copy.
  expect(compare(working, replies)).toMatchObject({
    written: [],
    asked: [
      ["row 4", "4", "6", "none"],
      ["row 6", "4", "6", "none"],
    ],
  })
  expect(compare(working, replies, undefined, { "row 4": "4", "row 6": "6" })).toMatchObject({
    written: ["4: One.", "6: Two."],
    asked: [],
  })
  const sorted = [apollo!, stone!, ...others.slice(0, 2)]
  const [one, two] = [replies[1]!, replies[3]!]
  expect(compare(sorted, [one, two])).toMatchObject({
    written: [],
    asked: [
      ["row 3", "3", "4", "none"],
      ["row 4", "3", "4", "none"],
    ],
    total: "2 replies in the returned copy: 2 to pick",
  })
  const referenced = [
    { ...apollo!, Reference: "VDR 2" },
    { ...stone!, Reference: "VDR 1" },
  ]
  const cited = [
    { ...one, Reference: "VDR 1" },
    { ...two, Reference: "VDR 2" },
  ]
  expect(compare(referenced, cited)).toMatchObject({ written: ["3: Two.", "4: One."], asked: [] })
  expect(compare(sorted, replies, working)).toMatchObject({
    written: [],
    asked: [
      ["row 4", "3", "4", "none"],
      ["row 6", "3", "4", "none"],
    ],
  })
  expect(compare(sorted, replies, working, { "row 4": "4", "row 6": "3" })).toMatchObject({
    written: ["3: Two.", "4: One."],
    asked: [],
  })
  // The log has both beside each other, so the question below them doesn't tell which one the copy has.
  const pair = [others[0]!, stone!, apollo!, others[1]!]
  for (const rows of [
    [answer({ Question: lease }, "One."), others[1]!],
    [others[0]!, answer({ Question: lease }, "One.")],
  ])
    expect(compare(pair, rows)).toMatchObject({ written: [], asked: [[expect.any(String), "4", "5", "none"]] })
  // One is left in the log, and two replies can be for it. The sent copy shows whose they are.
  const asked = [
    ["row 3", "3", "none"],
    ["row 4", "3", "none"],
  ]
  expect(compare([apollo!], [one, two])).toMatchObject({ written: [], asked })
  const headed = { ...others[0]!, Firm: "Stone Peak" }
  expect(compare([headed, apollo!], [others[0]!, one], [headed, stone!])).toMatchObject({
    written: [],
    left: ["in the log, only Apollo asked this"],
  })
  // Its reference is that of one row and its place that of the other one.
  const [plain, filed] = [{ Question: lease }, { Question: lease, Reference: "VDR 4" }]
  const [articles, accounts, headcount] = others
  const unlike = compare(
    [articles!, plain, accounts!, filed, headcount!],
    [articles!, answer(filed, "One."), accounts!],
  )
  expect(unlike).toMatchObject({ written: ["6: One."], asked: [] })
  // A blank firm in one row says nothing either.
  const blank = [answer(stone!, "One."), answer(nameless(apollo!), "Two.")]
  expect(compare(sorted, blank)).toMatchObject({ written: ["3: Two.", "4: One."], asked: [] })
})

test("the banker picks the row of a reply that several firms' questions fit", () => {
  const [stone, apollo] = ["Stone Peak", "Apollo"].map((Firm) => ({ Question: lease, Firm }))
  const sorted = [apollo!, stone!, ...others.slice(0, 2)]
  const [one, two] = ["One.", "Two."].map((text) => answer({ Question: lease }, text))
  // The firm is beside each choice.
  const { questions } = Replies.prepare({ working: log(sorted), returned: copy([one!, two!]) })
  expect(questions[0]!.options).toEqual([
    { value: "3", label: "Row 3 · Apollo", description: "" },
    { value: "4", label: "Row 4 · Stone Peak", description: "" },
    { value: "none", label: "None of these" },
  ])
  const picked = compare(sorted, [one!, two!], undefined, { "row 3": "4", "row 4": "none" })
  expect(picked).toEqual({
    written: ["4: One."],
    asked: [],
    total: "2 replies in the returned copy: 1 matched, 1 with no row in the log",
    left: ["none of the likely rows was picked"],
  })
  const answered = [apollo!, answer(stone!, "Earlier.")]
  const half = Replies.prepare({ working: log(answered), returned: copy([one!]) }).questions[0]!
  expect(half.options.map(({ description }) => description)).toEqual(["", "Already answered", undefined])
  // Nothing was compared.
  expect(Replies.prepare({ working: log(sorted), returned: copy(others) }).notes).toEqual([
    "0 replies in the returned copy",
  ])
  const twice = compare(sorted, [one!, two!], undefined, { "row 3": "4", "row 4": "4" })
  expect(twice).toMatchObject({ written: [], left: Array(2).fill("row 4 was picked for more than one reply") })
})

test("the numbers and the order of a copy without the firms only count if they still show the same question", () => {
  const [articles, accounts, headcount] = others
  const [stone, apollo] = ["Stone Peak", "Apollo"].map((Firm) => ({ Question: lease, Firm }))
  // Two firms have the same list, and the order and the numbers are those of the sent copy.
  const list = (row: Row) => others.map(({ Question }) => ({ Question, Firm: row.Firm! }))
  const lists = numbered([...list(stone!), ...list(apollo!)])
  const all = lists.map((row, i) => answer(nameless(row), `Reply ${i + 1}.`))
  expect(compare(lists, all, lists)).toMatchObject({ asked: [], total: "6 replies in the returned copy: 6 matched" })
  // Stone Peak's was deleted, so Apollo's has its number.
  const both = numbered([others[0]!, stone!, apollo!])
  const reply = both.map((row, i) => (i ? answer(nameless(row), `Reply ${i}.`) : row))
  const asked = [
    ["row 4", "4", "none"],
    ["row 5", "4", "none"],
  ]
  expect(compare(numbered([others[0]!, apollo!]), reply)).toMatchObject({ written: [], asked })
  // Also if another firm asked it since, and only Apollo's came back.
  const newer = numbered([others[0]!, apollo!, { Question: lease, Firm: "KKR" }])
  expect(compare(newer, [reply[0]!, reply[2]!])).toMatchObject({ written: [], asked: [["row 4", "4", "5", "none"]] })
  // The copy only has some of the questions, so one of the questions beside it isn't enough.
  const long = [articles!, stone!, accounts!, headcount!, apollo!, { Question: "Provide the budget." }]
  const some = [articles!, answer(nameless(apollo!), "Two."), { Question: "Provide the budget." }]
  expect(compare(long, some)).toMatchObject({ written: [], asked: [["row 4", "4", "7", "none"]] })
  const note = "The returned copy has no clear column with the firms, so they weren't compared"
  const { notes } = Replies.prepare({ working: log(long), returned: copy(some) })
  expect(notes[1]).toBe(note)
  // With one firm in the log, only another column in the copy can mean that it is for another firm.
  const noted = (rows: Row[], headings: string[]) =>
    Replies.prepare({ working: log([stone!]), returned: copy(rows, { headings }) }).notes.includes(note)
  expect(noted([answer({ Question: lease }, "One.")], ["Question", "Answer"])).toBe(false)
  const investor = [{ Question: lease, Answer: "One.", Investor: "Apollo" }]
  expect(noted(investor, ["Question", "Answer", "Investor"])).toBe(true)
  expect(noted([{ ...investor[0]!, Firm: "TBC" }], ["Question", "Answer", "Investor", "Firm"])).toBe(true)
})

test("a firm that the log spells differently is only matched after the banker says so", () => {
  const working = [
    { Question: lease, Firm: "Stone Peak" },
    { Question: lease, Firm: "Apollo" },
    { ...others[0]!, Firm: "Stone Peak" },
  ]
  const replies = [
    answer({ Question: lease, Firm: "Stonepeak Partners" }, "One."),
    answer({ ...others[0]!, Firm: "Stonepeak Partners" }, "Two."),
  ]
  const asked = compare(working, replies)
  expect(asked).toMatchObject({ written: [], asked: [[firm("stonepeakpartners"), "stonepeak", "apollo", "none"]] })
  const say = (name: string) => compare(working, replies, undefined, { [firm("stonepeakpartners")]: name })
  expect(say("stonepeak")).toMatchObject({ written: ["3: One.", "5: Two."], asked: [] })
  expect(say("none")).toMatchObject({
    written: [],
    asked: [],
    left: ["in the log, only Stone Peak and Apollo asked this", "in the log, only Stone Peak asked this"],
  })
  // Spaces, capitals and punctuation aren't another spelling.
  const near = replies.map((row) => ({ ...row, Firm: "STONEPEAK." }))
  expect(compare(working, near)).toMatchObject({ written: ["3: One.", "5: Two."], asked: [] })
  // Offer firms in workbook order without ranking guesses.
  const [first, ...later] = working
  expect(compare([working[1]!, first!, ...later.slice(1)], replies).asked).toEqual([
    [firm("stonepeakpartners"), "apollo", "stonepeak", "none"],
  ])
  // The log has both spellings, or our side reworded the question.
  const mixed = [working[0]!, { ...others[0]!, Firm: "Stone Peak Partners" }]
  const short = answer({ ...others[0]!, Firm: "Stone Peak" }, "Two.")
  expect(compare(mixed, [short])).toMatchObject({ asked: [[firm("stonepeak"), "stonepeakpartners", "none"]] })
  const same = compare(mixed, [short], undefined, { [firm("stonepeak")]: "stonepeakpartners" })
  expect(same).toMatchObject({ written: ["4: Two."], asked: [] })
  const long = compare(mixed, [answer({ Question: lease, Firm: "Stone Peak Partners" }, "One.")])
  expect(long.asked).toEqual([[firm("stonepeakpartners"), "stonepeak", "none"]])
  // The banker says that three names are the same firm.
  const three = [...mixed, { ...others[1]!, Firm: "Stone Peak Partners LP" }]
  const chain = compare(three, [answer({ ...others[1]!, Firm: "Stone Peak" }, "Three.")], undefined, {
    [firm("stonepeak")]: "stonepeakpartners",
    [firm("stonepeakpartners")]: "stonepeakpartnerslp",
  })
  expect(chain).toMatchObject({ written: ["5: Three."], asked: [] })
  const signed = [{ Question: "Please provide the signed lease.", Firm: "Stone Peak" }]
  expect(compare(signed, [replies[0]!], undefined, undefined, [{ returned: 3, working: 3 }])).toMatchObject({
    asked: [[firm("stonepeakpartners"), "stonepeak", "none"]],
  })
  // A hidden row doesn't stop the question.
  const [visible] = Replies.prepare({ working: log(working), returned: copy(replies, { hide: [3] }) }).questions
  expect(visible!.text).toContain("“\\[hidden row 3\\] Stonepeak Partners”")
  const [blackstone, group] = ["Blackstone Group", "The Blackstone Group"]
  const added = [
    { Question: lease, Firm: blackstone! },
    { ...others[0]!, Firm: group! },
  ]
  const { asked: article } = compare(added, [answer({ Question: lease, Firm: group! }, "One.")])
  expect(article).toEqual([[firm("theblackstonegroup"), "blackstonegroup", "none"]])
  // The copy has the two spellings the other way round. The banker is asked once.
  const swapped = [
    answer({ Question: lease, Firm: group! }, "One."),
    answer({ ...others[0]!, Firm: blackstone! }, "Two."),
  ]
  expect(compare(added, swapped).asked).toEqual(article)
  const no = compare(added, swapped, undefined, { [firm("theblackstonegroup")]: "none" })
  expect(no).toMatchObject({ written: [], asked: [], left: Array(2).fill(expect.stringContaining("in the log, only")) })
  // Two numbers are two firms.
  const bidder = (n: number) => ({ Question: lease, Firm: `Bidder ${n}` })
  const bidders = [bidder(10), { ...others[0]!, Firm: "Bidder 1" }]
  for (const rows of [bidders, bidders.slice(0, 1)])
    expect(compare(rows, [answer(bidder(1), "One.")])).toMatchObject({
      left: ["in the log, only Bidder 10 asked this"],
    })
  // A question that this firm has in the log too says nothing about its name.
  const both = [...added, { Question: lease, Firm: group! }]
  expect(compare(both, [answer({ Question: lease, Firm: group! }, "One.")])).toMatchObject({ written: ["5: One."] })
  const yes = { [firm("theblackstonegroup")]: "blackstonegroup" }
  expect(compare(added, swapped, undefined, yes)).toMatchObject({ written: ["3: One.", "4: Two."], asked: [] })
  // Our side reworded the question, which has the same number.
  const loan = { "No.": 7, Question: "Please provide the loan.", Firm: "Stone Peak" }
  expect(compare([loan], [{ ...replies[0]!, "No.": 7 }]).asked).toEqual([
    [firm("stonepeakpartners"), "stonepeak", "none"],
  ])
  // Other firms' questions that only start the same don't say anything either.
  expect(
    compare([working[0]!], [answer({ Question: "Please provide the customer list.", Firm: "Apollo" }, "One.")]),
  ).toMatchObject({ asked: [], left: ["the log has no question with these words"] })
  // A hidden name is shown with where it is hidden.
  const secret = Replies.prepare({ working: log(working), returned: copy(replies, { hide: ["Firm"] }) })
  expect(secret.questions[0]!.text).toMatch(/^The returned copy has questions from “\\\[hidden column \w\\\] /)
})

test("numbers that added or sorted rows changed don't stop a reply", () => {
  const twins = [
    { Question: lease, Reference: "North" },
    { Question: lease, Reference: "South" },
  ]
  const sent = numbered([...others, ...twins])
  const replies = sent.map((row, i) => answer(row, `Reply ${i + 1}.`))
  const written = (rows: number[]) => rows.map((row, i) => `${row}: Reply ${i + 1}.`).toSorted()
  // Two new questions above, and all of them sorted the other way round.
  const added = numbered([{ Question: "Provide the budget." }, { Question: "Provide the plan." }, ...others, ...twins])
  expect(compare(added, replies)).toMatchObject({ written: written([5, 6, 7, 8, 9]), asked: [] })
  // The reference counts more than a number that now belongs to the other one.
  const one = numbered([{ Question: "Provide the budget." }, ...others, ...twins])
  expect(compare(one, replies)).toMatchObject({ written: written([4, 5, 6, 7, 8]), asked: [] })
  const sorted = numbered([...others, ...twins].toReversed())
  expect(compare(sorted, replies)).toMatchObject({ written: written([7, 6, 5, 4, 3]), asked: [] })
  const { changes, notes } = Replies.prepare({ working: log(added), returned: copy(replies) })
  expect(notes).toEqual(["5 replies in the returned copy: 5 matched"])
  expect(changes[0]!.source).toBe("Return!H3 · No. 1 → 3 · Provide the articles.")
  // A running number alone cannot distinguish two identical questions.
  const [first, second] = [{ Question: lease }, { Question: lease }]
  const plain = numbered([others[0]!, first, second, others[1]!, others[2]!])
  const some = [plain[0]!, answer(plain[2]!, "Second."), plain[3]!]
  const rearranged = [plain[2]!, plain[0]!, plain[1]!, plain[4]!, plain[3]!]
  expect(compare(rearranged, some)).toMatchObject({ written: [], asked: [["row 4", "3", "5", "none"]] })
  expect(compare(rearranged, some, undefined, { "row 4": "3" })).toMatchObject({
    written: ["3: Second."],
  })
  const moved = numbered([first, others[0]!, second, others[2]!, others[1]!])
  expect(compare(moved, some)).toMatchObject({ written: [], asked: [["row 4", "3", "5", "none"]] })
  // A question was added at the top, and one of these was deleted.
  const fewer = numbered([{ Question: "Provide the budget." }, others[0]!, first, others[1]!, others[2]!])
  expect(
    compare(
      fewer,
      plain.map((row, i) => (i === 2 ? answer(row, "Second.") : row)),
    ),
  ).toMatchObject({
    written: [],
    asked: [["row 5", "5", "none"]],
  })
  // The copy only has answered questions and no firms, and one of Apollo's was deleted. The questions beside them would
  // give each firm the other one's reply, but the numbers didn't change.
  const standard = [others[0]!, first, others[1]!, { Question: "Provide the customer list." }]
  const lists = ["KKR", "Apollo"].flatMap((Firm) =>
    [...standard, { Question: `Confirm the headcount of ${Firm}.` }].map((row) => ({ ...row, Firm })),
  )
  const cut = numbered(lists).map((row) => answer(nameless(row), `Reply ${row["No."]}.`))
  const firms = compare(numbered(lists).toSpliced(7, 1), cut.toSpliced(8, 1).toSpliced(2, 1))
  expect(firms.asked.map(([key]) => key)).toEqual(["row 3", "row 4", "row 5", "row 7", "row 8"])
  // A formula gave the two equal ones each other's number after they were sorted. The one below kept its own.
  const formulas = [["A3", "A4", "A5"]]
  const two = numbered([first, second, others[0]!])
  const returned = [answer(two[0]!, "First."), answer(two[1]!, "Second."), two[2]!]
  for (const [ours, theirs] of [
    [{ formulas }, {}],
    [{}, { formulas }],
  ])
    expect(summary(Replies.prepare({ working: log(two, ours), returned: copy(returned, theirs) }))).toMatchObject({
      written: [],
      asked: [
        ["row 3", "3", "4", "none"],
        ["row 4", "3", "4", "none"],
      ],
    })
  // Each firm's list starts at 1. Only the banker can settle the repeated questions.
  const own = [
    ...numbered([others[0]!, first, others[1]!]).map((row) => ({ ...row, Firm: "KKR" })),
    ...numbered([others[2]!, second, { Question: "Provide the plan." }]).map((row) => ({ ...row, Firm: "Apollo" })),
  ]
  const back = own.map((row, i) => answer(nameless(row), `Reply ${i + 1}.`))
  expect(compare(own, back).asked).toEqual([
    ["row 4", "4", "7", "none"],
    ["row 7", "4", "7", "none"],
  ])
  expect(compare(own, back, undefined, { "row 4": "4", "row 7": "7" })).toMatchObject({
    written: written([3, 4, 5, 6, 7, 8]),
    asked: [],
  })
  // Also if every number changed.
  const renumbered = (rows: Row[], from: number) => rows.map((row, i) => ({ ...row, "No.": from + i }))
  const later = [{ "No.": 1, Question: "Provide the budget.", Firm: "KKR" }, ...renumbered(own, 2)]
  // No. 4 moved from Apollo to KKR. Confirm that row along with the repeated questions.
  const shiftedBack = renumbered(back, 1)
  const picks = { "row 4": "5", "row 7": "8" }
  expect(compare(later, shiftedBack, undefined, picks).asked).toEqual([["row 6", "7", "none"]])
  expect(compare(later, shiftedBack, undefined, { ...picks, "row 6": "7" })).toMatchObject({
    written: written([4, 5, 6, 7, 8, 9]),
    asked: [],
  })
  // In the whole copy, skip the deleted question when resolving the repeated questions.
  const retained = numbered(lists).toSpliced(7, 1)
  expect(compare(retained, cut).asked).toHaveLength(8)
  const answers = Object.fromEntries(
    cut.map((_, i) => [`row ${i + 3}`, i === 7 ? "none" : String(i > 7 ? i + 2 : i + 3)]),
  )
  expect(compare(retained, cut, undefined, answers)).toMatchObject({
    written: cut
      .toSpliced(7, 1)
      .map((row, i) => `${i + 3}: ${row.Answer}`)
      .toSorted(),
    left: ["none of the likely rows was picked"],
  })
  // A question that was added at the end gave the first one the number of the second.
  const shifted = numbered([...others, { Question: "Provide the budget." }, { Question: lease }, { Question: lease }])
  const last = numbered([...others, answer(first, "First."), answer(second, "Second.")])
  expect(compare(shifted, last)).toMatchObject({
    written: [],
    asked: [
      ["row 6", "6", "7", "8", "none"],
      ["row 7", "7", "8", "none"],
    ],
  })
})

test("a question that our side reworded after sending is still found", () => {
  const sent = numbered([others[0]!, { Question: lease, Raised: "2026-12-04" }, others[1]!])
  const replies = sent.map((row, i) => (i === 1 ? answer(row, "Uploaded.") : row))
  const working = (Question: string, change: Row = {}) =>
    sent.map((row, i) => (i === 1 ? { ...row, Question, ...change } : row))
  const signed = "Please provide the signed lease."
  const confirm = { "row 4": "4" }
  const pending = { written: [], asked: [["row 4", "4", "none"]] }
  expect(compare(working(signed), replies)).toMatchObject(pending)
  expect(compare(working(signed), replies, undefined, confirm)).toMatchObject({ written: ["4: Uploaded."], asked: [] })
  const { changes } = Replies.prepare({ working: log(working(signed)), returned: copy(replies) }, confirm)
  expect(changes[0]!.source).toBe(`Return!H4 · No. 2 · ${signed} · their wording: "${lease}"`)
  // Its number can suggest the row even without a date.
  const undated = (rows: Row[]) => rows.map(({ Raised, ...row }) => row)
  expect(compare(undated(working(signed)), undated(replies))).toMatchObject(pending)
  // Something that can be another question is asked, also if only its place is the same.
  const asked = ["Please provide the lease for Site B.", "Please provide the 2025 lease.", "Provide the loan."]
  for (const other of [...asked, "List all pending claims."])
    for (const before of [undefined, sent])
      expect(compare(working(other), replies, before)).toMatchObject({ written: [], asked: [["row 4", "4", "none"]] })
  expect(compare(working(signed, { Raised: "2026-12-18" }), replies)).toMatchObject({
    written: [],
    asked: [["row 4", "4", "none"]],
  })
  // Everything else is the same.
  const referenced = (rows: Row[]) => rows.map((row) => ({ ...row, Reference: "VDR 4" }))
  const typo = compare(referenced(working("Please provide the laese.")), referenced(replies))
  expect(typo).toMatchObject(pending)
  // One word isn't enough, and neither is the number alone.
  expect(
    compare(
      working("Insurance"),
      sent.map((row, i) => (i === 1 ? answer({ ...row, Question: "List the insurance claims." }, "None.") : row)),
    ),
  ).toMatchObject({ written: [], asked: [["row 4", "4", "none"]] })
  expect(compare(working("List all pending claims.").slice(1), replies)).toMatchObject({
    written: [],
    asked: [["row 4", "3", "none"]],
  })
  // The other side reworded it too, and the log was sorted since. The sent copy has the words of the log.
  const theirs = sent.map((row, i) => (i === 1 ? answer({ ...row, Question: signed }, "Uploaded.") : row))
  const sorted = numbered([sent[1]!, others[2]!, others[1]!, others[0]!])
  const row = [{ returned: 4, working: 3 }]
  for (const original of [undefined, sent]) {
    expect(compare(sorted, theirs, original, undefined, row)).toMatchObject({
      written: [],
      asked: [["row 4", "3", "none"]],
    })
    expect(compare(sorted, theirs, original, { "row 4": "3" }, row)).toMatchObject({
      written: ["3: Uploaded."],
      asked: [],
    })
  }
  // Only the answered row came back.
  const alone = compare(working("Please provide signed leases."), [answer(sent[1]!, "Uploaded.")])
  expect(alone).toMatchObject({ written: [], asked: [["row 3", "4", "none"]] })
  // Word overlap alone cannot establish a link. The agent can suggest a row to confirm.
  expect(
    compare(
      [{ Question: "Provide the lease for each site and list the rent." }],
      [answer({ Question: "Provide the lease." }, "Uploaded.")],
      undefined,
      undefined,
      [{ returned: 3, working: 3 }],
    ),
  ).toMatchObject({ asked: [["row 3", "3", "none"]] })
  // A different row kept the number. The banker sees both choices in sheet order.
  const list = numbered([others[0]!, { Question: lease }, others[1]!, { Question: signed }, others[2]!])
  const some = [list[0]!, answer({ "No.": 4, Question: lease }, "Uploaded."), list[4]!]
  expect(compare(list, some)).toMatchObject({ written: [], asked: [["row 4", "4", "6", "none"]] })
  const choice = Replies.prepare({ working: log(list), returned: copy(some) }).questions[0]!
  expect(choice.text).toEndWith("Which row of the log does this reply answer?")
  expect(choice.options[1]!.description).toBe(`Question: ${signed}`)
  // It is the first or the last question.
  const end = (Question: string, Answer = "") => numbered([...others, { Question, Answer }])
  expect(compare(end(signed), end(lease, "Uploaded."))).toMatchObject({ written: [], asked: [["row 6", "6", "none"]] })
  const top = (Question: string, Answer = "") => numbered([{ Question, Answer }, others[0]!])
  expect(compare(top(signed), top(lease, "Uploaded."))).toMatchObject({ written: [], asked: [["row 3", "3", "none"]] })
  const { questions } = Replies.prepare({ working: log(working("Provide the loan.")), returned: copy(replies) })
  expect(questions[0]!.options[0]).toEqual({
    value: "4",
    label: "Row 4 · No. 2",
    description: "Question: Provide the loan.",
  })
})

test("a returned number pointing to another firm needs a choice before inferring the buyer", () => {
  const working = numbered([
    { Firm: "Apollo", Question: "Provide the lease.", Category: "Legal" },
    { Firm: "KKR", Question: "Provide the signed lease.", Category: "Legal" },
  ])
  const returned = [{ "No.": 2, Question: "Provide the lease.", Category: "Legal", Answer: "Signed." }]
  const articles = { Question: "Provide the articles." }
  const longer = [...working, { ...articles, "No.": 3 }]
  const moved = [...returned, { ...articles, "No.": 4 }]
  for (const sent of [undefined, longer])
    expect(compare(longer, moved, sent)).toMatchObject({ written: [], asked: [["row 3", "3", "4", "none"]] })
  for (const sent of [undefined, working, working.slice(1), working.slice(0, 1)]) {
    for (const rows of [[], [{ returned: 3, working: 4 }]]) {
      const run = (picked = {}) => compare(working, returned, sent, picked, rows)
      expect(run()).toMatchObject({ written: [], asked: [["row 3", "3", "4", "none"]] })
      expect(run({ "row 3": "4" })).toMatchObject({ written: ["4: Signed."], asked: [] })
      expect(run({ "row 3": "none" })).toMatchObject({ written: [], asked: [] })
    }
  }
})

test("suggested row numbers need a banker choice and never supply the reply", () => {
  const working = log([{ Question: lease }, { Question: "List executed tenancies." }])
  const reply = "  Signed.\nSee VDR 2. "
  const returned = copy([answer({ Question: lease }, reply)])
  const suggestion = [{ returned: 3, working: 4 }]
  const prepare = (choice?: string) =>
    Replies.prepare({ working, returned }, choice ? { "row 3": choice } : {}, suggestion)
  expect(summary(prepare())).toMatchObject({ written: [], asked: [["row 3", "3", "4", "none"]] })
  expect(prepare("4").changes).toEqual([
    {
      cell: "H4",
      before: "",
      value: reply,
      source: `Return!H3 · List executed tenancies. · their wording: "${lease}"`,
    },
  ])
  expect(summary(prepare("none"))).toMatchObject({ written: [], left: ["none of the likely rows was picked"] })
  expect(() => Replies.prepare({ working, returned }, {}, [{ returned: 3, working: 99 }])).toThrow("working row")
  const otherFirm = [
    { Question: lease, Firm: "Apollo" },
    { Question: "List executed tenancies.", Firm: "KKR" },
  ]
  const apollo = [{ Question: lease, Answer: reply, Firm: "Apollo" }]
  expect(compare(otherFirm, apollo, undefined, undefined, suggestion)).toMatchObject({
    written: [],
    asked: [["row 3", "3", "none"]],
  })
})

test("a deleted question that was replaced by the same words is asked", () => {
  const rows = (change: Row) => numbered([others[0]!, { Question: lease, ...change }, others[1]!])
  const reply = (change: Row) => rows(change).map((row, i) => (i === 1 ? answer(row, "Uploaded.") : row))
  const asked = { written: [], asked: [["row 4", "4", "none"]] }
  expect(compare(rows({ Reference: "Lease 2" }), reply({ Reference: "Lease 1" }))).toMatchObject(asked)
  expect(compare(rows({ Raised: "2026-12-18" }), reply({ Raised: "2026-12-04" }))).toMatchObject(asked)
  // Also if everything else is the same, or if only the sent copy has it.
  const raised = { Raised: "2026-12-04" }
  const [ours, sent] = [2, 1].map((n) => rows({ ...raised, Reference: `Lease ${n}` }))
  expect(compare(ours!, reply({ ...raised, Reference: "Lease 1" }))).toMatchObject(asked)
  expect(compare(ours!, reply({ ...raised, Reference: "" }), sent)).toMatchObject(asked)
  const files = { working: log(ours!), returned: copy(reply({ Raised: "2026-12-05" })), sent: copy(sent!) }
  expect(Replies.prepare(files).questions[0]!.text).not.toContain("Raised in the sent copy")
  expect(Replies.prepare(files).questions[0]!.text).toContain("\n\nReference in the sent copy: Lease 1\n\n")
  // Two have the same words, and the one that this answers was deleted. The other numbers didn't change.
  const [north, south] = [{ Question: lease }, { Question: lease, Reference: "South" }]
  const before = numbered([...others, north, south])
  const later = [...before.slice(0, 3), before[4]!, { "No.": 6, Question: lease }]
  const answered = before.map((row, i) => (i === 3 ? answer(row, "For North.") : row))
  expect(compare(later, answered)).toMatchObject({ written: [], asked: [["row 6", "7", "none"]] })
  // The new one already has the same reply.
  const uploaded = answer({ Question: lease, Reference: "Lease 2" }, "Uploaded.")
  expect(compare([uploaded], [{ ...uploaded, Reference: "Lease 1" }])).toMatchObject({
    written: [],
    asked: [],
    left: ["row 3 already has this reply, but can be another question"],
  })
})

test("two firms' lists that were sorted differently aren't matched by the order of their questions", () => {
  const list = (Firm: string): Row[] => [lease, "Provide the articles."].map((Question) => ({ Question, Firm }))
  const working = numbered([...list("Apollo"), ...list("Stone Peak")])
  const replies = [...list("Stone Peak"), ...list("Apollo")].map(({ Question }) => ({ Question: Question! }))
  const returned = numbered(replies).map((row, i) => answer(row, `Reply ${i + 1}.`))
  expect(compare(working, returned)).toMatchObject({ written: [], total: "4 replies in the returned copy: 4 to pick" })
})

test("a reply is written with its date, and its line shows what the copy says differently", () => {
  const row = { "No.": 5, Question: lease, Firm: "Stone Peak", Reference: "4.2" }
  const theirs = { ...row, "No.": 2, Reference: "4.2.1 Lease.pdf", Answer: "Uploaded.", Status: "Closed" }
  const prepare = (change: Row = {}, options?: Options, own: Row = row) =>
    Replies.prepare(
      { working: log([own], options), returned: copy([{ ...theirs, Replied: "2026-12-18", ...change }]) },
      { "row 3": "3" },
    )
  const about = 'No. 2 → 5 · Stone Peak · Please provide the lease. · 4.2 · their reference: "4.2.1 Lease.pdf"'
  expect(prepare().changes).toEqual([
    { cell: "H3", value: "Uploaded.", before: "", source: `Return!H3 · ${about}` },
    { cell: "I3", value: { date: "2026-12-18" }, before: "", source: `Return!I3 · ${about}` },
  ])
  expect(prepare({ Reference: "" }).changes[0]!.source).toEndWith("4.2 · their reference: none")
  for (const date of ["2026-02-30", "0202-12-18", "18.12."])
    expect(prepare({ Replied: date }).changes).toMatchObject([
      { cell: "H3", source: expect.stringContaining(`date "${date}" left out`) },
    ])
  const concealed = copy([{ ...theirs, Replied: "2026-12-18" }], { hide: ["Replied"] })
  expect(Replies.prepare({ working: log([row]), returned: concealed }, { "row 3": "3" }).changes).toMatchObject([
    { cell: "H3", source: expect.stringContaining("Return!H3 · ") },
    { cell: "I3", value: { date: "2026-12-18" }, source: expect.stringContaining("Return!I3 (hidden column I) · ") },
  ])
  // The log has the reply already, but not its date.
  const { changes: dated } = prepare({ Replied: "2026-12-18" }, {}, { ...row, Answer: "Uploaded." })
  expect(dated).toMatchObject([{ cell: "I3", value: { date: "2026-12-18" } }])
  // The sent copy shows which row it is, so another date is only shown.
  const ours = { ...row, Raised: "2026-12-04" }
  const other = copy([{ ...theirs, Raised: "2026-12-05" }])
  const { changes: shown } = Replies.prepare({ working: log([ours]), returned: other, sent: copy([ours]) })
  expect(shown[0]!.source).toEndWith('Raised: 2026-12-04 · theirs: "2026-12-05"')
  // The cells aren't empty, but look blank.
  expect(prepare({}, {}, { ...row, Answer: " ", Replied: "  " }).changes.map(({ before }) => before)).toEqual([
    " ",
    "  ",
  ])
  // A merged date cell, or one with a formula.
  for (const options of [{ merged: [["I2", "J3"]] as [string, string][] }, { formulas: [["I3"]] }])
    expect(prepare({}, options).changes.map(({ cell }) => cell)).toEqual(["H3"])
  const left = (own: Row, options?: Options) => {
    const { changes, notes } = prepare({}, options, own)
    expect(changes).toEqual([])
    return notes.at(-1)
  }
  const place = 'Not copied: Return!H3 · No. 2 · Stone Peak · Please provide the lease. · "Uploaded." · '
  expect(left({ ...row, Answer: "To follow." })).toBe(place + "row 3 has another answer")
  expect(left({ ...row, Replied: "2026-12-17" })).toBe(place + "row 3 has another date")
  expect(left({ ...row, Answer: "Uploaded.", Replied: "2026-12-17" })).toBe(place + "row 3 has another date")
  expect(left(row, { formulas: [["H3"]] })).toBe(place + "H3 is merged or a formula")
  expect(left(row, { merged: [["H3", "H4"]] })).toBe(place + "H3 is merged or a formula")
  expect(left(row, { merged: [["G3", "H3"]] })).toBe(place + "H3 is merged or a formula")
  // An area in one row is like a single cell.
  expect(prepare({}, { merged: [["H3", "K3"]] }).changes.map(({ cell }) => cell)).toEqual(["H3"])
  expect(left(row, { cells: { ...sheet([row]).cells, H3: null } })).toBe(
    place + "H3 holds a value that can't be read, such as #REF!",
  )
  const headings = Object.values(chosen).filter((name) => name !== "Answer")
  const plain = Workbook.log([sheet([row], { headings })], "Q&A", { ...chosen, answer: null })
  expect(() => Replies.prepare({ working: plain, returned: copy([theirs]) })).toThrow("This log has no Answer column")
  expect(() => prepare({}, { editable: false })).toThrow(Workbook.locked)
})

test("every reply is counted, and those that aren't copied are listed", () => {
  const working = numbered([...others, answer({ Question: lease }, "To follow.")])
  const replies = [
    ...numbered(others).map((row, i) => answer(row, ["Reply.", " ", "Reply."][i]!)),
    { Question: lease, Answer: "To follow." },
    { Question: "What about the pension plan?", Answer: "None." },
    { Answer: "See above." },
    { Answer: "6 of 7" },
  ]
  // The last one is a total.
  const result = summary(Replies.prepare({ working: log(working), returned: copy(replies, { formulas: [["H9"]] }) }))
  expect(result).toMatchObject({ written: ["3: Reply.", "5: Reply."], asked: [] })
  expect(result.total).toBe(
    "5 replies in the returned copy: 2 matched, 1 already in the log, 1 not copied, 1 with no row in the log",
  )
  expect(result.left).toEqual(["the log has no question with these words", "its row has no question of its own"])
  // The next copy has all the earlier replies too.
  const twins = [{ Question: lease }, { Question: lease }].map((row, i) => answer(row, `Reply ${i + 1}.`))
  expect(compare([others[0]!, ...twins.toReversed()], [...twins, others[0]!])).toMatchObject({ asked: [], left: [] })
  // One of them changed its reply to that of the other one.
  expect(compare([twins[0]!, answer(twins[1]!, "To follow.")], [twins[0]!])).toMatchObject({
    written: [],
    asked: [],
    left: ["row 3 already has this reply, but can be another question"],
  })
  // Neither row's reply can be the other one's.
  const [yes, no] = ["Yes.", "No."].map((text) => (Question: string) => answer({ Question }, text))
  const pension = "Is there a pension?"
  const recorded = [yes!(lease), no!(lease), no!(pension), no!(pension)]
  expect(compare(recorded, [yes!(lease), yes!(lease), no!(pension), no!(pension)])).toMatchObject({
    left: Array(2).fill("row 3 already has this reply, but can be another question"),
  })
  const filed = { ...no!(lease), Reference: "VDR 1" }
  expect(compare([filed, no!(lease), yes!(lease)], [filed, yes!(lease), yes!(lease)])).toMatchObject({
    left: Array(2).fill("row 5 already has this reply, but can be another question"),
  })
  expect(compare([{ ...filed, Answer: "" }], [filed, yes!(lease)])).toMatchObject({
    written: ["3: No."],
    left: ["row 3 already matches another question of the copy"],
  })
  // The other reply to these words isn't in the copy, only one to another question.
  const works = answer({ Question: "Is there a works council?" }, "Reply 2.")
  expect(compare([others[0]!, ...twins, works], [twins[0]!, twins[0]!, works])).toMatchObject({
    left: Array(2).fill("row 4 already has this reply, but can be another question"),
  })
  // The app can't read TRUE, an error or a formula without a result.
  const unread = [{ ...others[0]!, "No.": 1 }, answer(others[1]!, "Yes.")]
  const errors = copy(unread, { cells: { ...sheet(unread).cells, H3: null } })
  expect(Replies.prepare({ working: log(others), returned: errors }).notes).toEqual([
    "2 replies in the returned copy: 1 matched, 1 not copied",
    "Not copied: Return!H3 · No. 1 · Provide the articles. · the answer can't be read",
  ])
  const joined = copy(unread, { cells: { ...sheet(unread).cells, H3: null }, merged: [["H3", "I4"]] })
  expect(Replies.prepare({ working: log(others), returned: joined }).notes).toEqual(["0 replies in the returned copy"])
  // Whichever row the banker picked, it has another answer.
  const taken = twins.map((row) => answer(row, "Earlier."))
  expect(compare(taken, twins)).toMatchObject({ asked: [], left: Array(2).fill("row 3 has another answer") })
  expect(compare(working, [others[0]!])).toMatchObject({
    written: [],
    total: "0 replies in the returned copy",
    left: [],
  })
  // One cell has the reply to two questions.
  const pair = [answer(others[0]!, "See the data room."), others[1]!]
  const cells = { ...sheet(pair).cells, H4: null }
  const merged = Replies.prepare({
    working: log(others.slice(0, 2)),
    returned: copy(pair, { cells, merged: [["H3", "H4"]] }),
  })
  expect(summary(merged)).toMatchObject({ written: ["3: See the data room.", "4: See the data room."] })
})

test("a reply isn't copied if our side changed the reply after sending", () => {
  const row = { Question: lease }
  const replies = [answer(row, "Uploaded.")]
  expect(compare([row], replies, [answer(row, "To follow.")])).toMatchObject({
    written: [],
    left: ["the reply in row 3 changed since the sent copy"],
  })
  const replied = { ...row, Replied: "2026-12-10" }
  expect(compare([row], replies, [replied])).toMatchObject({
    left: ["the reply in row 3 changed since the sent copy"],
  })
  expect(compare([row], replies, [row])).toMatchObject({ written: ["3: Uploaded."] })
})

test("a reference that the other side completed, rewrote or cleared doesn't stop a reply", () => {
  const written = (ours: string, theirs: string) => {
    const { written, asked } = compare(
      [{ Question: lease, Reference: ours }],
      [{ Question: lease, Reference: theirs, Answer: "Uploaded." }],
    )
    expect(asked).toHaveLength(written.length ? 0 : 1)
    return !!written.length
  }
  for (const [ours, theirs] of [
    ["4.2", "none"],
    ["", "4.2"],
    ["4.2", "n/a"],
    ["TBC", "4.2"],
  ] as const)
    expect([ours, theirs, written(ours, theirs)]).toEqual([ours, theirs, true])
  for (const [ours, theirs] of [
    ["4.2", "4.2.1 Leases.pdf"],
    ["4.2", "VDR 4.2"],
    ["4.2/Leases", "4.2\\Leases.pdf"],
    ["4.2, 4.3", "4.2.1, 4.3.5"],
    ["4.2/Leases.pdf", "Leases"],
    ["VDR 4.2 Leases", "4.2"],
    ["4.2", "VDR-4.2"],
    ["4.2", "4.21"],
    ["2.1", "4.2.1"],
    ["4-2", "1-4-2"],
    ["4.2, 4.3", "4.3.5, 4.2.1"],
    ["Lease 2", "Lease 1 (2 files)"],
    ["Annex 1", "Annex 2, page 1"],
    ["Folder 2", "Folder 1/2"],
    ["Site B", "Site A"],
  ] as const)
    expect([ours, theirs, written(ours, theirs)]).toEqual([ours, theirs, false])
  // Only the exact question and reference match.
  const lost = [
    answer({ Question: lease, Reference: "4.2" }, "One."),
    answer({ Question: lease, Reference: "4.2.1" }, "Two."),
  ]
  expect(compare([{ Question: lease, Reference: "4.2" }], lost)).toMatchObject({
    written: ["3: One."],
    left: ["row 3 already matches another question of the copy"],
  })
  const [exact, longer] = ["4.2", "4.2.1"].map((Reference) => ({ Question: lease, Reference }))
  expect(compare([exact!, longer!], [answer(longer!, "Two.")])).toMatchObject({ written: ["4: Two."], asked: [] })
  // Each has its own row, also after the numbers changed.
  const nested = [others[0]!, exact!, longer!, others[1]!]
  const each = numbered(nested).map((row, i) => answer(row, `Reply ${i + 1}.`))
  expect(compare(numbered([{ Question: "Provide the budget." }, ...nested]), each)).toMatchObject({
    written: ["4: Reply 1.", "5: Reply 2.", "6: Reply 3.", "7: Reply 4."],
  })
  // Our side reworded the row that has exactly this reference, and the copy only has this reply.
  const longest = { ...longer!, Question: "Please provide the lease of the Hamburg office." }
  const changed = numbered([{ Question: "Provide the budget." }, others[0]!, exact!, others[1]!, longest])
  expect(compare(changed, [each[0]!, { ...each[2]!, "No.": 4 }])).toMatchObject({
    written: ["4: Reply 1."],
    asked: [["row 4", "5", "7", "none"]],
  })
  // Two other references can be two other questions.
  const leases = (n: number) => others.map((row, i) => ({ ...row, Reference: `Lease ${n + i}` }))
  const pair = leases(5)
    .slice(0, 2)
    .map((row) => answer(row, "Yes."))
  expect(compare(leases(1), pair).asked).toHaveLength(2)
  // The other side wrote where its files are in most rows.
  const own = [...others, { Question: lease }].map((row, i) => ({ ...row, Reference: `Item ${i + 1}` }))
  const theirs = own.map((row, i) => ({ ...answer(row, "Uploaded."), Reference: `Data room 0${9 - i}` }))
  expect(compare(own, theirs)).toMatchObject({ written: [], total: "4 replies in the returned copy: 4 to pick" })
  const picks = { "row 3": "3", "row 4": "4", "row 5": "5", "row 6": "6" }
  expect(compare(own, theirs, undefined, picks)).toMatchObject({
    asked: [],
    total: "4 replies in the returned copy: 4 matched",
  })
  const open = ["Provide the budget.", "Provide the plan.", "List the leases.", "List the loans."]
  const some = [...own, ...open.map((Question, i) => ({ Question, Reference: `Item ${i + 5}` }))]
  // Also in the rows without a reply. But in fewer rows, each is asked.
  const two = theirs.map((row, i) => ({ ...row, Answer: i < 2 ? "Uploaded." : "" }))
  expect(compare(own, two, undefined, picks)).toMatchObject({ asked: [], written: ["3: Uploaded.", "4: Uploaded."] })
  const few = [...theirs.slice(0, 3), ...some.slice(3).map((row) => answer(row, "Yes."))]
  expect(compare(some, few)).toMatchObject({
    asked: [
      ["row 3", "3", "none"],
      ["row 4", "4", "none"],
      ["row 5", "5", "none"],
    ],
  })
  // Or only in the rows with a reply. The one without a reference doesn't fit better then.
  const rows = [...theirs, ...some.slice(4)]
  expect(compare(some, rows)).toMatchObject({ written: [], total: "4 replies in the returned copy: 4 to pick" })
  const twins = [...some.slice(0, 3), { Question: lease }, ...some.slice(3)]
  expect(compare(twins, rows)).toMatchObject({
    written: [],
    asked: [
      ["row 3", "3", "none"],
      ["row 4", "4", "none"],
      ["row 5", "5", "none"],
      ["row 6", "6", "7", "none"],
    ],
  })
})

test("any other column of the log can tell two questions apart", () => {
  const twins = ["Alder GmbH", "Alder Ltd"].map((Entity) => ({ Question: lease, Entity }))
  const replies = twins.toReversed().map((row) => answer(row, `For ${row.Entity}.`))
  const both = ["3: For Alder GmbH.", "4: For Alder Ltd."]
  expect(compare(twins, replies)).toMatchObject({ written: both, asked: [] })
  // What is left goes to the row that is left.
  const [plain, filed] = [{ Question: lease }, { Question: lease, Reference: "VDR 2" }]
  expect(compare([plain, filed], [answer(plain, "One."), answer(filed, "Two.")])).toMatchObject({
    written: ["3: One.", "4: Two."],
  })
  // The other one was deleted.
  expect(compare([twins[0]!], [replies[0]!])).toMatchObject({ written: [], asked: [["row 3", "3", "none"]] })
  const pick = { working: log([twins[0]!]), returned: copy([replies[0]!]) }
  expect(Replies.prepare(pick, { "row 3": "3" }).changes[0]!.source).toEndWith(
    'Entity: Alder GmbH · theirs: "Alder Ltd"',
  )
  // The other side wrote its own comments.
  const comments = (text: string, rows: Row[]) => rows.map((row, i) => ({ ...row, Comments: `${text} ${i}` }))
  const noted = comments(
    "See folder",
    others.map((row) => answer(row, "Uploaded.")),
  )
  const commented = comments("Chase", others)
  expect(compare(commented, noted)).toMatchObject({ written: [], total: "3 replies in the returned copy: 3 to pick" })
  // Also with only two replies, but one alone can be for another question.
  expect(compare(commented, [...noted.slice(0, 2), commented[2]!])).toMatchObject({
    written: [],
    total: "2 replies in the returned copy: 2 to pick",
  })
  expect(compare(commented, [noted[0]!, ...commented.slice(1)])).toMatchObject({ asked: [["row 3", "3", "none"]] })
  // The banker sees it.
  const { changes, notes } = Replies.prepare(
    { working: log(commented), returned: copy(noted) },
    { "row 3": "3", "row 4": "4", "row 5": "5" },
  )
  expect(changes[0]!.source).toEndWith('Comments: Chase 0 · theirs: "See folder 0"')
  expect(notes).toContain("“Comments” is different in the copy for several replies")
  // It isn't in the copy.
  const { questions } = Replies.prepare({
    working: log(twins),
    returned: copy(replies.map(({ Entity, ...row }) => row)),
  })
  expect(questions[0]!.options.map(({ description }) => description)).toEqual([
    "Entity: Alder GmbH",
    "Entity: Alder Ltd",
    undefined,
  ])
  // Two of many questions are now for another entity.
  const list = (Entity: string) =>
    numbered([...others, { Question: lease }, { Question: "Provide the budget." }]).map((row) => ({ ...row, Entity }))
  const entities = [...list("Alder Ltd").slice(0, 2), ...list("Alder GmbH").slice(2)]
  expect(
    compare(
      entities,
      list("Alder GmbH").map((row) => answer(row, "Yes.")),
    ),
  ).toMatchObject({
    asked: [
      ["row 3", "3", "none"],
      ["row 4", "4", "none"],
    ],
  })
  // Our side changed them in the log, or asked again on another day.
  const [before, some] = [
    list("Alder GmbH"),
    (rows: Row[]) => rows.map((row, i) => (i < 3 ? answer(row, "Yes.") : row)),
  ]
  expect(compare(entities, some(before), before).asked.map(([key]) => key)).toEqual(["row 3", "row 4"])
  const names = ["List the loans.", "List the leases.", "List the claims."]
  for (const [heading, now, then] of [
    ["Raised", "2026-12-18", "2026-12-04"],
    ["Category", "Legal", "Tax"],
  ] as const) {
    const first = [...others, ...names.map((Question) => ({ Question }))].map((row) => ({ ...row, [heading]: then }))
    const again = first.map((row, i) => (i < 3 ? { ...row, [heading]: now } : row))
    expect(compare(again, some(first)).asked).toHaveLength(3)
  }
  // A second column with numbers moves with the list, and a status isn't evidence if it wasn't chosen.
  const ids = [...others, { Question: lease }].map((row, i) => ({ ...row, "No.": `ID ${i}`, Status: "Open" }))
  const running = (rows: Row[]) => rows.map((row, i) => ({ ...row, "#": i + 1 }))
  const headings = ["No.", "#", "Question", "Status", "Answer"]
  const columns = { ...chosen, party: null, raised: null, category: null, priority: null, date: null, reference: null }
  const unlisted = (rows: Row[], name: string) => ({ ...sheet(running(rows), { headings }), name })
  const replied = ids.map((row, i) => (i === 3 ? { ...answer(row, "Yes."), Status: "Closed" } : row))
  const shifted = Replies.prepare({
    working: Workbook.log([unlisted([{ Question: "Provide the budget." }, ...ids], "Q&A")], "Q&A", {
      ...columns,
      status: null,
    }),
    returned: Workbook.copy("Return.xlsx", [unlisted(replied, "Return")], undefined, { ...columns, status: null }),
  })
  expect(shifted.changes[0]!.source).toBe(`Return!D6 · No. ID 3 · ${lease}`)
  // But an ID doesn't move, so another one can be another question.
  const id = (ID: string): Row => ({ "No.": 1, Question: lease, "Request ID": ID })
  expect(compare([id("KKR-05")], [answer(id("KKR-02"), "Yes.")])).toMatchObject({ asked: [["row 3", "3", "none"]] })
  const lot = (Lot: number): Row => ({ Question: lease, Lot })
  expect(compare([lot(2)], [answer(lot(1), "Yes.")])).toMatchObject({ asked: [["row 3", "3", "none"]] })
  // Days that a formula counts change by themselves.
  const open = (days: number) => ({ Question: lease, "Days open": days })
  const counting = log([open(17)], { formulas: [["K3"]] })
  expect(sheet([open(17)]).cells.K2).toBe("Days open")
  const counted = Replies.prepare({ working: counting, returned: copy([answer(open(13), "Yes.")]) })
  expect(counted.changes[0]!.source).toBe(`Return!H3 · ${lease}`)
  const looked = (Entity: string) => ({ Question: lease, Entity })
  const entity = log([looked("Alder Ltd")], { formulas: [["K3"]] })
  expect(compare(entity, [answer(looked("Alder GmbH"), "Yes.")])).toMatchObject({ asked: [["row 3", "3", "none"]] })
  // Typed dates are text, and a hidden one is a number.
  const due = (Due: string | number) => ({ Question: lease, Due })
  expect(compare([due("18.12.2026")], [answer(due("04.12.2026"), "Yes.")])).toMatchObject({
    asked: [["row 3", "3", "none"]],
  })
  expect(compare([due("2026-12-18")], [answer(due(46374), "Yes.")])).toMatchObject({
    written: [],
    asked: [["row 3", "3", "none"]],
  })
  // A date in another format needs confirmation.
  const raised = { Question: lease, Raised: "2026-12-04" }
  expect(compare([raised], [{ ...raised, Raised: "4 Dec 2026", Answer: "Yes." }])).toMatchObject({
    written: [],
    asked: [["row 3", "3", "none"]],
  })
  // A priority or status that changed isn't another question.
  const [row] = [{ Question: lease, Priority: "High", Status: "Open" }]
  const closed = { ...answer(row!, "Uploaded."), Priority: "Low", Status: "Closed" }
  expect(compare([row!], [closed])).toMatchObject({ written: ["3: Uploaded."], asked: [] })
  const low = Replies.prepare({ working: log([row!]), returned: copy([closed]) })
  expect(low.changes[0]!.source).toEndWith('Priority: High · theirs: "Low"')
})

test("hidden cells are compared, copied and shown, always with where they are hidden", () => {
  const [north, south] = ["North", "South"].map((Reference) => ({ Question: lease, Reference }))
  const replies = [answer(south!, "For South."), answer(north!, "For North."), answer(others[0]!, "Secret reply.")]
  const run = (own: Options, theirs: Options, rows: Row[] = [north!, south!, others[0]!]) => {
    const { changes, questions, notes } = Replies.prepare({ working: log(rows, own), returned: copy(replies, theirs) })
    return { changes, questions, notes, text: JSON.stringify({ changes, questions, notes }) }
  }
  const columns = run({}, { hide: ["Reference"] })
  expect(columns.changes.map(({ cell, value }) => [cell, value])).toEqual([
    ["H4", "For South."],
    ["H3", "For North."],
    ["H5", "Secret reply."],
  ])
  expect(columns.changes[0]!.source).toEndWith("Please provide the lease. · South")
  expect(columns.notes).toEqual([
    "3 replies in the returned copy: 3 matched",
    "Hidden cells in the returned copy were compared too: column J",
  ])
  const rows = run({ hide: [4] }, { hide: [5] })
  expect(rows.changes.map(({ cell, value, source }) => [cell, value, source])).toEqual([
    [...["H4", "For South."], `Return!H3 · hidden row 4 of the log · [hidden row 4] ${lease} · [hidden row 4] South`],
    ["H3", "For North.", `Return!H4 · ${lease} · North`],
    ["H5", "Secret reply.", `Return!H5 (hidden row 5) · ${others[0]!.Question}`],
  ])
  expect(rows.notes).toEqual([
    "3 replies in the returned copy: 3 matched",
    "Hidden cells in the log were compared too: row 4",
    "Hidden cells in the returned copy were compared too: row 5",
  ])
  // A hidden row that has the reply already isn't listed.
  const recorded = run({ hide: [4] }, {}, [north!, answer(south!, "For South."), others[0]!])
  expect(recorded.notes[0]).toBe("3 replies in the returned copy: 2 matched, 1 already in the log")
  const [old] = [{ Question: lease, Answer: "Yes." }]
  const known = Replies.prepare({
    working: log([old!], { hide: [3] }),
    returned: copy([{ ...old!, Replied: "2026-12-18" }]),
  })
  expect(known.changes).toMatchObject([
    { cell: "I3", value: { date: "2026-12-18" }, source: expect.stringContaining("hidden row 3 of the log") },
  ])
  const secret = Workbook.log(
    [sheet([{ ...old!, Answer: "Secret." }], { hide: ["Answer"], headings: ["No.", "Question", "Answer"] })],
    "Q&A",
  )
  // One of the rows with a merged reply is hidden.
  const area = [answer(others[0]!, "Yes."), others[1]!]
  for (const row of [3, 4]) {
    const returned = copy(area, { hide: [row], merged: [["H3", "H4"]] })
    const { changes } = Replies.prepare({ working: log(others), returned })
    expect(changes).toHaveLength(2)
    expect(changes.find(({ cell }) => cell === `H${row}`)!.source).toStartWith(`Return!H3 (hidden row ${row}) · `)
  }
  const unseen = Replies.prepare({ working: log([{ Question: lease }]), returned: secret })
  expect(unseen.changes).toMatchObject([
    { cell: "H3", value: "Secret.", source: expect.stringContaining("(hidden column C)") },
  ])
  // A number and a firm keep their marks, whichever file hides them.
  const headings = ["No.", "Question", "Asking party", "Reference", "Answer"]
  const full = { "No.": 77, Question: lease, "Asking party": "Orion", Reference: "East" }
  const hide = ["No.", "Asking party", "Reference"]
  const file = (rows: Row[], hide: string[]) => Workbook.log([sheet(rows, { headings, hide })], "Q&A")
  const all = "No. 77 · Orion"
  const marked = "No. [hidden column A] 77 · [hidden column E] Orion"
  for (const [own, theirs, source, asked, choice] of [
    [hide, [], `${marked} · ${lease} · [hidden column D] East`, all, marked],
    [[], hide, `${all} · ${lease} · East`, marked, all],
    [hide, hide, `${marked} · ${lease} · [hidden column D] East`, marked, marked],
  ] as const) {
    const returned = file([answer(full, "Yes.")], [...theirs])
    const plan = (rows: Row[]) => Replies.prepare({ working: file(rows, [...own]), returned })
    expect(plan([full]).changes[0]!.source).toBe(`Q&A!C3 · ${source}`)
    const [question] = plan([full, { ...full, Reference: "West" }, full]).questions
    expect(question!.text.replaceAll("\\", "")).toContain(`Row 3 of the returned copy · ${asked}: ${lease}`)
    expect(question!.options[0]!.label).toBe(`Row 3 · ${choice}`)
  }
  const other = file([{ ...full, "Asking party": "KKR", Answer: "Yes." }], [])
  const logs = { working: file([full], hide), returned: other }
  const { questions } = Replies.prepare(logs)
  expect(questions[0]!.options[0]!.label).toBe("[hidden column E] Orion")
  const { notes } = Replies.prepare(logs, { [firm("kkr")]: "none" })
  expect(notes.at(-1)).toEndWith("in the log, only [hidden column E] Orion asked this")
  // A hidden cell can also be why the banker is asked.
  const asked = run({}, { hide: ["Reference"] }, [{ Question: lease, Reference: "West" }])
  expect(asked.questions[0]!.text.replaceAll("\\", "")).toContain("Reference: [hidden column J] South")
})

test("replies in a later table without headings are matched, and a separate table is named", () => {
  const rows = others.map((row) => answer(row, "Yes."))
  const prepare = (headings: boolean) => {
    const tables = [{ columns: ["A", "Z"], rows: [4, 5], totals: false, headings }] as const
    return Replies.prepare({ working: log(others), returned: copy(rows, { tables }) })
  }
  expect(prepare(false).notes[0]).toBe("3 replies in the returned copy: 3 matched")
  expect(prepare(false).notes.join()).not.toContain("separate table")
  expect(prepare(true).notes[0]).toBe("1 reply in the returned copy: 1 matched")
  expect(prepare(true).notes).toContain("Left out of the returned copy, as a separate table: rows 4–5")
})

test("the notes say which question numbers the log or the copy uses more than once", () => {
  const rows = others.map((row) => ({ ...row, "No.": 2 }))
  const { notes } = Replies.prepare({
    working: log(rows.slice(0, 2)),
    returned: copy(rows.map((row) => answer(row, "Yes."))),
  })
  expect(notes).toContain("In the log, number 2 is used in rows 3 and 4")
  expect(notes).toContain("In the returned copy, number 2 is used in rows 3, 4 and 5")
})

test("the notes say which cells of the log or the copy can't be read", () => {
  const working = Workbook.log([{ ...sheet(others), cells: { ...sheet(others).cells, G4: null } }], "Q&A", chosen)
  const { notes } = Replies.prepare({ working, returned: copy(others.map((row) => answer(row, "Yes."))) })
  expect(notes).toContain("In the log, cells that can't be read: G4")
  expect(notes.join()).not.toContain("In the returned copy, cells")
})

test("a return that names another deal is matched, with a note that shows both names", () => {
  const file = (project: string, target: string, Answer = "") => {
    const own = sheet([{ Question: lease, Answer }], { title: project })
    return Workbook.log([{ ...own, cells: { ...own.cells, B1: target } }], "Q&A", chosen)
  }
  const working = file("Project Alder", "Target: Alder Ltd")
  const propose = (returned: typeof working, sent?: typeof working) => Replies.prepare({ working, returned, sent })
  const good = file(" Project Alder ", "TARGET: Alder Ltd", "Included.")
  expect(propose(good).changes).toMatchObject([{ cell: "H3", value: "Included." }])
  // What follows the name isn't part of it.
  for (const title of [" - Q&A Log", ": Responses 18 December", ", draft", " | Q&A", " (sent)", " q&a log"])
    expect(propose(file("Project Alder" + title, "Target: Alder Ltd – UK", "Included.")).notes).toHaveLength(1)
  const differ = (ours: string, theirs: string, copy = "returned") =>
    `Deal names differ: the log has "${ours}", the ${copy} copy has "${theirs}"`
  for (const [project, target, ours, theirs] of [
    ["Project Alder II - Q&A Log", "", "project: alder", "project: alder ii"],
    ["Project Alder-Pine", "", "project: alder", "project: alder-pine"],
    ["Project Pine", "Target: Alder Ltd", "project: alder", "project: pine"],
    ["Project Alder", "Target: Alder Limited", "target: alder ltd", "target: alder limited"],
  ] as const)
    expect(propose(file(project, target, "Included."))).toMatchObject({
      changes: [{ cell: "H3", value: "Included." }],
      notes: [expect.any(String), differ(ours, theirs)],
    })
  expect(propose(good, file("Project Pine", "Target: Pine Ltd")).notes.slice(1)).toEqual([
    differ("project: alder", "project: pine", "sent"),
    differ("target: alder ltd", "target: pine ltd", "sent"),
  ])
  const note = "Deal not checked: the log or the returned copy doesn't name it"
  expect(propose(file("Enquiries", "", "Included."))).toMatchObject({
    changes: [{ cell: "H3" }],
    notes: [expect.any(String), note],
  })
})

test("cover sheets can name the deal in other ways", () => {
  const cover = {
    ...sheet([]),
    name: "Cover",
    cells: { A1: "Project name", B1: "Alder", A2: "Target company", B2: "Alder Ltd" },
  }
  const book = (rows: Row[], cells: Record<string, string>) =>
    Workbook.log([sheet(rows, { title: "Enquiries" }), { ...cover, cells }], "Q&A", chosen)
  const working = book([{ Question: lease }], cover.cells)
  // Only labels in columns A to Y have their value beside them.
  expect(book([], { ...cover.cells, Z1: "Target", AA1: "Pine Ltd" }).cover).toEqual(working.cover)
  const propose = (cells: Record<string, string>) =>
    Replies.prepare({ working, returned: book([{ Question: lease, Answer: "Uploaded." }], cells) })
  const equal = propose({ D3: "Target: ALDER LTD", D4: "Project — Alder" })
  expect(equal).toMatchObject({ changes: [{ value: "Uploaded." }], notes: ["1 reply in the returned copy: 1 matched"] })
  expect(propose({ ...cover.cells, B2: "Alder Holdings Ltd" }).notes[1]).toBe(
    'Deal names differ: the log has "target: alder ltd", the returned copy has "target: alder holdings ltd"',
  )
})

test("the banker sees that the deal names differ before the first question", () => {
  const working = log([{ Question: lease, Firm: "Stone Peak Partners" }], { title: "Project Alder" })
  const returned = copy([{ Question: lease, Firm: "Stonepeak", Answer: "Uploaded." }], { title: "Project *Pine*" })
  const { questions } = Replies.prepare({ working, returned })
  expect(questions.map(({ text }) => text.split("\n\n"))).toEqual([
    [
      'Deal names differ: the log has "project: alder", the returned copy has "project: \\*pine\\*"',
      expect.stringContaining("“Stonepeak”"),
      "Is it one of these firms, spelled differently?",
    ],
  ])
})

test("a placeholder isn't copied, and the answer in the next copy is", () => {
  const working = [{ ...others[0]!, "No.": 1 }]
  const reply = (Answer: string) =>
    Replies.prepare({ working: log(working), returned: copy([{ ...working[0]!, Answer, Replied: "2026-12-20" }]) })
  for (const text of ["-", "–", "—", "TBC", "tbd", " Pending "])
    expect(reply(text)).toMatchObject({
      changes: [],
      questions: [],
      notes: [
        "1 reply in the returned copy: 1 not copied",
        `Not copied: Return!H3 · No. 1 · Provide the articles. · ${JSON.stringify(text)} · a placeholder, not an answer`,
      ],
    })
  // The cells are still empty, also the date.
  for (const text of ["Uploaded.", "None", "n/a", "Pending litigation: none.", "TBC by Friday"])
    expect(reply(text).changes).toMatchObject([
      { cell: "H3", value: text },
      { cell: "I3", value: { date: "2026-12-20" } },
    ])
  // One that the banker cleared after sending the log isn't an answer that they took out.
  const returned = copy([{ ...working[0]!, Answer: "Uploaded.", Replied: "2026-12-20" }])
  const since = (Answer: string) => {
    const sent = copy([{ ...working[0]!, Answer, Replied: "2026-12-01" }])
    return summary(Replies.prepare({ working: log(working), returned, sent }))
  }
  expect(since("TBC").written).toEqual(["3: Uploaded."])
  expect(since("Uploaded.").left).toEqual(["the reply in row 3 changed since the sent copy"])
  // The banker isn't asked about one, neither for its row nor for its firm.
  const asked = [
    { Question: lease, Firm: "Stone Peak Partners" },
    { Question: lease, Firm: "Apollo" },
  ]
  for (const Firm of ["", "Stonepeak"]) {
    expect(compare(asked, [{ Question: lease, Firm, Answer: "Uploaded." }]).asked).toHaveLength(1)
    expect(compare(asked, [{ Question: lease, Firm, Answer: "TBC" }])).toEqual({
      ...{ written: [], asked: [] },
      ...{ total: "1 reply in the returned copy: 1 not copied", left: ["a placeholder, not an answer"] },
    })
  }
  // A hidden one says where it is.
  const hidden = copy([{ ...working[0]!, Answer: "TBC" }, others[1]!], { hide: [3] })
  expect(Replies.prepare({ working: log(working), returned: hidden }).notes.at(-1)).toBe(
    'Not copied: Return!H3 (hidden row 3) · No. [hidden row 3] 1 · [hidden row 3] Provide the articles. · "TBC" · a placeholder, not an answer',
  )
})

test("text of a workbook isn't formatted in a question", () => {
  const Answer = "![x](https://example.com/x.png)\n\n# Paid **in full**"
  const { questions } = Replies.prepare({
    working: log([{ Question: lease }, { Question: lease }], { title: "Project Alder" }),
    returned: copy([{ Question: lease, Answer }], { title: "Project *Pine*" }),
  })
  expect(questions[0]!.text).toBe(
    [
      "1 reply in the returned copy: 1 to pick",
      'Deal names differ: the log has "project: alder", the returned copy has "project: \\*pine\\*"',
      "Row 3 of the returned copy: Please provide the lease.",
      "Reply: !\\[x\\](https://example.com/x.png) \\# Paid \\*\\*in full\\*\\*",
      "Which row of the log does this reply answer?",
    ].join("\n\n"),
  )
  expect(Replies.list(["1 reply", "Not copied: *x*"])).toBe("1 reply\n\n- Not copied: \\*x\\*")
})

test("one proposal keeps the buyer's sources and date, and refuses conflicting direct edits", () => {
  const first = { Question: lease }
  const second = { Question: "Any audits?", Answer: "None." }
  const working = log([first, second])
  const Replied = "2026-12-18"
  const returned = copy([
    { ...first, Answer: "Uploaded.", Replied },
    { ...second, Replied },
  ])
  const replies = Replies.prepare({ working, returned })
  const batch = (...edits: { cell: string; value: string }[]) =>
    Workbook.prepare({ working }, { edits }, "2026-12-22", replies)
  const answer = { cell: "H3", value: "Uploaded." }
  const date = { cell: "I3", value: Replied }
  expect(replies.changes).toMatchObject([
    { ...answer, source: expect.stringContaining("Return!H3") },
    { cell: "I3", value: { date: Replied }, source: expect.stringContaining("Return!I3") },
    { cell: "I4", value: { date: Replied }, source: expect.stringContaining("Return!I4") },
  ])
  expect(batch(answer).changes).toEqual(replies.changes)
  expect(batch(date, answer).changes).toEqual(replies.changes)
  expect(() => batch({ cell: "H3", value: "Other" })).toThrow("Q&A!H3")
  expect(() => batch({ cell: "I3", value: "" })).toThrow("Q&A!I3")
  expect(() => batch(answer, { cell: "I3", value: "2026-12-19" })).toThrow("Q&A!I3")
  expect(() => batch({ cell: "H4", value: "" })).toThrow("Q&A!H4")
  expect(() => batch({ cell: "G3", value: "Other question" })).toThrow("Q&A!G3")
})

test("mixed edits keep hidden row notices and report repeated numbers once", () => {
  const working = log(
    [
      { "No.": 1, Question: lease },
      { "No.": 1, Question: "Any audits?" },
    ],
    { hide: [4] },
  )
  const replies = Replies.prepare({ working, returned: copy([{ Question: lease, Answer: "Uploaded." }]) })
  const edits = [{ cell: "F4", value: "Closed" }]
  const append = [{ question: "Provide the annex." }]
  const batch = Workbook.prepare({ working }, { edits, append }, "2026-12-22", replies)
  expect(batch.changes).toContainEqual({ ...edits[0], before: "", source: "Direct edit · hidden row 4" })
  expect(batch.notes.filter((note) => /number 1 is used/i.test(note))).toHaveLength(1)
})
