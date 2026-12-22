# Q&A Log Setup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a banker use their own Q&A log layout, see why a sheet can't be used, and set up or create a log from the chat or Settings.

**Architecture:** The saved log setting gains a complete column map, and Core finds columns by heading text. Settings shows the map in a dialog. The chat can choose an existing log or create one from a template file through the existing `qa_inspect` → `qa_propose` → `qa_write` flow.

**Tech Stack:** TypeScript + Effect (core, schema, protocol, server), Rust (`packages/core/workbook`), Rust/Rune (`packages/desktop`).

**Spec:** `docs/superpowers/specs/2026-12-21-qa-log-setup-design.md`

## Global Constraints

- **Keep it tight.** Extend existing functions before adding new ones. No helper, field, option or file that nothing uses. Delete code this work makes unused. Prefer one table-driven test over several near-copies, but never drop a check to save lines. Report added and removed lines, with tests counted separately.
- Stay behind the existing `workbook_editing` flag. No new flag.
- Every change to a log or the log setting from the chat goes through a fresh approval prompt with action `qa_write`, which already refuses "always" (`packages/core/src/permission.ts:283, 414`).
- The helper never changes a cell's formatting.
- Texts for the banker and instructions for the model don't call anyone the seller or buyer: say "returned copy", "replies" or "the other side". Headings in a banker's own workbook are theirs and can say anything.
- A saved log without `columns` behaves as today.
- Experimental endpoints change without aliases. After a Protocol change run `bun run generate` in `packages/client`. Never edit generated files.
- `packages/desktop`: no tests, explicit state machines, files ≤ 800 lines, run `scripts/guardrails.sh` from `packages/desktop`.
- Core tests: read `.opencode/skills/unit-tests` first and run from `packages/core`. Run `bun run check` from the root before each commit.
- One commit per task: `type(scope): summary`.

## Review Focus

1. A mapped heading is renamed, deleted or appears twice: the error names it (Task 2).
2. The heading row is repeated lower in the sheet: both rows are named (Task 2).
3. The log setting changes while a chat proposal waits: the proposal is refused (Task 5).
4. The app stops between writing a chat-created file and saving the setting: no half-saved setting, and the file isn't written twice (Task 5).
5. Restore still works after a heading was added, because a column-only change keeps the log's `revision` (Tasks 4 and 6).

---

### Task 1: Workbook helper

**Files:** `packages/core/workbook/src/main.rs`, `packages/core/workbook/src/tests.rs`, one fixture `packages/core/workbook/src/fixtures/log.xlsx`. `package.rs` doesn't change.

**Produces:**
- `fn catalog(book: &Workbook) -> Result<Value>`, printed by `inspect`. Each sheet entry gains `"visibility": "visible" | "hidden" | "veryHidden"`. Hidden and very hidden sheets are listed with `editable: false` and `cells: {}`.
- A formula cell reads as its saved value, or null if it has none. A merged area reads its text at the first cell. Its other cells stay null, or are left out if the file has no entry for them.
- `Change.value` accepts `{"days": n}`, days since 1970-01-01, the same form the read side already returns for dates. If the target cell's effective format is a date format, the helper writes the Excel serial. Otherwise it writes the text `YYYY-MM-DD`. Turn each date into a plain value once, before the rest of `edit` runs, so the existing checks and `verify` need no change.

Useful: `Sheet::effective_style(at)` and `Stylesheet::format_code_for(xf)` in `xlsx-model`. Reading and writing share one date test: a format is a date if it shows both the day and the year of a sample date (`format_value`). Looking for the letters y and d, as today, takes `0 "days"` for a date. The serial is `n` + 25569 (1900 system) or + 24107 (1904). Refuse it unless `date_system.serial_to_unix_days` gives `n` back. `numfmt::format_value(serial, "yyyy-mm-dd", system)` gives the text.

