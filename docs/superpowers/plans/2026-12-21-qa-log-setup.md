# Q&A Log Setup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a banker use their own Q&A log layout (model-matched, banker-confirmed columns saved with the log), see why a sheet can't be used, and set up or create a log from the chat or Settings, starting new logs from a formatted template.

**Architecture:** The Rust workbook helper gains hidden-sheet listing, formula/merged reads, real date writes and column-style inheritance. Core stores a complete column map on the log binding and locates columns by heading text. The sheets endpoint returns reasons and suggestions; a new match endpoint asks the default model. The chat gets `qa_select` plus a create path through the existing inspect/propose/write flow. Desktop Settings replaces the inline sheet picker with a dialog.

**Tech Stack:** TypeScript + Effect (`packages/core`, `packages/schema`, `packages/protocol`, `packages/server`), Rust (`packages/core/workbook`, betteroffice-xlsx at rev `ed0a3cea`), Rust/Rune (`packages/desktop`).

**Spec:** `docs/superpowers/specs/2026-12-21-qa-log-setup-design.md`

## Global Constraints

- Stay behind the existing `workbook_editing` flag. No new flag.
- Experimental endpoints change without aliases. After any Protocol change run `bun run generate` in `packages/client` (needs `rustfmt`). Never edit generated client files.
- Every approval prompt refuses "always", like `qa_write` (`packages/core/src/permission.ts:283, 414`).
- Only the heading row's text is ever sent to a model for matching.
- Template date format: `dd mmm yyyy`. Template headings, exactly and in this order: `Number`, `Date of Question`, `Asking Party / Firm`, `Category`, `Status`, `Priority`, `Question / Request`, `Response Date`, `Answer`, `VDR Reference Folder / referenced file`.
- Reason copy is fixed by the spec: use the exact strings in Task 2.
- A saved log without `columns` behaves exactly as today.
- `packages/desktop`: no tests of any kind, explicit state machines (`enum State` + `step`), files ≤ 800 lines, run `scripts/guardrails.sh` from `packages/desktop`.
- Core tests: read `.opencode/skills/unit-tests` first; run from `packages/core`. Run `bun run check` from the repo root before each commit.
- Commits: `type(scope): summary`, one per task.

## Review Focus

1. A mapped heading renamed or deleted in Excel: reading the log names the missing heading instead of failing generically. Test in Task 2.
2. A heading row repeated lower in the sheet (for printing): both rows are named, nothing is guessed. Test in Task 2.
3. The model answers with junk, a heading not in the row, or one heading for two fields: those fields stay unset, never guessed. Test in Task 5.
4. A log gets set in Settings while a chat select or create proposal waits for approval: the proposal is refused as stale. Test in Task 6.
5. A Number column filled by a formula: numbers are recognized and new rows get plain numbers, never written into formula cells. Tests in Tasks 1 and 7.

---

### Task 1: Workbook helper

**Files:**
- Modify: `packages/core/workbook/src/main.rs`
- Test: `packages/core/workbook/src/tests.rs`

**Interfaces:**
- Produces: `fn catalog(book: &Workbook) -> Result<Value>` (what `inspect` prints). Each sheet entry: `{"name", "editable", "internal", "visibility": "visible" | "hidden" | "veryHidden", "locked": [a1...], "cells": {...}}`. Hidden and very hidden sheets appear with their visibility, `editable: false`, `locked: []`, `cells: {}`.
- Produces: `Change.value` also accepts `{"date": "YYYY-MM-DD"}`.
- Cell reads: a formula cell reads as its cached value (null if none) and is listed in `locked`. A merged area's top-left cell reads as its text; the other merged cells read as null; every merged cell is in `locked`.

- [ ] **Step 1: Write the failing tests**

