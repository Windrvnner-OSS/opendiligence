export * as Replies from "./replies.js"

import { Hash } from "@opencode/util/hash"
import { Workbook } from "./log.js"
import { Template } from "./template.js"

type Log = ReturnType<typeof Workbook.log>
type Change = ReturnType<typeof Workbook.prepare>["changes"][number]
// One question of a file: its words, its value and cell in each column that identifies it, and the questions above and
// below it, with whether the file has those only once.
type Entry = {
  row: number
  words: string
  each: Set<string>
  values: Record<string, string>
  at: Record<string, string>
  beside: { words: string; once: boolean }[]
}
// A question of the returned copy, as that copy and the sent one have it.
type Asked = { row: number; reply: string; sides: Entry[] }
type Pair = readonly [Asked, Entry]

// "TBC" or "n/a" says nothing.
const known = (text: string) => Workbook.normalize(text).replace(/^(n\/?a|tb[acd]|none|[^\p{L}\p{N}]+)$/u, "")
// Punctuation doesn't make another question.
const words = (text: string) =>
  Workbook.normalize(text)
    .match(/[\p{L}\p{M}\p{N}]+/gu)
    ?.join(" ") ?? ""
const squeeze = (name: string) => words(known(name)).replaceAll(" ", "")
// Only spaces look blank in Excel.
const content = ({ sheet }: Log, cell = "") => `${sheet.cells[cell] ?? sheet.hidden[cell] ?? ""}`.replace(/^\s+$/, "")
// The other side still owes the answer. "None" and "n/a" aren't here, because they can be the answer.
const placeholders = ["-", "–", "—", "tbc", "tbd", "pending"]
const owed = (reply: string) => placeholders.includes(Workbook.normalize(reply))

const headings = (log: Log) =>
  Object.entries({ ...log.sheet.cells, ...log.sheet.hidden }).flatMap(([cell, value]) => {
    const { col, row } = Workbook.split(cell)
    return row === log.header && value !== null ? [{ col, name: Workbook.normalize(`${value}`) }] : []
  })
// The columns that identify a question, by the log's headings, and where the file has them. The answer, its date and
// the status change with the reply, so they don't. Nor does a number that a formula counts, such as days open.
function identifying(working: Log, file: Log) {
  const meaning = (name: string) => (["firm", "bidder"].includes(name) ? "party" : Workbook.aliases.get(name))
  const { cells, formulas } = working.sheet
  const counted = new Set(
    formulas.flat().flatMap((cell) => (typeof cells[cell] === "string" ? [] : [Workbook.split(cell).col])),
  )
  const theirs = headings(file)
  const rows = working.all.asked(working.header)
  return headings(working).flatMap(({ col, name }) => {
    // The banker can have left out the column with the firms.
    const party = !working.all.columns.party && meaning(name) === "party" ? "party" : undefined
    const field = Workbook.fields.find((key) => working.all.columns[key] === col) ?? party
    if (["question", "answer", "date", "status"].includes(field ?? meaning(name)!)) return []
    // A second column with plain numbers, such as "#" beside an ID, changes with the list.
    const running = () => meaning(name) === "number" && rows.every((row) => /^\d*$/.test(content(working, col + row)))
    if (!field && (counted.has(col) || running())) return []
    const same = theirs.filter((heading) => heading.name === name)
    const [found, other] = same.length ? same : theirs.filter((heading) => field && meaning(heading.name) === field)
    const at = (field && file.all.columns[field]) ?? (other ? undefined : found?.col)
    return at ? [{ key: field ?? `other: ${name}`, heading: name, col: at }] : []
  })
}