- [ ] **Step 1: Write failing tests.** `log.xlsx` is made with openpyxl and has: headings on row 5; F formatted `dd mmm yyyy`; L formatted with built-in date 14; G unformatted; K wrapped, top-aligned, Arial 10; a merged heading; a formula without a saved value; a hidden and a very hidden sheet; rows 1–5 frozen; no pre-formatted blank cells.
  - `lists_hidden_sheets_without_cells`: both visibilities, `cells` is `{}`.
  - `reads_formula_values_and_merged_headings`: a saved formula value (build it with `source()`), the formula without one is null, and the merged text is at the first cell only.
  - `writes_real_dates_only_where_the_cell_shows_dates`: `{"days":20808}` (2026-12-21) appended to F, L and G gives 46377, 46377 and the text `2026-12-21`. F and L read back as the same date. K keeps its wrap, alignment and font. The pane stays frozen. A day Excel can't show, such as one before 1900, is refused.
- [ ] **Step 2:** `cd packages/core/workbook && cargo test` fails for those reasons.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `cargo test`, `cargo clippy --all-targets` and `cargo fmt --check` are clean. `openpyxl.load_workbook` opens the output.
- [ ] **Step 5:** Commit `feat(core): read formulas, merges and hidden sheets in the workbook helper`.

---

### Task 2: Column map and reasons

**Files:** `packages/schema/src/project.ts`, `packages/core/src/diligence/qa/log.ts`, `packages/core/test/diligence/qa-columns.test.ts` (new); update fixtures in `packages/core/test/diligence/`.

**Produces:**
- Schema: `Project.Columns`, a struct with the ten keys `number, raised, party, category, status, priority, question, date, answer, reference`, each `Schema.NullOr(Schema.NonEmptyString)`. Null means "Not in this sheet". `Log` gains `columns: optional(Columns)`; `SavedLog` inherits it.
- `Workbook.Sheet` gains `visibility`. `headers` and `fields` move to that key order (Response Date before Answer).
- `Workbook.log(book, name?, columns?)`: with `columns`, it finds the one row that contains every chosen heading (compared with `normalize`). Without, today's detection, unchanged. Errors:
  - `The "Seller Response" heading is missing. Add or restore it in Excel, or check the Q&A log columns in Project Settings.`
  - `The "Status" heading appears twice. Rename one in Excel.`
  - `Rows 3 and 9 both contain the Q&A log headings. Remove one.`
  - `The "Status" heading is chosen for two columns. Choose a different heading for each.`
- `locate` is strict: the heading row is the one with the most chosen headings, ties going to the row with more text cells. Any other row with at least half of the chosen headings, in any columns, is an error naming both rows, even if one of them is incomplete. One exception: with two chosen headings, a row that has only one of them counts only if it is in the same column.
- Returned and sent copies (`books` in `qa.ts`) of a log with `columns` are read with the same strict rule, using only the saved `number`, `question`, `date`, `answer` and `reference`. The other five are ignored. There is no fallback to recognized names. Without a sheet name, the copy must have exactly one visible sheet: `This copy has more than one sheet. Name the one with the replies.` Errors from a copy start with its file name. If the saved map has no Answer column, reading a returned copy is refused, without the file name because the problem is in the log: `This log has no Answer column, so it can't take replies.`
- `Workbook.describe(sheet)` replaces `eligible`: `{ name, usable, reason?, header?, rows: { row, cells: { column, text }[], columns: Partial<Columns> }[] }`.
  - `usable` is false only for hidden or protected sheets and sheets without text. `reason` can also accompany a usable sheet.
  - `rows` is the first 20 rows with text, plus every heading row that `header` or `reason` names. Cells are in sheet order (Z before AA).
  - `header` is the row today's names recognize, else a row with a recognized Question heading, else the first row with at least three text cells.
  - Each row's `columns` holds the headings recognized in it. A field that two columns match is left out.

Reasons, exactly:

| Case | Reason |
|---|---|
| hidden | `This sheet is hidden. Unhide it in Excel.` |
| very hidden | `This sheet is hidden and Excel's Unhide menu doesn't list it. Ask whoever made the workbook to unhide it.` |
| not editable | `This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel.` |
| no text at all | `This sheet has no headings. Choose another sheet.` |
| no recognized Question (usable) | `No Question column was found. Choose the heading row and columns.` |
| two recognized heading rows (usable) | `Rows 2 and 14 both look like heading rows. Remove one, or choose the row.` |

- [ ] **Step 1: Write failing tests**, using a banker sheet with headings `Q #, Questions, Seller Response, Date Replied, Status, VDR Ref` on row 3:
  - `finds columns by heading text after they move`
  - `names the heading or rows that stop a log from being read`: one table with the four errors above.
  - `reads a returned copy with the log's own headings`: a copy without Status gives its reply and date to the right row. One table of refusals: Date Replied renamed, Seller Response renamed while another column is called "Response", and two visible sheets without a name.
  - `refuses a repeated heading row even if one copy of it was edited`: Status renamed in the upper row, and Status missing from the lower row. Both name rows 3 and 40. A question whose Type is "Request" under the headings `Request, Response, Type` is not a heading row.
  - `describes each sheet with one plain reason`: one table with the five reasons.
  - `recognizes known headings and leaves the rest to the banker`: `columns` is `{ status: "Status", date: "Date Replied" }` and `header` is 3.
- [ ] **Step 2:** `cd packages/core && bun test test/diligence/qa-columns.test.ts` fails.
- [ ] **Step 3:** Implement. Move `project.ts` callers from `eligible` to `describe`, keeping today's endpoint shape until Task 4.
- [ ] **Step 4:** `bun test test/diligence/` and `bun run check` pass.
- [ ] **Step 5:** Commit `feat(core): find Q&A columns by heading text and explain unusable sheets`.

---

### Task 3: Standard template and real dates

**Files:** `packages/core/src/diligence/qa/template.xlsx` and `template.ts` (new), `log.ts`, `packages/core/src/tool/plugin/qa.ts`, `packages/core/workbook/src/main.rs`, tests beside each.

**Produces:**
- `template.xlsx`, exactly as the table in spec part 3. Set the formatting below the headings on the columns, with no pre-formatted blank cells. The file names no author, company or creation date. Don't commit the generator.
- `Template` module: `bytes()`, `sheet = "Q&A"` and `columns` (the ten headings). Import the asset `with { type: "file" }`, as `packages/core/src/image/photon-wasm.bun.ts` does.
- `Workbook.blank()` returns the template's log: headings on E5:N5 and `Project []` in E3. `prepare` takes `project` (required when `create`; a leading "Project " is dropped) and writes only `E3: "Project []" → "Project <name>"` plus the appended rows.
- For a create, the helper gets `Template.bytes()` instead of an empty workbook. Delete the helper's empty-workbook path (`main.rs`, the `raw.is_empty()` branch) and its tests.
- Today's date is the default, in any log that has the column, not only new ones: an appended question without `raised` gets it in Date of Question, and an `edits` entry that fills a blank Answer gets it in Response Date if that cell is blank and the batch doesn't set it. `transfers` never get it. `Proposal.undated: true` turns the default off, for a banker who wants the date left blank. The model may use it only if the banker says so. When a target is hidden, merged, linked or outside the log's table or filter, the helper names the cell and the reason, and `engine.ts` passes that on. `qa.ts` passes today into `prepare` as the computer's local `YYYY-MM-DD` (not UTC, which is already tomorrow on a US evening).
- `Change.value` in TypeScript is `string | number | { date: string }`. `raised` and `date` values are kept as `{ date }`, shown in the prompt as `YYYY-MM-DD`, and turned into `{ days }` where `engine.ts` sends the batch, next to the code that already turns `days` back into dates (`engine.ts:74-78`).