```rust
#[test]
fn lists_hidden_sheets_without_cells() {
    let sheets = catalog(&source()).unwrap();
    let hidden = sheets.as_array().unwrap().iter().find(|s| s["name"] == "Hidden").unwrap();
    assert_eq!(hidden["visibility"], json!("hidden")); // and "veryHidden" for the "Internal" sheet
    assert_eq!(hidden["editable"], json!(false));
    assert_eq!(hidden["cells"], json!({}));
}

#[test]
fn reads_formula_results_and_merged_heading_text_as_locked() {
    // source(): Log!B1 = A1+1 with cached 2. Add a merge C1:D1 holding "Answer".
    let log = &catalog(&merged_source()).unwrap()[0];
    assert_eq!(log["cells"]["B1"], json!(2.0));
    assert_eq!(log["cells"]["C1"], json!("Answer"));
    assert_eq!(log["cells"]["D1"], json!(null));
    assert_eq!(log["locked"], json!(["B1", "C1", "D1"]));
}

#[test]
fn dates_are_real_dates_in_the_column_format_or_dd_mmm_yyyy() {
    // Plain sheet: {"date":"2026-12-21"} at A2 → number 46377, format "dd mmm yyyy".
    // Column with format "yyyy-mm-dd": same write keeps "yyyy-mm-dd".
}

#[test]
fn new_cells_take_their_column_style_and_frozen_rows_survive() {
    // include_bytes!("../../src/diligence/qa/template.xlsx") once Task 3 adds it;
    // until then build the same column styles and a frozen pane at row 6 in the test.
    // Append F6 {"date":"2026-12-21"} and K6 "Test question" (header 5, append 1).
    // Reopen: F6 = 46377 with "dd mmm yyyy"; K6 style = column K style; pane frozen at row 6.
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/core/workbook && cargo test`
Expected: FAIL (`catalog` not found).

- [ ] **Step 3: Implement**
  - Split `inspect` into `catalog` + print. Hidden sheets come from `catalog.sheets` entries with visibility not `Visible`; the export already leaves them out.
  - Replace the `formula || merge => Null` arm (`main.rs:72`) with the rules above. Keep the date read at `main.rs:76-78`.
  - `literal` takes `{"date"}` → `CellValue::Number` with the serial from the workbook's date system. Add a `SetNumberFormat` step for that cell: the column's number format if it has a date format, else `dd mmm yyyy`.
  - New cells (empty before the write) get their column's style from `sheet.col_styles` (`ColStyle { first, last, xf }`), through the model or `PatchStyle`.
  - Writes into formula, merged or hidden cells stay refused as today.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/core/workbook && cargo test`
Expected: PASS, including the existing tests.

- [ ] **Step 5: Commit**

`feat(core): read formulas, merges and hidden sheets in the workbook helper`

---

### Task 2: Column map, reading by heading text, reasons

**Files:**
- Modify: `packages/schema/src/project.ts`, `packages/core/src/diligence/qa/log.ts`, `packages/core/src/diligence/qa/engine.ts`
- Test: `packages/core/test/diligence/qa-columns.test.ts` (new)

**Interfaces:**
- Produces (schema): `Project.LogField = Schema.Literals(["number","raised","party","category","status","priority","question","date","answer","reference"])` (template order). `Project.Columns` = a struct with all ten keys, each `Schema.NullOr(Schema.NonEmptyString)` (null = "Not in this sheet"). `Log` and `SavedLog` gain `columns: optional(Columns)`.
- Produces (core `Workbook`):
  - `Sheet` gains `visibility: Schema.Literals(["visible", "hidden", "veryHidden"])` and `locked: Schema.Array(Schema.String)`.
  - `fields` and `headers` exported in template order.
  - `log(book, name?, columns?: Project.Columns)`: with `columns`, finds the one row containing every non-null heading text (`normalize` equality) and locates each column by text. Without, today's detection, unchanged.
  - `suggest(sheet) => { header?: number; rows: { row: number; cells: { column: string; text: string }[] }[]; columns: Partial<Record<Field, string | null>> }`. `rows` is the first 20 rows with text. The header is the one row with an exact template `Question / Request` heading; otherwise the first row with at least three text cells. `columns` holds exact template-name matches in that row; a name matched twice is left out.
  - `status(sheet, columns?) => { usable: boolean; reason?: string; unavailable: string[] }`. Replaces `eligible`; update its callers (`packages/core/src/project.ts:91, 416`).
  - `mapOf(log) => Project.Columns`: the complete map of an already-read log.
  - `prepare`'s `add` refuses cells in `sheet.locked` with the same message it gives null cells today.

- [ ] **Step 1: Write the failing tests**

```ts
const columns = { number: "Q #", raised: null, party: null, category: null, status: "Status", priority: null,
  question: "Questions", date: "Date Replied", answer: "Seller Response", reference: "VDR Ref" }