function read(working: Log, file: Log, firm: (name: string) => string): Entry[] {
  const columns = identifying(working, file)
  const rows = file.all.asked(file.header)
  const formulas = new Set(file.sheet.formulas.flat())
  // A merged area only has a value in its first cell.
  const merged = new Map(
    file.sheet.merged.flatMap(([first, last]) => {
      const { col, row } = Workbook.split(first)
      // An area can go down to the end of the sheet.
      const end = Math.min(Workbook.split(last).row, rows.at(-1) ?? 0)
      return Array.from({ length: end - row + 1 }, (_, i) => [col + (row + i), first])
    }),
  )
  const place = (cell: string) => merged.get(cell) ?? cell
  const asked = rows.map((row) => words(file.all.get("question", row)))
  const times = Map.groupBy(asked, (text) => text)
  return rows.map((row, i) => {
    const own = (["question", "answer", "date"] as const).map((key) => [key, file.all.columns[key]] as const)
    return {
      row,
      words: asked[i]!,
      each: new Set(asked[i]!.split(" ")),
      values: Object.fromEntries(
        columns.map(({ key, col }) => {
          const cell = place(col + row)
          // A formula numbers the rows by their place, so it doesn't tell them apart.
          const text = key === "number" && formulas.has(cell) ? "" : content(file, cell)
          return [key, key === "party" ? firm(squeeze(text)) : known(text)]
        }),
      ),
      at: Object.fromEntries(
        [...columns.map(({ key, col }) => [key, col] as const), ...own].flatMap(([key, col]) =>
          col ? [[key, place(col + row)]] : [],
        ),
      ),
      // The order of two equal questions says nothing.
      beside: [
        asked.findLast((text, at) => at < i && text !== asked[i]),
        asked.find((text, at) => at > i && text !== asked[i]),
      ].map((text = "") => ({ words: text, once: times.get(text)?.length === 1 })),
    }
  })
}

// The other side often fills in or completes a reference: "VDR/4.2.1 Leases.pdf" completes "4.2 Leases", but "4.21
// Leases" and "1.4.2 Leases" don't.
function completes(a: string, b: string) {
  const [one, two] = [a, b].map((text) => text.match(/([\p{L}\p{N}.]|(?<=\p{N})[-_](?=\p{N}))+/gu) ?? [])
  const starts = (part: string, other = "") =>
    other.startsWith(part) && !/^[\p{L}\p{N}]{2}/u.test(other.slice(part.length - 1))
  const within = (short: string[], long: string[]) =>
    long.some((_, at) => short.every((part, i) => starts(part, long[at + i])))
  return within(one!, two!) || within(two!, one!)
}

// 2 is the same value, 1 a completed one, 0 says nothing and -1 is another one.
function compare(key: string, a = "", b = "") {
  if (!a || !b) return 0
  if (a === b) return 2
  // A date in another format can be the same one.
  if (Workbook.isExact(a) !== Workbook.isExact(b)) return 0
  return key === "reference" && completes(a, b) ? 1 : -1
}
// A question that was added or left out can bring another one next to it, so the one above and the one below must agree.
// One that the file has twice only shows a difference.
const beside = (a: Entry, b: Entry) =>
  a.beside.every((one, i) => one.words === b.beside[i]!.words) &&
  a.beside.some((one, i) => one.once && b.beside[i]!.once)
    ? 2
    : 0

// Either copy can show that it is the same question. Otherwise, a difference in one of them counts.
function seen([{ sides }, entry]: Pair, key: string) {
  const states = sides.map((side) =>
    key === "beside" ? beside(side, entry) : compare(key, side.values[key], entry.values[key]),
  )
  return Math.max(...states) || Math.min(...states)
}
// Our side can reword a question after sending it, so one with other words can be the same if enough else agrees.
function similar(pair: Pair, agrees: (key: string) => boolean) {
  const compared = reworded(...pair)
  if (compared.some(({ all }) => all)) return true
  return ["reference", "number", "beside"].filter(agrees).length > (compared.some(({ half }) => half) ? 0 : 1)
}

const details = ["reference", "raised", "number", "beside"]