- [ ] **Step 1: Write failing tests.**
  - Core, `a new log names the project and appends to the template`: a create with project `Alder` and one question raised `2026-12-21` changes exactly E3, E6 = 1, I6 = `Open`, K6 = the question and F6 = `{ date: "2026-12-21" }`. A create without a project is refused. The same append without `raised` puts the given today in F6, and a log without that column gets no date.
  - Core, `answers from the chat are dated today`, one table: a blank Response Date gets today; a date in the same batch wins; a filled one is kept; a log without the column gets none; a returned reply without a date stays blank.
  - Rust, `the template matches the app and takes a first question`, on `include_bytes!` of the template: headings and E3 as above, `internal` is false, F6 is a real date shown as `dd mmm yyyy`, E6 and F6 are left-aligned, K6 wraps, rows 1–5 are frozen and P onwards is hidden.
- [ ] **Step 2:** Both fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Both test suites and `bun run check` pass.
- [ ] **Step 5:** Commit `feat(core): start new Q&A logs from the standard template`.

---

### Task 3b: Logs with TODAY() formulas

**Files:** `packages/core/workbook/src/main.rs`, `packages/core/workbook/src/tests.rs`, `packages/core/src/diligence/qa/engine.ts` and its test.

**Produces:**
- The batch carries `now`: the banker's local date and time as days since 1970-01-01, with a fraction. `engine.ts` adds it.
- The helper gives the library that clock for the edit (`CalculationRequest.now_serial`) and for the independent recalculation in `verify`, so both must agree on every cell. A volatile cell the library still can't work out, such as one that reads a date typed as text, keeps its saved result. This replaces the block in `verify` that refuses a volatile result refreshed without a proposed input. A result may change only to what the independent recalculation gives. Any formula or value that differs from it still refuses the edit.
- The text-only path is taken only when every changed formula result was text before and after.
- An array formula must come out of the save with the same cell, range, marks (`cm`) and text. The library drops the mark when it writes a new result, so `preserve` puts the original one back. Any other difference refuses the edit, naming the cell. The same goes for a formula result that turns into `#REF!`.

- [ ] **Step 1: Write failing tests**, one table with results saved on an earlier day: `=TODAY()-B4`, `=IF(C4="Open",TODAY()-B4,"")`, `=IFERROR(TODAY()-B4,"")`, `=IF(F4="","",TODAY())`, a cell that adds 1 to a `TODAY()` cell, a `TODAY()` formula without a saved result, and a workbook set to manual calculation. For an answer, a status change from Open to Closed, and an append: every formula is unchanged and every result is right as of `now`. An unknown function is still refused.
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Both test suites, clippy, fmt and `bun run check` are clean.
- [ ] **Step 5:** Commit `fix(core): keep TODAY formulas up to date when saving a Q&A log`.

---

### Task 4: Sheets endpoint and saving the map

**Files:** `packages/protocol/src/groups/project.ts`, `packages/core/src/project.ts`, `packages/core/src/diligence/scope.ts`, `packages/core/test/diligence/qa.test.ts`, generated clients.

**Produces:**
- `GET /api/experimental/project/:projectID/workbook/sheets` returns `{ sheets: Workbook.describe(sheet)[] }`.
- `project.update` with `experimental.qa.columns` requires a usable sheet and a successful `Workbook.log(sheets, sheet, columns)`. Otherwise it returns `WorkbookError` with that reason or error.
- A change of `columns` on the same file and sheet is saved but keeps `qa.revision`, because Restore depends on it (`restore.ts:100, 255`). Today the same file and sheet counts as "no change" (`project.ts:409`, `scope.ts:80`).

- [ ] **Step 1: Write a failing test** `a column change is saved and keeps the log's revision`, next to the existing binding tests in `qa.test.ts`.
- [ ] **Step 2:** It fails.
- [ ] **Step 3:** Implement, then run `bun run generate` in `packages/client`.
- [ ] **Step 4:** `bun test test/diligence/`, `packages/protocol`'s `experimental-identifiers.test.ts` and `bun run check` pass.
- [ ] **Step 5:** Commit `feat(core): save Q&A column maps`.