const banker = { name: "Requests", editable: true, internal: false, visibility: "visible" as const, locked: [], cells: {
  A1: "Project Alder", A3: "Q #", B3: "Questions", C3: "Seller Response", D3: "Date Replied", E3: "Status", F3: "VDR Ref",
  A4: 1, B4: "Please provide the schedule.", E4: "Open" } }

test("a saved map locates columns by heading text, also after columns move", () => {
  expect(Workbook.log([banker], "Requests", columns).columns).toMatchObject({ number: "A", question: "B", answer: "C" })
  const moved = { ...banker, cells: { ...banker.cells, B3: "Seller Response", C3: "Questions" } }
  expect(Workbook.log([moved], "Requests", columns).columns).toMatchObject({ question: "C", answer: "B" })
})

test("a renamed mapped heading is named", () => {
  const renamed = { ...banker, cells: { ...banker.cells, C3: "Response" } }
  expect(() => Workbook.log([renamed], "Requests", columns)).toThrow(
    'The "Seller Response" heading is missing. Check the Q&A log columns in Project Settings.')
})

test("two rows with every mapped heading are both named", () => {
  const twice = { ...banker, cells: { ...banker.cells, A9: "Q #", B9: "Questions", C9: "Seller Response",
    D9: "Date Replied", E9: "Status", F9: "VDR Ref" } }
  expect(() => Workbook.log([twice], "Requests", columns)).toThrow("Rows 3 and 9 both contain the Q&A log headings. Remove one.")
})

test("status gives one plain reason per unusable sheet", () => {
  expect(Workbook.status({ ...banker, visibility: "hidden" }).reason).toBe("This sheet is hidden. Unhide it in Excel.")
  // Excel's Unhide menu does not list a very hidden sheet, so that advice would be wrong.
  expect(Workbook.status({ ...banker, visibility: "veryHidden" }).reason).toBe(
    "This sheet is hidden and Excel's Unhide menu doesn't list it. Ask whoever made the workbook to unhide it.")
  expect(Workbook.status({ ...banker, editable: false }).reason).toBe(
    "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel.")
  expect(Workbook.status({ ...banker, cells: { A1: "Notes" } }).reason).toBe(
    "No Question column was found. Choose the heading row and columns.")
  // Exact "Question / Request" headings at rows 2 and 14:
  expect(Workbook.status(twoHeadingRows).reason).toBe("Rows 2 and 14 both look like heading rows. Remove one, or choose the row.")
})

test("status lists unavailable actions", () => {
  expect(Workbook.status(banker, { ...columns, number: null, status: null }).unavailable).toEqual([
    "Adding questions needs Number and Status columns. The model can add them."])
  // Questions at rows 4..12, rows 8 and 12 have blank numbers, the others are whole numbers:
  expect(Workbook.status(mixedNumbers, columns).unavailable).toEqual([
    "Adding questions needs whole numbers in the Number column. Rows 8 and 12 aren't numbered."])
})

test("suggest matches only the template's exact headings", () => {
  const s = Workbook.suggest({ ...banker, cells: { E5: "Number", K5: "Question / Request", M5: "Seller Response" } })
  expect(s.header).toBe(5)
  expect(s.columns).toEqual({ number: "Number", question: "Question / Request" })
})

test("locked cells are never write targets", () => {
  const locked = { ...banker, locked: ["E4"] }
  expect(() => Workbook.prepare({ working: Workbook.log([locked], "Requests", columns) },
    { edits: [{ cell: "E4", value: "Closed" }] })).toThrow()
})
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd packages/core && bun test test/diligence/qa-columns.test.ts`
Expected: FAIL (`status`/`suggest` not functions; `log` ignores `columns`).

- [ ] **Step 3: Implement** the interfaces above. One unnumbered row reads "Row 4 isn't numbered."; several read "Rows 8 and 12 aren't numbered.". Mixed numbering means some questions have a whole Number and some have a blank or non-integer one. Add `visibility: "visible", locked: []` to existing test fixtures in `packages/core/test/diligence/`.

- [ ] **Step 4: Run to verify they pass**

Run: `cd packages/core && bun test test/diligence/` then `bun typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

`feat(core): save a Q&A column map and explain unusable sheets`

---

### Task 3: Standard template and real dates