// Finds the row of the log for each question of a copy. A returned copy is `derived` from the sent one.
function match(asked: Asked[], entries: Entry[], derived = false) {
  // Another firm's question is never the same one.
  const possible = ([{ sides }, entry]: Pair) =>
    sides.every((side) => compare("party", side.values.party, entry.values.party) >= 0)
  const listed = Map.groupBy(entries, (entry) => entry.words)
  const equal = new Map(
    asked.map((item) => {
      const own = new Set(item.sides.flatMap((side) => listed.get(side.words) ?? []))
      return [item, [...own].filter((entry) => possible([item, entry]))]
    }),
  )
  const same = ([item, entry]: Pair) => equal.get(item)!.includes(entry)
  const claimed = Map.groupBy([...equal.values()].flat(), (entry) => entry)
  const once = [...equal].flatMap(([item, [entry, other]]) =>
    entry && !other && claimed.get(entry)!.length === 1 ? [[item, entry] as const] : [],
  )

  const columns = Object.keys(entries[0]?.values ?? {})
  // The questions that are in both files once show what the other side, or a change of the list, rewrote.
  const moved = once.filter((pair) => seen(pair, "number") < 0)
  const lastKept = Math.max(0, ...once.filter((pair) => seen(pair, "number") > 0).map(([, { row }]) => row))
  // Another question's number that changed shows that they can't be compared. A row that was added or deleted also moves
  // the numbers below it, so the number of a repeated question only counts if one below it stayed the same.
  const numbered = ([item, entry]: Pair) =>
    moved.every(([other]) => other === item) &&
    (derived || (equal.get(item)!.length < 2 && (claimed.get(entry)?.length ?? 0) < 2) || entry.row < lastKept)
  // The other side can rewrite a column with its replies, such as one for comments. If the sent copy has the other
  // value too, our side changed it.
  const replied = once.filter(([item]) => item.reply && item.sides.length < 2)
  const rewritten = columns.filter(
    (key) =>
      key !== "number" &&
      [once, ...(["raised", "category"].includes(key) ? [] : [replied])].some((pairs) => {
        const states = pairs.map((pair) => seen(pair, key)).filter((state) => state !== 0)
        const others = states.filter((state) => state < 0).length
        return others > Math.max(key.startsWith("other") ? 1 : 2, states.length / 2)
      }),
  )
  const references = new Set(entries.map((entry) => entry.values.reference).filter(Boolean))
  const evidence = (pair: Pair, key: string) => {
    if (key === "words") return same(pair) ? 2 : 0
    if (key === "number" && !numbered(pair)) return 0
    const state = Math.max(seen(pair, key), rewritten.includes(key) ? 0 : -1)
    // A completed reference says as much as the same one, unless another row has exactly that one.
    return state === 1 && !pair[0].sides.some((side) => references.has(side.values.reference)) ? 2 : state
  }
  const shown = (pair: Pair, keys: string[]) => keys.filter((key) => evidence(pair, key) > 0).length
  // The columns that say it is another question. A priority can change.
  const against = (...pair: Pair) =>
    columns.filter((key) => {
      const counts = key === "number" ? !moved.length : key !== "priority" && !rewritten.includes(key)
      return counts && seen(pair, key) < 0
    })

  const likely = new Map(
    [...equal].map(([item, own]) => [
      item,
      [
        ...own,
        ...entries.filter((entry) => {
          const pair = [item, entry] as const
          return !claimed.has(entry) && possible(pair) && similar(pair, (key) => evidence(pair, key) > 0)
        }),
      ],
    ]),
  )
  // Another reference or date can mean that the question was replaced by one with the same words.
  const clear = (pair: Pair) => {
    if (same(pair) && derived) return true
    if (against(...pair).length) return false
    if (same(pair)) return true
    return reworded(...pair).some(({ all, half, named }) => half && shown(pair, details) > (all ? 1 : 3) && !named())
  }

  // One row fits better than another one if something says so and nothing says otherwise.
  const every = ["words", ...columns, "beside"]
  const over = (a: Pair, b: Pair) => {
    const better = every.map((key) => evidence(a, key) - evidence(b, key))
    // The questions beside it don't outweigh a number that stayed the same.
    const placed = better.every((by, i) => by <= 0 || every[i] === "beside")
    if (placed && seen(a, "number") < 0 && seen(b, "number") > 0) return false
    return better.some((by) => by > 0) && better.every((by) => by >= 0)
  }
  // Pairs the questions that fit each other better than any other one, then does so again with what is left.
  const pairs = new Map<Asked, Entry>()
  const taken = new Set<Entry>()
  const left = (item: Asked) => likely.get(item)!.filter((entry) => !taken.has(entry))
  const rivals = Map.groupBy(
    asked.flatMap((item) => left(item).map((entry) => [item, entry] as const)),
    ([, entry]) => entry,
  )
  const next = () =>
    asked
      .filter((item) => !pairs.has(item))
      .flatMap((item) => {
        const choices = left(item).map((entry) => [item, entry] as const)
        return choices.filter((pair) => choices.every((other) => other === pair || over(pair, other)))
      })
      .filter(
        (pair) =>
          clear(pair) &&
          rivals.get(pair[1])!.every((rival) => rival[0] === pair[0] || pairs.has(rival[0]) || over(pair, rival)),
      )
  for (let found = next(); found.length; found = next())
    for (const [item, entry] of found) {
      pairs.set(item, entry)
      taken.add(entry)
    }

  const total = (pair: Pair) => every.reduce((sum, key) => sum + evidence(pair, key), 0)
  return {
    pairs,
    possible,
    against,
    rewritten,
    left,
    likelier: (item: Asked) => (a: Entry, b: Entry) => total([item, b]) - total([item, a]),
  }
}