---

### Task 5: Setting up the log from the chat

**Files:** `packages/core/src/tool/plugin/qa.ts`, `packages/core/src/diligence/scope.ts`, `packages/core/src/diligence/qa/restore.ts`, `packages/core/src/plugin/skill/diligence.md`, `packages/core/test/diligence/scope.test.ts`.

**Produces:**
- `Diligence.saveLog(kv, scope, log)` replaces `Diligence.created`. It saves `log` only if the stored log setting still equals `scope.qa` (both may be empty). Otherwise it stops as `created` does today. It keeps the revision when only `columns` changed. `WorkbookRestore.finish` uses it with `{ file, sheet: Template.sheet, create: false, columns: Template.columns }`.
- Tool `qa_select { file, sheet, columns }`, offered only when no log is set:
  - It reads the file through the existing `inspect`, then checks `describe(sheet).usable` and `Workbook.log`.
  - It asks with action `qa_write` and resources: the file, `<root> · <sheet> · Use as the Q&A log`, and one line per field, such as `Number → Q #` or `Priority → Not in this sheet`.
  - After approval it checks the file hasn't changed, then calls `saveLog` and `Project.publishSelection`.
  - `qa_select`, and `qa_write` for a create, pass `metadata: { required: true }`, so Auto-accept can't answer for the banker.
- `qa_inspect` accepts `create`, a new `.xlsx` path, only when no log is set. The rest of the flow treats it like a log saved with `create: true`. `qa_propose` accepts `project`.
- `Diligence.tools`: `qa_select` only without a log. `qa_propose` and `qa_write` no longer need one, but refuse anything except a create without it.
- `WorkbookRestore.begin`, `finish` and `reconcile` read `scope.qa` today. They must also work for a create with no saved log, including after a crash.
- The tool descriptions and `diligence.md` tell the model: when the banker asks for a Q&A log, search the selected files. If one is found, propose it with `qa_select`. If not, offer to create one. If a log is already set, leave it and point to Project Settings. In the same two files, replace the existing "seller" wording (`qa.ts:74`, `diligence.md:38`) with neutral wording that means the same.

- [ ] **Step 1: Write failing tests.**
  - `saveLog refuses when the log setting changed meanwhile`: a table of none → set, set → changed, and set → cleared.
  - `qa_select is offered only without a log`.
  - `a chat-created log is saved with the template's columns`, and the same after an interrupted save, following `qa-restart.test.ts`.
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `bun test test/diligence/` and `bun run check` pass.
- [ ] **Step 5:** Commit `feat(core): set up the Q&A log from the chat`.

---

### Task 6: Missing headings and numbering

**Files:** `packages/core/src/diligence/qa/log.ts`, `packages/core/src/tool/plugin/qa.ts`, `packages/core/test/diligence/qa-proposal.test.ts`.

**Produces:**
- `Proposal.headings`, an optional list of field keys. `prepare` puts each template heading in the next column right of the last heading that is empty from the heading row down, before any other change in the batch. If the heading row belongs to a table or filter that doesn't include that column, the helper refuses the heading by name, also without an append. A field that already has a column is refused. If that cell is hidden or part of a merged heading, the helper refuses it and names the cell (Task 3).
- The helper marks a sheet that has non-empty cells in hidden rows or columns from the heading row down. For such a sheet `prepare` refuses `headings` and filling in numbers: `This sheet has hidden rows or columns with content. Unhide them, or clear the filter, in Excel first.`
- A Number heading is refused when a column without a text heading holds whole numbers beside the questions: `Column A has numbers but no heading in row 2. Give it one in Excel. If these are the question numbers, also choose it in Project Settings.`
- `qa_inspect` returns the heading row's texts, with null for a column that has content but no heading. When Number or Status is missing, the refusal is: `Adding questions needs Number and Status columns. If the sheet has them under other names, the banker can choose them in Project Settings. Otherwise propose the missing ones in headings.`
- A heading is refused if the table or filter that covers the log's own headings doesn't include its column, or if a merged area below covers it.
- Restore sets every field that names an added heading back to null.
- If the saved log has `columns`, `qa_write` updates the added fields in it through `saveLog`, in the same transaction as the save.
- When every existing question's Number cell is blank, an append first numbers them 1..n in row order. If only some are numbered, or some numbers aren't whole, it is refused: `Adding questions needs whole numbers in the Number column. Rows 8 and 12 aren't numbered.` (one row: `Row 4 isn't numbered.`).