**Files:**
- Create: `packages/core/src/diligence/qa/template.xlsx`, `packages/core/src/diligence/qa/template.ts`
- Modify: `packages/core/src/diligence/qa/log.ts`, `packages/core/src/tool/plugin/qa.ts`, `packages/core/src/diligence/scope.ts`
- Test: `packages/core/test/diligence/qa-columns.test.ts`, `packages/core/workbook/src/tests.rs`

**Interfaces:**
- Consumes: Task 1 date writes and style inheritance; Task 2 `Project.Columns`, `Workbook.log(..., columns)`.
- Produces: `Template` module (`export * as Template from "./template.js"`): `file` (the asset, imported `with { type: "file" }`, following `packages/core/src/image/photon-wasm.bun.ts`; switch to a `#`-conditional import like `#photon-wasm` only if the Node build rejects it), `bytes(): Buffer`, `sheet = "Q&A"`, `title = "E3"`, `columns: Project.Columns` (the ten template headings).
- Produces: `prepare` input `project?: string`, required when `create`. A create batch is `E3: "Project []" → "Project <project>"` plus the appended rows. It no longer writes every heading cell. `Workbook.blank` is deleted.
- Produces: `Change.value: string | number | { date: string }`. `raised` and `date` values are emitted as `{ date }`, and compared with the existing cell (already read as `YYYY-MM-DD`) by that string.
- Produces: `Diligence.created` stores `columns: value.qa.columns ?? Template.columns` when it flips `create` to false.

- [ ] **Step 1: Build the template**

Make `template.xlsx` to match the spec's table exactly:
- E3 "Project []" in bold Arial 14; E5:N5 headings in the order above.
- Heading style: bold Arial 10, white text, black fill, thin white vertical borders.
- Widths: A–D 2.5, E 8, F–H 18, I–J 8, K 40, L 18, M 40, N 40, O default. P to the last column hidden.
- Rows 1–5 frozen.
- Column styles: F and L use `dd mmm yyyy`. All columns are Arial 10 and top-aligned; K, M and N wrap.

Use any tool, but don't commit the generator. Point Task 1's last test at this file.

- [ ] **Step 2: Write the failing tests**

```ts
test("a new log starts from the template with the project name in E3", () => {
  const working = Workbook.log(templateSheets, Template.sheet, Template.columns) // sheets of template.xlsx as the helper reads it
  const batch = Workbook.prepare({ working, create: true }, { project: "Alder", append: [{ question: "Please provide the FY2025 accounts.", raised: "2026-12-21" }] })
  expect(batch.changes).toEqual([
    { cell: "E3", before: "Project []", value: "Project Alder" },
    { cell: "E6", before: "", value: 1 },
    { cell: "I6", before: "", value: "Open" },
    { cell: "K6", before: "", value: "Please provide the FY2025 accounts." },
    { cell: "F6", before: "", value: { date: "2026-12-21" } },
  ])
  expect(() => Workbook.prepare({ working, create: true }, {})).toThrow()
})
```

`templateSheets` is a checked-in fixture of what the helper prints for the template (`packages/core/test/diligence/template-sheets.json`), regenerated by piping `null\n` + the template to the built helper.

- [ ] **Step 3: Run to verify it fails.** Run: `cd packages/core && bun test test/diligence/qa-columns.test.ts`. Expected: FAIL.

- [ ] **Step 4: Implement**
  - `books()` in `qa.ts`: for `qa.create`, use `Workbook.log(templateSheets, Template.sheet, Template.columns)` with the template read through the helper.
  - `qa_propose`: for a create pin, run the helper on `Template.bytes()` instead of the empty buffer.
  - `qa_write`'s change lines show a date value as its `YYYY-MM-DD` text.
  - The create resource line reads `<root> · Q&A · Create from the standard template`.

- [ ] **Step 5: Run to verify it passes.** Run: `cd packages/core && bun test test/diligence/ && cd workbook && cargo test`. Expected: PASS.

- [ ] **Step 6: Commit** `feat(core): start new Q&A logs from the standard template`

---

### Task 4: Sheets endpoint and saving the map

**Files:**
- Modify: `packages/protocol/src/groups/project.ts`, `packages/core/src/project.ts`, `packages/server/src/handlers/project.ts`
- Test: `packages/core/test/diligence/qa-columns.test.ts`