// Whether a question has half of the words of another one, or all of them. A number or a single letter among the others,
// such as "Site B", names something else.
const reworded = ({ sides }: Asked, { each: theirs }: Entry) =>
  sides.map(({ each: ours }) => {
    const both = ours.intersection(theirs).size
    return {
      all: both === Math.min(ours.size, theirs.size),
      half: both * 2 >= Math.max(ours.size, theirs.size),
      named: () => [...ours.symmetricDifference(theirs)].some((word) => /\p{N}|^\p{L}$/u.test(word)),
    }
  })

// Text from a workbook, as one line that the prompt doesn't format.
const literal = (text: string) =>
  text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>#~|$&]/g, "\\$&")
const shown = (log: Log, cell = "") => (content(log, cell) ? Workbook.marked(log.sheet, cell) : "")

function deals(working: Log, copies: Record<string, Log | undefined>) {
  return Object.entries(copies).flatMap(([name, copy]) => {
    if (!copy) return []
    const named = ["project", "target"]
      .map((kind) => [working, copy].map((log) => log.cover.filter((deal) => deal.startsWith(kind))))
      .filter(([ours, theirs]) => ours!.length && theirs!.length)
    if (!named.length) return [{ note: `Deal not checked: the log or the ${name} copy doesn't name it`, differ: false }]
    // The same deal can be written two ways, such as Alder Ltd and Alder Limited, so the banker decides.
    return named
      .filter(([ours, theirs]) => !ours!.some((deal) => theirs!.includes(deal)))
      .map(([ours, theirs]) => ({
        note: `Deal names differ: the log has "${ours!.join(", ")}", the ${name} copy has "${theirs!.join(", ")}"`,
        differ: true,
      }))
  })
}

// The prompt doesn't take an empty answer.
const none = "none"
const kinds = ["matched", "to pick", "already in the log", "not copied", "with no row in the log"] as const
type Outcome = { kind: (typeof kinds)[number]; changes?: Change[]; note?: string; question?: Question }
export type Question = { key: string; text: string; options: { value: string; label: string; description?: string }[] }