- [ ] **Step 1: Write failing tests**, using the `sheet` fixture at the top of the test file:
  - `a missing Status heading is added first and used by the same batch`: G2 = `Status` comes first, then G5 = `Open`.
  - `blank numbers are filled in row order and new questions continue`: A3 = 1, A4 = 2, A5 = 3.
  - `partly numbered logs name the rows to fix`: one row and two rows.
- [ ] **Step 2:** They fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `bun test test/diligence/` and `bun run check` pass.
- [ ] **Step 5:** Commit `feat(core): add missing Q&A headings and number blank questions`.

---

### Task 7: Settings dialog

**Files:** `packages/desktop/features/settings/src/pages/project/qa_dialog.rs` (new), `.../project/workbook.rs`, `.../pages/project.rs`, `packages/desktop/features/settings/src/jobs.rs`, `packages/desktop/crates/opencode-kit/src/project.rs`, `packages/desktop/apps/desktop/src/dialogs/settings/feature.rs`.

**Produces:**
- `SelectedSheet` gains the ten optional columns. `SheetCandidate` mirrors one `describe` entry.
- One explicit state machine for the dialog: loading, failed, choosing, saving. It replaces the page's inline sheet picking in `Draft`; delete what becomes unused.
- The page keeps its one-line Q&A log row. "Change workbook…" opens the file picker, then the dialog (`DialogSize::Normal`, `Fit::Content`, close button, Cancel and "Use this log"). Follow `apps/desktop/src/workspace/servers/dialog.rs`.
- The dialog shows, top to bottom: the file; Worksheet; Heading row; and the ten columns. Unusable sheets are listed as `Internal notes (hidden)`, `Model (protected)` or `Sheet2 (no headings)` and can be selected: their full reason then shows under the Worksheet select in place of the columns, and "Use this log" is disabled. A usable sheet's reason shows in the same place, above its columns.
- Each column select offers the heading row's texts and "Not in this sheet". An unset field shows "Choose a column". "Use this log" is enabled only when Question has a column and nothing is unset. When Number or Status isn't in the sheet, show `Adding questions needs Number and Status columns. The model can add them.` When Question is set to "Not in this sheet", show `Choose the Question column.` instead. A saved column whose heading is gone shows "Choose a column", never another guess.
- Save errors from the server show in the dialog. Cancel or close changes nothing. Save As is unchanged.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** `cargo build -p opencode-desktop`, `scripts/guardrails.sh` and `scripts/clippy.sh` pass, run from `packages/desktop`.
- [ ] **Step 3:** Run the app and check: a banker-style log, a hidden sheet, a protected sheet, a save error, Cancel, and a small window. Take screenshots.
- [ ] **Step 4:** Commit `feat(desktop): choose Q&A log columns in a settings dialog`.

---

## After the last task

1. A blind review of the whole branch against the spec, and every finding fixed.
2. Remove `docs/superpowers/` from the branch.
3. `bun run check` from the root.
4. A draft PR against `dev` using `.github/pull_request_template.md` verbatim, naming the `workbook_editing` flag, with before and after screenshots.