**Interfaces:**
- Consumes: `Workbook.status`, `Workbook.suggest`, `Project.Columns`.
- Produces: `GET /api/experimental/project/:projectID/workbook/sheets` success `{ sheets: { name, usable: boolean, reason?: string, unavailable: string[], hidden: boolean, header?: number, rows: { row, cells: { column, text }[] }[], columns: Partial<Record<LogField, string | null>> }[] }`. `eligible` is removed.
- Produces: `Workbook.describe(sheet) => that sheet entry`, used by `workbookCatalog` (`project.ts:83-95`).
- Produces: `project.update` with `experimental.qa.columns` validates `Workbook.status(sheet, columns).usable` and that `Workbook.log(sheets, sheet, columns)` succeeds. On failure it returns `WorkbookError` with the reason or the log error. A `columns` change on the same file and sheet counts as a change (`project.ts:409`, `scope.ts:80`).

- [ ] **Step 1: Write the failing test** `describe returns the reason, unavailable actions and suggestions for one sheet`. Assert `Workbook.describe(banker)` equals `{ name: "Requests", usable: true, unavailable: [...], hidden: false, header: 3, rows: [...], columns: {} }` with the exact rows of the `banker` fixture.
- [ ] **Step 2: Run to verify it fails.** Run: `cd packages/core && bun test test/diligence/qa-columns.test.ts`
- [ ] **Step 3: Implement** the interfaces. Then run `cd packages/client && bun run generate`.
- [ ] **Step 4: Verify.** Run: `cd packages/core && bun test test/diligence/`, `cd packages/protocol && bun test test/experimental-identifiers.test.ts`, then `bun run check` from the root. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): report Q&A sheet reasons and save column maps`

---

### Task 5: Model matching endpoint

**Files:**
- Modify: `packages/protocol/src/groups/project.ts`, `packages/server/src/handlers/project.ts`, `packages/core/src/diligence/qa/log.ts`
- Test: `packages/core/test/diligence/qa-columns.test.ts`

**Interfaces:**
- Produces: `POST /api/experimental/project/:projectID/workbook/match`, identifier `experimental.project.workbookMatch`. Payload `{ headings: string[] }` (1–200 items). Success `{ columns: Partial<Record<LogField, string | null>> }`. Description ends "Experimental: may change without compatibility guarantees." A missing or unloaded model returns `ServiceUnavailableError`; the server never waits for one.
- Produces: `Workbook.matchPrompt(headings: string[]): string`. It lists the ten fields with their template headings and asks for a JSON object mapping each field to one heading from the list or `null`.
- Produces: `Workbook.parseMatch(text: string, headings: string[]): Partial<Record<Field, string | null>>`. Decode with `Schema.UnknownFromJsonString` + `Schema.decodeUnknownOption`. Drop unknown fields, headings not in `headings`, and any heading given to two fields.
- The handler gets `Generate.Service` the way `packages/server/src/handlers/generate.ts:35-43` does and calls `generate.text({ prompt })` with no model, so the default model is used.

- [ ] **Step 1: Write the failing tests**

```ts
test("model answers are kept only when they name one heading from the row", () => {
  const headings = ["Q #", "Questions", "Seller Response", "VDR Ref"]
  expect(Workbook.parseMatch('{"number":"Q #","question":"Questions","answer":"Seller Response","raised":null}', headings))
    .toEqual({ number: "Q #", question: "Questions", answer: "Seller Response", raised: null })
  expect(Workbook.parseMatch('{"question":"Query"}', headings)).toEqual({})
  expect(Workbook.parseMatch('{"answer":"VDR Ref","reference":"VDR Ref"}', headings)).toEqual({})
  expect(Workbook.parseMatch("not json", headings)).toEqual({})
})