// Matches every reply of a returned copy with its row in the log. `picked` has the banker's answers to the questions
// that this asked before, by their key.
export function prepare(
  { working, returned, sent }: { working: Log; returned: Log; sent?: Log },
  picked: Record<string, string> = {},
) {
  const { sheet, header } = working
  if (!sheet.editable) throw new Error(Workbook.locked)
  if (!working.columns.answer)
    throw new Error(
      "This log has no Answer column, so it can't take replies. Inspect the log without the return, add the heading, save, then compare again.",
    )
  const checked = deals(working, { returned, sent })
  // A copy of another deal can have questions for the banker too, so its names are above the first one.
  const differ = checked.filter(({ differ }) => differ).map(({ note }) => literal(note))
  const below = (lines: string[], questions: Question[]) =>
    questions.map((question, i) => (i ? question : { ...question, text: [...lines, question.text].join("\n\n") }))
  const about = (name: string) => `firm ${Hash.sha256(name).slice(0, 16)}`
  const firm = (name: string): string => {
    const other = picked[about(name)] ?? none
    return other === none ? name : firm(other)
  }
  const entries = read(working, working, firm)
  const theirs = read(working, returned, firm)
  const originals = sent ? read(working, sent, firm) : []
  const copied = theirs.map((side) => {
    const reply = content(returned, side.at.answer)
    return { row: side.row, reply: owed(reply) ? "" : reply, sides: [side] }
  })
  const before = match(copied, originals, true).pairs
  const asked = copied.map((item): Asked => {
    const original = before.get(item)
    return { ...item, sides: original ? [...item.sides, original] : item.sides }
  })
  const answered = asked.filter(({ reply }) => reply)
  const own = { header, own: Object.values(working.columns).map((col) => col + header), asked: [], append: 0 }

  const parties = Map.groupBy(entries, (entry) => entry.values.party ?? "")
  parties.delete("")
  const label = (names: string[]) => names.find(Boolean)
  // A firm that the log doesn't have can be one of its firms with another spelling, and so can two names in it of which
  // one has the other. Only the banker knows, and no two names are asked twice. "Bidder 1" isn't "Bidder 2" or "Bidder 10".
  const unknown = Map.groupBy(answered, ({ sides }) => sides.find((side) => side.values.party)?.values.party ?? "")
  const offered = new Set<string>()
  const firms = [...unknown].flatMap(([name, items]): Question[] => {
    if (!name || about(name) in picked) return []
    const listed = parties.get(name)
    const lost = items.filter(({ sides }) => !listed?.some((entry) => sides.some((side) => side.words === entry.words)))
    const options = [...parties].flatMap(([other, rows]) => {
      if (other === name || offered.has(other) || about(other) in picked) return []
      const [one, two] = [name, other].map((text) => text.match(/\d+/g)?.join())
      if (one && two && one !== two) return []
      if (listed && !other.includes(name) && !name.includes(other)) return []
      const alike = rows.filter((entry) =>
        lost.some((item) => similar([item, entry], (key) => seen([item, entry], key) > 0)),
      ).length
      return alike ? [{ alike, value: other, label: label(rows.map((entry) => shown(working, entry.at.party)))! }] : []
    })
    if (!options.length) return []
    offered.add(name)
    const theirs = label(
      items.flatMap(({ sides }) => sides.map((side, i) => shown(i ? sent! : returned, side.at.party))),
    )
    return [
      {
        key: about(name),
        text: `The returned copy has questions from “${literal(theirs!)}” that the log doesn't have from it. Others asked the same or similar ones.\n\nIs it one of these firms, spelled differently?`,
        options: [
          ...options.toSorted((a, b) => b.alike - a.alike).map(({ value, label }) => ({ value, label })),
          { value: none, label: "No, it is another firm" },
        ],
      },
    ]
  })
  if (firms.length) return { ...own, questions: below(differ, firms), changes: [], notes: [] }

  // With one firm, a copy without that column is usual. But one with an unknown heading can be for another firm.
  const names = headings(working).map(({ name }) => name)
  const several = parties.size > 1 || (parties.size && headings(returned).some(({ name }) => !names.includes(name)))
  const firmless =
    several && answered.length && answered.every(({ sides }) => sides.every((side) => !side.values.party))
      ? ["The returned copy has no clear column with the firms, so they weren't compared"]
      : []
  const { pairs, possible, against, rewritten, left, likelier } = match(asked, entries)
  const open = answered.filter((item) => !pairs.has(item))
  const picks = Object.entries(picked).flatMap(([key, value]) => (key.startsWith("row ") ? [value] : []))
  const formulas = new Set(sheet.formulas.flat())
  const writable = (cell: string) =>
    cell &&
    sheet.cells[cell] !== null &&
    sheet.hidden[cell] !== null &&
    !formulas.has(cell) &&
    !Workbook.isMerged(sheet, cell)
  const headed = (key: string) => {
    const column = entries[0]?.at[key]?.replace(/\d+$/, "")
    const field = Workbook.fields.find((field) => field === key)
    return `${sheet.cells[column + `${header}`] ?? (field ? Template.columns[field] : "hidden column")}`
      .trim()
      .replace(/\s+/g, " ")
  }

  // One of several rows with a merged answer can be hidden.
  const place = (row: number, cell: string) => {
    const hidden =
      Workbook.hiddenAt(returned.sheet, cell) || (Workbook.isHidden(returned.sheet, row) && `hidden row ${row}`)
    return `${returned.sheet.name}!${cell}${hidden ? ` (${hidden})` : ""}`
  }
  // The cells to write, or a short reason to leave the reply out.
  const write = ({ row: from, reply, sides }: Asked, entry: Entry): Change[] | string => {
    const [side, original] = sides
    const to = entry.row
    const recorded = content(working, entry.at.answer)
    const [answer, dated] = [working.at("answer", to), working.at("date", to)]
    const date = content(returned, side!.at.date).trim()
    const usable = Workbook.isExact(date) && writable(dated)
    const recordedDate = content(working, dated)
    if (recorded === reply && (!usable || recordedDate === date)) return []
    if (recorded && recorded !== reply) return `row ${to} has another answer`
    const changed = (["answer", "date"] as const).some((key) => {
      const text = original && sent!.all.get(key, original.row)
      return text && text !== working.all.get(key, to)
    })
    if (changed && !owed(sent!.all.get("answer", original!.row)))
      return `the reply in row ${to} changed since the sent copy`
    if (!recorded && !writable(answer)) return Workbook.errorAt(sheet, answer) || `${answer} is merged or a formula`
    if (usable && recordedDate && recordedDate !== date) return `row ${to} has another date`
    const [ours, their] = [shown.bind(null, working), shown.bind(null, returned)]
    const [asked, listed] = [content(returned, side!.at.number), content(working, entry.at.number)]
    const numbers = [asked !== listed && their(side!.at.number), ours(entry.at.number) || their(side!.at.number)]
      .filter(Boolean)
      .filter((number, i, all) => all.indexOf(number) === i)
    // Where the copy says something else than the log.
    const differs = (key: string, name: string, own = "", theirs = `their ${name}`) => {
      const [text, other] = [ours(entry.at[key]), side!.at[key] ? their(side!.at[key]) : undefined]
      const cleared = key === "reference" && other === "" && text
      const same =
        !other ||
        Workbook.normalize(content(returned, side!.at[key])) === Workbook.normalize(content(working, entry.at[key]))
      return same && !cleared ? [own + text] : [own + text, `${theirs}: ${cleared ? "none" : JSON.stringify(other)}`]
    }
    const others = Object.keys(entry.values).filter(
      (key) =>
        !["party", "reference", "number"].includes(key) && compare(key, side!.values[key], entry.values[key]) < 0,
    )
    const source = (key: "answer" | "date", note?: string | false) =>
      [
        place(from, side!.at[key]!),
        Workbook.isHidden(sheet, to) && `hidden row ${to} of the log`,
        numbers.length && `No. ${numbers.join(" → ")}`,
        ...differs("party", "firm"),
        ...differs("question", "wording"),
        ...differs("reference", "reference"),
        ...others.flatMap((key) => differs(key, headed(key), `${headed(key)}: `, "theirs")),
        note,
      ]
        .filter(Boolean)
        .join(" · ")
    const omitted = date && !usable && `date "${date}" left out`
    // A cell that looks blank can have spaces, and the Excel helper checks what was there.
    const before = (cell: string) => sheet.cells[cell] ?? sheet.hidden[cell] ?? ""
    return [
      ...(recorded ? [] : [{ cell: answer, value: reply, before: before(answer), source: source("answer", omitted) }]),
      ...(usable && !recordedDate
        ? [{ cell: dated, value: { date }, before: before(dated), source: source("date") }]
        : []),
    ]
  }

  const named = (log: Log, { at }: Entry) => {
    const number = shown(log, at.number)
    return [number && `No. ${number}`, shown(log, at.party)]
  }
  const leave = (
    [row, cell]: readonly [number, string],
    kind: "not copied" | "with no row in the log",
    about: (string | false)[],
  ): Outcome => ({ kind, note: `Not copied: ${[place(row, cell), ...about].filter(Boolean).join(" · ")}` })
  const outcome = (item: Asked): Outcome => {
    const { row, reply, sides } = item
    const [side] = sides
    const listed = (kind: "not copied" | "with no row in the log", reason: string) =>
      leave([row, side!.at.answer!], kind, [
        ...named(returned, side!),
        shown(returned, side!.at.question),
        JSON.stringify(reply),
        reason,
      ])
    const result = (cells: Change[] | string): Outcome => {
      if (typeof cells === "string") return listed("not copied", cells)
      return cells.length ? { kind: "matched", changes: cells } : { kind: "already in the log" }
    }
    const pick = picked[`row ${row}`]
    if (pick === none) return listed("with no row in the log", "none of the likely rows was picked")
    if (pick && picks.filter((other) => other === pick).length > 1)
      return listed("not copied", `row ${pick} was picked for more than one reply`)
    const entry = pairs.get(item) ?? entries.find((entry) => `${entry.row}` === pick)
    if (entry) return result(write(item, entry))
    const likely = left(item).toSorted(likelier(item))
    const cells = likely.map((entry) => write(item, entry))
    if (cells.some((cells) => typeof cells !== "string" && cells.length))
      return { kind: "to pick", question: ask(item, likely) }
    const answers = likely.map((entry) => content(working, entry.at.answer))
    const recorded = likely[answers.indexOf(reply)]
    // Another row's reply that isn't in the copy can be the one that changed.
    const settled = likely.every((entry, i) =>
      open.some((other) => other.reply === answers[i] && left(other).includes(entry)),
    )
    if (recorded && (against(item, recorded).length || !settled))
      return listed("not copied", `row ${recorded.row} already has this reply, but can be another question`)
    if (likely.length) return result(recorded ? [] : cells[0]!)
    const twins = entries.filter((entry) => sides.some((side) => side.words === entry.words))
    const taken = twins.find((entry) => possible([item, entry]))
    if (taken) return listed("with no row in the log", `row ${taken.row} fits another question of the copy better`)
    const others = [...new Set(twins.map((entry) => shown(working, entry.at.party)))]
    if (!others.length) return listed("with no row in the log", "the log has no question with these words")
    const list = new Intl.ListFormat("en-GB").format(others)
    return listed("with no row in the log", `in the log, only ${list} asked this`)
  }

  const ask = (item: Asked, likely: Entry[]): Question => {
    const { row, sides } = item
    const side = sides[0]!
    const said = (key: string) => sides.map(({ values }) => values[key]).find(Boolean) ?? ""
    // Only what tells the rows and the reply apart.
    const apart = Object.keys(entries[0]!.values).filter(
      (key) =>
        !["party", "number"].includes(key) &&
        new Set([said(key), ...likely.map(({ values }) => values[key] ?? "")]).size > 1,
    )
    const worded = likely.every((entry) => entry.words === side.words) ? [] : ["question"]
    const rest = (log: Log, entry: Entry, keys: string[], place = "") =>
      keys.flatMap((key) => {
        const text = shown(log, entry.at[key])
        return text ? [`${headed(key)}${place}: ${text}`] : []
      })
    const text = [
      `${[`Row ${row} of the returned copy`, ...named(returned, side)].filter(Boolean).join(" · ")}: ${shown(returned, side.at.question)}`,
      ...rest(returned, side, apart),
      ...sides.slice(1).flatMap((original) =>
        rest(
          sent!,
          original,
          apart.filter((key) => !side.values[key]),
          " in the sent copy",
        ),
      ),
      `Reply: ${shown(returned, side.at.answer)}`,
    ]
    const guess = likely.length > 1 && likelier(item)(likely[0]!, likely[1]!) < 0
    return {
      key: `row ${row}`,
      text: `${text.map(literal).join("\n\n")}\n\nWhich row of the log does this reply answer?${guess ? " The best guess is first." : ""}`,
      options: [
        ...likely.map((entry) => ({
          value: `${entry.row}`,
          label: [
            `Row ${entry.row}`,
            Workbook.isHidden(sheet, entry.row) && "hidden in the log",
            ...named(working, entry),
          ]
            .filter(Boolean)
            .join(" · "),
          description: [
            ...rest(working, entry, [...worded, ...apart]),
            content(working, entry.at.answer) && "Already answered",
          ]
            .filter(Boolean)
            .join(" · "),
        })),
        { value: none, label: "None of these" },
      ],
    }
  }

  const rows = new Set(asked.map(({ row }) => row))
  const counted = new Set(returned.sheet.formulas.flat())
  const outcomes = [
    ...answered.map(outcome),
    ...asked.flatMap(({ row, sides: [side] }) => {
      const cell = side!.at.answer!
      const about = [...named(returned, side!), shown(returned, side!.at.question)]
      const text = content(returned, cell)
      if (owed(text))
        return [leave([row, cell], "not copied", [...about, JSON.stringify(text), "a placeholder, not an answer"])]
      // Such as TRUE, an error or a formula without its result.
      const unread = [returned.sheet.cells[cell], returned.sheet.hidden[cell]].includes(null)
      if (!unread || Workbook.isMerged(returned.sheet, cell)) return []
      return [leave([row, cell], "not copied", [...about, "the answer can't be read"])]
    }),
    ...returned.all
      .filled("answer", returned.header)
      .filter(({ col, row }) => !rows.has(row) && !counted.has(col + row))
      .map(({ col, row }) =>
        leave([row, col + row], "not copied", [
          JSON.stringify(returned.all.get("answer", row)),
          "its row has no question of its own",
        ]),
      ),
  ]
  const counts = kinds.flatMap((kind) => {
    const { length } = outcomes.filter((outcome) => outcome.kind === kind)
    return length ? [`${length} ${kind}`] : []
  })
  const total = `${outcomes.length} ${outcomes.length === 1 ? "reply" : "replies"} in the returned copy${counts.length ? ": " : ""}${counts.join(", ")}`
  const questions = outcomes.flatMap(({ question }) => (question ? [question] : []))
  const compared = [
    { name: "log", log: working, entries },
    { name: "returned copy", log: returned, entries: theirs },
    ...(sent ? [{ name: "sent copy", log: sent, entries: originals }] : []),
  ].flatMap(({ name, log: { sheet }, entries }) => {
    const secret = entries.flatMap(({ at }) => Object.values(at)).filter((cell) => cell in sheet.hidden)
    if (!secret.length) return []
    return [`Hidden cells in the ${name} were compared too: ${Workbook.whereHidden(sheet, secret.map(Workbook.split))}`]
  })
  const twice = [
    { name: "log", log: working },
    { name: "returned copy", log: returned },
  ].flatMap(({ name, log }) => {
    const numbers = Workbook.repeated(log)
    return [
      ...(numbers ? [`In the ${name}, ${numbers}`] : []),
      // Each answer of the copy that can't be read, or has no question, has its own line.
      ...Workbook.unread(log, name === "log").map((cells) => `In the ${name}, ${cells}`),
    ]
  })
  const separate = [
    { name: "log", log: working },
    { name: "returned copy", log: returned },
  ].flatMap(({ name, log }) => {
    const rows = Workbook.leftOut(log)
    return rows ? [`Left out of the ${name}, as a separate table: ${rows}`] : []
  })
  const unread = returned.others.length
    ? [
        `Not compared: the returned copy also has the list ${returned.others.map(Workbook.listName).join(", and the list ")}`,
      ]
    : []
  const others = rewritten.map((key) => `“${headed(key)}” is different in the copy for several replies`)
  return {
    ...own,
    questions: below([total, ...differ], questions),
    changes: outcomes.flatMap(({ changes }) => changes ?? []),
    notes: [
      total,
      ...checked.map(({ note }) => note),
      ...firmless,
      ...twice,
      ...(working.others.length ? [`List: ${Workbook.listName(working)}`] : []),
      ...separate,
      ...unread,
      ...others,
      ...compared,
      ...outcomes.flatMap(({ note }) => note ?? []),
    ],
  }
}

// The notes as a list for the banker, below the counts.
export const list = ([total, ...notes]: readonly string[]) =>
  [literal(total!), notes.map((note) => `- ${literal(note)}`).join("\n")].join("\n\n")