test("the prompt carries only the heading texts", () => {
  const prompt = Workbook.matchPrompt(["Q #", "Questions"])
  expect(prompt).toContain('"Q #"')
  expect(prompt).toContain("Question / Request")
})
```

- [ ] **Step 2: Run to verify they fail.** Run: `cd packages/core && bun test test/diligence/qa-columns.test.ts`
- [ ] **Step 3: Implement**, then `cd packages/client && bun run generate`.
- [ ] **Step 4: Verify.** Run the tests above, the protocol identifiers test and `bun run check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): match Q&A log columns with the default model`

---

### Task 6: Setting up the log from the chat

**Files:**
- Modify: `packages/core/src/tool/plugin/qa.ts`, `packages/core/src/diligence/scope.ts`, `packages/core/src/diligence/qa/restore.ts`, `packages/core/src/permission.ts`, `packages/core/src/plugin/skill/diligence.md`
- Modify: `packages/desktop/crates/session-view/src/dock/permission.rs`, `packages/desktop/features/notifications/src/actions.rs`
- Test: `packages/core/test/diligence/scope.test.ts`, `packages/core/test/permission.test.ts`

**Interfaces:**
- Consumes: `Template.*`, `Workbook.log(..., columns)`, `Workbook.status`, `Project.publishSelection(db, kv, bus, projectID)`.
- Produces: `Diligence.bindLog(kv, scope, log: { file: string; sheet: string; columns: Project.Columns }) => Effect<string>`. It sets `qa: { ...log, create: false, revision }` only if the stored selection has no `qa` and the same selection `revision` as `scope`. Otherwise it fails as stale (`Effect.interrupt`, like `created`).
- Produces: `Diligence.created(kv, scope, file: string)`. When `scope.qa` is undefined (a chat-created log), it calls `bindLog` with `{ file, sheet: Template.sheet, columns: Template.columns }`. Otherwise it behaves as today, plus the Task 3 columns. `WorkbookRestore.finish` passes `pending.file`.
- Produces: `Diligence.toolNames` gains `"qa_select"`. `Diligence.tools`: `qa_select` when `selected && !reviewer && workbook && !scope.qa`. `qa_propose`/`qa_write` when `selected && !reviewer && workbook` (they refuse non-create work without a log).
- Produces: tool `qa_select` with input `{ inspection: NonEmptyString, sheet: NonEmptyString, columns: Project.Columns }`.
  - `inspection` must come from a `qa_inspect` `candidate` call, which now stores `{ kind: "candidate", inspection, file, sheets, pin }`.
  - It checks `Workbook.status(sheet, columns).usable` and `Workbook.log`, then asks permission with action `"qa_select"` and resources `[file, "<root> · <sheet> · Use as the Q&A log", "Number → Q #", ...one line per field, "Not in this sheet" for null]`.
  - On approval it calls `bindLog` and then `publishSelection`.
  - Refused when a log is set. The model is told to send the banker to Settings.
- Produces: `qa_inspect` input `create: field` (a new relative `.xlsx` path, only when no log is set). It authorizes with `create = true`, uses the template log as `working`, and runs evidence as for a bound log. `qa_propose` takes `project` for create. `qa_write` treats the create pin as today.
- `permission.ts`: `qa_select` gets the same fresh-decision and no-"always" rules as `qa_write` (lines 283, 414).
- Desktop: `qa_select` dock text "Review the Q&A log the model found. Approval applies only to this choice."; no save option (`permission.rs:107, 622`); a form ask in `actions.rs:52`.
- Update the `qa.ts` descriptions and `diligence.md`:
  - When the banker asks for a Q&A log, search with glob + `qa_inspect candidate`.
  - If a log is found, propose it with `qa_select`, matching the columns from its heading row.
  - Otherwise offer to create one with `qa_inspect create` → `qa_propose project` → `qa_write`.
  - Never replace a set log.

- [ ] **Step 1: Write the failing tests**

```ts
it.live("bindLog binds a log only when none was set meanwhile", () => /* bindLog on an empty selection succeeds and stores
  columns with create false; a second bindLog with the first scope snapshot fails; bindLog after Settings set a log fails */)
it.live("created binds a chat-created log with the template columns", () => /* created(kv, scopeWithoutQa, "Deals/Q&A.xlsx")
  stores { file: "Deals/Q&A.xlsx", sheet: "Q&A", create: false, columns: Template.columns } */)
test("qa_select can't be allowed always", () => /* reply "always" to a qa_select request → NotFoundError, as for qa_write */)
test("qa_select is offered only without a log", () => {
  expect(Diligence.tools({ ...scope, qa: undefined }, false, true).has("qa_select")).toBe(true)
  expect(Diligence.tools(scopeWithLog, false, true).has("qa_select")).toBe(false)
})
```

- [ ] **Step 2: Run to verify they fail.** Run: `cd packages/core && bun test test/diligence/scope.test.ts test/permission.test.ts`
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Verify.** Run: `cd packages/core && bun test test/diligence/ test/permission.test.ts` and `bun run check`. Run `cd packages/desktop && cargo build -p opencode-desktop && scripts/guardrails.sh`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): set up the Q&A log from the chat`

---

### Task 7: Adding missing headings and numbering

**Files:**
- Modify: `packages/core/src/diligence/qa/log.ts`, `packages/core/src/tool/plugin/qa.ts`, `packages/core/src/diligence/scope.ts`
- Test: `packages/core/test/diligence/qa-proposal.test.ts`

**Interfaces:**
- Consumes: `Workbook.mapOf`, `Template.columns`, `sheet.locked`.
- Produces: `Proposal.headings: optional(Array(Project.LogField))`.
  - `prepare` places each heading in the next empty, unlocked cell right of the last heading in the heading row, as the field's template heading.
  - It refuses a field that already has a column, and refuses a target that isn't empty or is locked, naming the cell.
  - It applies headings first, then reads the log again with them, so later edits and appends can use them.
  - Its return gains `columns?: Project.Columns`, the complete map after the headings, present only when headings were added.
- Produces: numbering in `prepare`'s append branch.
  - When every existing question's Number cell is blank, existing questions get 1..n in row order and appends continue from n + 1.
  - Mixed or non-whole numbers keep today's refusal, and the message names every bad row.
  - Locked Number cells with numeric values count as numbered and are never written.
- Produces: `Diligence.setColumns(kv, scope, columns) => Effect<string>`. It updates the map only if the stored `qa.revision` equals `scope.qa.revision`, then sets a new revision. `qa_write` calls it after committing a batch with `columns`, then `publishSelection`.

- [ ] **Step 1: Write the failing tests**

```ts
test("a missing Status heading goes right of the last heading and is applied first", () => {
  const noStatus = { ...sheet, cells: Object.fromEntries(Object.entries(sheet.cells).filter(([k]) => !k.startsWith("D"))) }
  const batch = Workbook.prepare({ working: Workbook.log([noStatus], noStatus.name) }, { headings: ["status"], append: [{ question: "New" }] })
  expect(batch.changes[0]).toEqual({ cell: "G2", before: "", value: "Status" })
  expect(batch.changes).toContainEqual({ cell: "G5", before: "", value: "Open" })
  expect(batch.columns?.status).toBe("Status")
})

test("blank numbers are filled 1..n in row order and new questions continue", () => {
  const unnumbered = { ...sheet, cells: drop(sheet.cells, "A3", "A4") }
  const batch = Workbook.prepare({ working: Workbook.log([unnumbered], sheet.name) }, { append: [{ question: "Third" }] })
  expect(batch.changes.filter((c) => c.cell.startsWith("A"))).toEqual([
    { cell: "A3", before: "", value: 1 }, { cell: "A4", before: "", value: 2 }, { cell: "A5", before: "", value: 3 }])
})

test("mixed numbering refuses appends and names the rows", () => {
  const mixed = { ...sheet, cells: drop(sheet.cells, "A4") }
  expect(() => Workbook.prepare({ working: Workbook.log([mixed], sheet.name) }, { append: [{ question: "New" }] }))
    .toThrow("Adding questions needs whole numbers in the Number column. Row 4 isn't numbered.")
})

test("formula numbers count as numbers and new rows get plain numbers", () => {
  const formulas = { ...sheet, locked: ["A3", "A4"], cells: { ...sheet.cells, A3: 1, A4: 2 } }
  const batch = Workbook.prepare({ working: Workbook.log([formulas], sheet.name) }, { append: [{ question: "New" }] })
  expect(batch.changes).toContainEqual({ cell: "A5", before: "", value: 3 })
  expect(batch.changes.some((c) => c.cell === "A3" || c.cell === "A4")).toBe(false)
})
```

The fixture `sheet` is the one at the top of `qa-proposal.test.ts`, with `visibility: "visible", locked: []` added in Task 2. Add `const drop = (cells: Record<string, string | number | null>, ...keys: string[]) => Object.fromEntries(Object.entries(cells).filter(([k]) => !keys.includes(k)))`.

- [ ] **Step 2: Run to verify they fail.** Run: `cd packages/core && bun test test/diligence/qa-proposal.test.ts`
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Verify.** Run: `cd packages/core && bun test test/diligence/` and `bun run check`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(core): add missing Q&A headings and number blank questions`

---

### Task 8: Settings dialog

**Files:**
- Create: `packages/desktop/features/settings/src/pages/project/qa_dialog.rs`
- Modify: `packages/desktop/features/settings/src/pages/project/workbook.rs`, `.../pages/project.rs`, `packages/desktop/features/settings/src/jobs.rs`, `packages/desktop/crates/opencode-kit/src/project.rs`, `packages/desktop/apps/desktop/src/dialogs/settings/feature.rs`, `packages/desktop/apps/desktop/src/session/events/invalidate.rs`

**Interfaces:**
- Consumes: the Task 4 sheets response, the Task 5 match endpoint, and `columns` on `experimental.qa`.
- Produces (kit): `SelectedSheet { file, sheet, create, columns: Option<Columns> }`. `Columns` holds ten `Option<String>` fields named after `LogField`.
- Produces (jobs):
  - `SheetCandidate` mirrors one sheet of the Task 4 response.
  - New request `MatchColumns { id, headings, attempt }`, reply `ColumnsMatched { attempt, result: Result<Matched, MatchError> }`.
  - `MatchError::Unavailable` covers a 503 `ServiceUnavailableError`; `MatchError::Failed(String)` covers everything else.
- Produces (dialog): `enum Dialog { Closed, Loading { file, attempt }, Failed { file, message }, Choosing(Box<Choosing>), Saving(Box<Choosing>) }` and `fn step(&mut self, event: DialogEvent) -> DialogEffect`, where `DialogEffect` is `None | LoadSheets | Match | Save | Close`.
  - `Choosing` holds `file`, `sheets`, the chosen `sheet` and `header`, `columns: [Choice; 10]` (`Choice = Heading(String) | NotInSheet | Unset`), and `matching: Matching`.
  - `Matching` is one of `Idle | Waiting | Running { attempt } | Failed`.
- Behaviour, as the spec says:
  - The page row stays one line. "Change workbook…" opens the file picker, then this dialog: overlay `"dialog.settings.qa_log"` at `ACTION_DIALOG`, `widgets::sized` with `DialogSize::Normal`, `Fit::Content`, a close button, and Cancel (Neutral) and "Use this log" (Contrast) buttons.
  - The dialog shows the file name, a Worksheet `select_some` (unusable sheets disabled, with their reason) and all ten field selects, always. Each select offers the heading-row texts plus "Not in this sheet". Any `Unset` field shows "Choose a column".
  - With no detected header, a "Heading row" select (from `rows`) comes first.
  - Exact matches pre-fill the fields. `Match` runs for the still-unset fields. `Unavailable` → `Waiting`, and `invalidate.rs` calls `opencode_feature_settings::qa_models_updated(host, tx)` on `"model.updated"` to retry. `Failed` leaves the fields for the banker.
  - "Use this log" is enabled only when Question is set and no field is `Unset`. Save PATCHes `experimental.qa` with `columns`. Cancel or close changes nothing.
  - Save As is unchanged.

- [ ] **Step 1: Implement** the kit and jobs parsing, then the dialog state machine, then the view, then the wiring. Remove the old inline `Draft::Ready` sheet picking from `workbook.rs`.
- [ ] **Step 2: Verify.** Run: `cd packages/desktop && cargo build -p opencode-desktop && scripts/guardrails.sh && scripts/clippy.sh`. Expected: no errors.
- [ ] **Step 3: Look at it.** Run the app with a project whose selection includes a banker-style log. Check each case:
  - The dialog opens from "Change workbook…".
  - Hidden and protected sheets show their reasons.
  - Exact matches fill in; the rest fill in after matching.
  - "Use this log" is disabled until Question is set and no field is left on "Choose a column".
  - The saved row shows the file and sheet.
  - With no model configured, the fields wait and fill in once a model loads.
- [ ] **Step 4: Commit** `feat(desktop): choose Q&A log columns in a settings dialog`

---

## After the last task

Run `bun run check` from the root. Open one PR against `dev` using `.github/pull_request_template.md` verbatim. Say the change is behind `workbook_editing`, and add before/after screenshots of the Settings dialog.
