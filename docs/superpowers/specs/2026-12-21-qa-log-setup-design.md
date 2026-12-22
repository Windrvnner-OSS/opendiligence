# Q&A log setup: own headings, clear reasons, standard template

Status: draft for approval · 2026-12-21

## Why

Today a banker can only use a workbook as the Q&A log if one row matches a fixed list of exact heading names. When a sheet doesn't match, Project Settings says "No worksheets in this workbook can be used as a Q&A log." with no reason, and there is no way to fix it from the app. A banker with a normal log ("Questions", "Q #", "Seller Response") hits a wall and gives up.

The goal is that a banker can use the Q&A log they already have, in whatever layout, or have one created from a standard template, by asking in the chat or in Settings. Every change is still approved by them.

## Goals

1. Settings says why each sheet can't be used, in plain words.
2. A sheet can be used as long as it has a Question column. Other columns only matter for the actions that need them, and Settings says which actions are unavailable.
3. The banker confirms which column is which, and the map is saved with the log. In the chat the model matches the columns. Settings starts from the headings the app already recognizes, and the banker picks the rest.
4. Moving columns around in Excel keeps working.
5. In the chat, the banker can ask for a Q&A log and the model drives the setup: it finds and proposes an existing log, or offers to create one from the template.
6. The model can propose adding a missing heading (for example Status).
7. New logs start from a standard, formatted template file, with a frozen header row and real Excel dates.

## Non-goals

- Adding a Q&A sheet to an existing workbook. A new log is always its own file.
- Status dropdowns in the template.

## Anti-goals

- Any change to the file or the log setting that wasn't shown in an approval prompt. Every approval is fresh; the prompts refuse "always", as `qa_write` does today (`packages/core/src/permission.ts`).
- Any silent failure. Every refusal names the sheet and the reason, and says how to go on. That includes the workbook helper's refusals, a sheet that was renamed or protected after setup, and a chosen column that may be hidden.
- Breaking logs that are already set up. A saved log without a column map behaves as today.

## How it works today

- `Workbook.log` scans every row of the sheet for a heading row: a row with a Question heading plus an Answer or Number heading, matched exactly against a fixed list after trimming, collapsing spaces and lowercasing (`packages/core/src/diligence/qa/log.ts:32-75, 96-108`). A duplicate field in that row, or more or fewer than one such row, throws (`log.ts:108, 141`).
- `Workbook.eligible` swallows that error and returns `false` (`log.ts:144-151`). The experimental endpoint `GET /api/experimental/project/:projectID/workbook/sheets` returns only `{ name, eligible }` per sheet (`packages/protocol/src/groups/project.ts:47-51`). Settings shows "(unavailable)" and the generic message (`packages/desktop/features/settings/src/pages/project/workbook.rs:420-450`).
- Adding questions also needs Number and Status headings (`log.ts:297`), so a sheet can be chosen and then fail later.
- The saved log setting stores only `file`, `sheet` and `create` (`packages/schema/src/project.ts:41-45`). Only Settings can set it (`packages/core/src/project.ts:403`).
- Save As stores `create: true` with sheet "Q&A" (`workbook.rs:288`). The first approved save builds the log from `Workbook.blank` (`packages/core/src/tool/plugin/qa.ts:255`): a bare sheet with the ten headings in row 1 and no formatting (`packages/core/workbook/src/main.rs:111-115`). After the save, `Scope.created` flips `create` to `false` (`packages/core/src/diligence/scope.ts:249-261`).
- Saves go through `qa_propose` (prepares and checks a batch) and `qa_write` (asks for approval and saves). The prompt lists the file, "<project> · <sheet>", " · Create" for a new file, and every cell change with its before and after (`qa.ts:415-427`).
- The workbook helper reads formula and merged cells as blank (`main.rs:72`) and writes only text and plain numbers (`main.rs:36-46`). A new cell already takes its column's formatting (tested with the unchanged helper on a formatted column: date format, wrapping and font are kept). Dates are written as text `YYYY-MM-DD` (`log.ts:157-163`).
- The Q&A tools are behind the `workbook_editing` flag (`qa.ts:134`), which OpenDiligence turns on at startup (`packages/cli/src/backend.ts:59`).

## Approaches considered

**Template formatting.** A. Ship a template `.xlsx`; new logs start as a copy. **Picked.** B. Build the formatting in the helper's code. Rejected: every tweak would need a code change.

**Matching columns.** A. In the chat, the session model matches them. In Settings, the app's existing list of names gives a first guess and the banker picks the rest. **Picked.** B. A separate model call from Settings. Rejected: another endpoint, plus waiting for a model to load, to save a few dropdown choices.

**Creating a log from the chat.** A. Creating is part of the model's first save: one prompt with the new file, the project name and any first questions. **Picked.** B. A separate create step. Rejected: two prompts.

**Adding a missing heading.** A. A new kind of proposal ("add a Status heading"); the app picks the cell. **Picked.** B. Let the model write any empty heading cell. Rejected: harder to check.

**Delivery.** One PR with one commit per part. The parts work together.

## Design

### 1. Reasons, and a check that matches what's needed

- A sheet can be chosen if it is visible, editable, and has exactly one heading row with a Question column.
- Hidden sheets are listed by name, marked hidden, with how to fix it. Their cells are never read. They can't be chosen while hidden, because the helper refuses to write to hidden sheets (`main.rs:183-184`).
- `editable: false` means the sheet is protected or isn't a regular worksheet (for example a chart sheet), so the reason says both.
- The sheets endpoint returns, for each sheet: whether it can be used; if not, one plain reason; the rows to choose headings from; and the columns it recognizes. Examples:
  - "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel."
  - "This sheet is hidden. Unhide it in Excel."
  - "This sheet is hidden and Excel's Unhide menu doesn't list it. Ask whoever made the workbook to unhide it."
  - "This sheet has no headings. Choose another sheet."
  - "No Question column was found. Choose the heading row and columns."
  - "Rows 2 and 14 both look like heading rows. Remove one, or choose the row."
- When the chosen columns lack Number or Status, the dialog says: "Adding questions needs Number and Status columns. The model can add them."
- The endpoint is experimental, so its response changes without an alias (AGENTS.md). Regenerate the clients with `bun run generate` in `packages/client`.

### 2. Column map and matching

- Matching. In the chat, the session model matches the heading row to the ten fields as part of setting up the log (part 4). In Settings, the dialog pre-fills the headings the app already recognizes (`log.ts:32-75`) and the banker picks the rest. The heading row is the one the app recognizes, else the first row with at least three text cells.
- Settings keeps its one-line Q&A log row. Choosing or changing the workbook opens a dialog, like the other Settings dialogs: the file name, a Worksheet dropdown, and one dropdown per field, always all ten (Number, Date of Question, Asking Party, Category, Status, Priority, Question, Response Date, Answer, Reference), pre-filled from matching. Each offers the texts in the heading row, plus "Not in this sheet". The Worksheet dropdown marks an unusable sheet briefly: "hidden", "protected" or "no headings". Selecting it shows the full reason below, instead of the columns.
- A field that isn't recognized, or that two columns match, shows "Choose a column". "Use this log" stays disabled until Question is set and nothing is left on "Choose a column". The dialog always shows which row it took the headings from. The banker can change it, and the recognized headings of the new row are filled in. Cancel or close leaves the saved log unchanged. The dialog can always be closed, also while it saves; that doesn't stop the save.
- Saving stores a complete map: for every field, the heading text chosen or "not in this sheet", so a banker's "not in this sheet" is never overridden. It is part of the log setting (`schema/src/project.ts` `Log` and `SavedLog`, carried into `Diligence.Scope`). Project update validates it against the workbook, as it validates the sheet today (`project.ts:403-420`).
- Reading the log finds the one row that contains all saved heading texts and locates each column by its text, so moving columns in Excel keeps working. If another row holds at least half of the saved headings, in any columns, such as a heading row repeated for printing or a second table, the log is refused and both rows are named. When only two headings are saved, a row with just one of them counts only if it is in the same column, because a question can contain the same word. If a saved heading is renamed or deleted, the log says which heading is missing and asks the banker to add or restore it, or check the columns.
- Returned and sent copies are read with the same saved headings, so replies come back into a log with its own headings. A copy must still have the log's Number, Question, Response Date, Answer and Reference headings, because replies are matched and copied by them. If one is missing or renamed, the copy is refused and the heading is named. That includes a heading added to the log after the copy was sent; the banker adds it to the copy. A log without an Answer column can't take replies, and says so. Its other columns are ignored, so bankers can remove internal ones before sending. If a copy has more than one visible sheet, the model says which one holds the replies.

### 3. Standard template

A committed `.xlsx`, embedded in the build like other bundled files (for example `with { type: "file" }` in `packages/core/src/image/photon-wasm.bun.ts`). It is a file, so changing the layout later doesn't need code changes.

| Item | Value |
|---|---|
| Sheet | "Q&A" |
| Default font | Arial 10 |
| E3 | "Project []", bold Arial 14. Replaced with "Project <name>" when the log is created |
| Rows 1, 2, 4 | Empty |
| File properties | No author, company or creation date, because the other side can see them |
| E5:N5 | Number, Date of Question, Asking Party / Firm, Category, Status, Priority, Question / Request, Response Date, Answer, VDR Reference Folder / referenced file |
| Heading style | Bold Arial 10, white text, black fill, thin white vertical borders between headings |
| Frozen | Rows 1–5 |
| Widths (Excel's Column Width box) | A–D 2.5 · E 8 · F–H 18 · I–J 8 · K 40 · L 18 · M 40 · N 40 · O default |
| Hidden | P to the last column |
| Date of Question, Response Date | Date format `dd mmm yyyy` |
| Rows below the headings | Arial 10, top-aligned; Number, Date of Question and Response Date left-aligned; Question, Answer and VDR Reference wrap |

- "Project <name>" in E3 is also the deal identity the app reads from a log's cover (`log.ts:124`), which lets returned copies be checked against the right deal (`log.ts:187, 232`).
- Save As and chat creation both start from the template instead of an empty workbook. The project name is required in the first save of a new log. "Project Alder" and "Alder" both give "Project Alder". The saved column map is set from the template's headings.
- The formatting below the headings is set on the columns, with no pre-formatted blank cells in the rows, because a blank cell's own formatting wins over its column's.

### 4. Setting up the log from the chat

- When the banker asks for a Q&A log, the model searches the selected files for one (glob, then `qa_inspect`, as the diligence skill already says, `packages/core/src/plugin/skill/diligence.md:25`).
- Found: the model proposes it as the log. The approval prompt shows the file, the sheet and all ten columns as it matched them. Approval saves the log setting, as Settings does.
- Not found, or the banker declines: the model offers to create one. `qa_propose` accepts a create request: a new file name in a folder the banker has given access to (`packages/core/src/diligence/qa/files.ts:24, 33`), the project name for E3, and optionally the first questions. The `qa_write` prompt shows the file, "Q&A · Create", a line saying it starts from the standard template, and every cell change. Approval creates the file and saves it as the log, as `Scope.created` does for Save As.
- Choosing or creating a log always asks the banker, even when Auto-accept is on, because it decides where every later save goes. Saves to a log that is already set follow Auto-accept, as today.
- The saved headings are the sheet's own texts, not the model's spelling of them.
- The model sets up a log only when none is set. If one is set, it doesn't change it and tells the banker to change it in Settings. If a log is set while a proposal waits, the proposal is stale and refused.

### 5. Adding missing headings, and numbering

- `qa_propose` accepts headings to add, by field. The app places each in the next empty column to the right of the last heading, using the field's standard name. A column with notes below but no heading isn't empty. If that cell isn't usable, the proposal is refused with a reason. That includes a column outside the log's table or filter, because sorting in Excel would then leave the new column behind. The banker adds the heading in Excel, inside the table or filter, and checks the columns in Settings.
- The app can't see what is in hidden rows and columns. If a sheet has content there from the heading row down, adding headings and filling in numbers are refused: "This sheet has hidden rows or columns with content. Unhide them, or clear the filter, in Excel first."
- If the log may already have the column under a name the app doesn't recognize, such as "Q #", the model sees the headings and says that the banker can choose it in Settings. It adds a heading only if there is none. A Number heading is refused when a column without a heading already holds whole numbers beside the questions.
- Headings and the rows that use them can go in one proposal and one prompt. Headings are applied first. Approval also updates the saved column map for that field. The banker can move the column in Excel afterwards.
- New questions get today's date in Date of Question, and answers entered from the chat get today's date in Response Date, when the log has that column, unless the banker gives another date or asks to leave it blank. If the date cell can't be written, for example because it is merged, the refusal names that cell, and the model asks before leaving the date blank. A Response Date that is already filled in is kept. Replies from a returned copy keep that copy's date, and stay blank if it has none. Today is the date on the banker's computer. It shows in the prompt like every other cell.
- When every existing question's Number cell is blank, the same proposal numbers them 1, 2, 3… in row order, and new questions continue from there. Every number appears in the prompt. This needs a narrow exception to the rule that the model can't edit the Number column (`log.ts:256`), for blank Number cells only.
- When some questions are numbered and others aren't, or the numbers aren't whole numbers (for example "Q12" or "1.01"), the sheet can still be chosen. Adding questions is refused, and the chat names the rows to fix.

### 6. Helper changes

- Dates: the app sends a date. If the cell already displays full dates (day and year), through its own format or its column's, the helper writes a real Excel date. Otherwise it writes the text `YYYY-MM-DD`, as today. The helper never changes a cell's formatting. The template's date columns are formatted, so logs made from it always get real dates.
- Formula cells are read as their calculated value, so a Number column filled by a formula is recognized. New rows get plain numbers, shown in the prompt. Writing into formula cells stays refused.
- Formulas that depend on `TODAY()` or `NOW()`, such as a "Days Open" column, don't stop a save. The formulas stay exactly as they are. Their saved results stay as Excel last saved them, and Excel brings them up to date when the file opens. A formula that only depends on them takes a new result if the save changes it, and otherwise keeps its own. The app never works out what `TODAY()` gives, replaces a formula with a value or writes a date as a formula. Any other formula that this save recalculates, and that needs a date typed as text, in a cell or in the formula itself, stops the save, and the cell is named: such a date can be read in two ways or not at all, and Excel wouldn't correct the result by itself. A formula that the save doesn't recalculate never stops it, nor does a date in the text being saved. Known limits, as today: `VALUE()` on a text date inside `IFERROR`, a count whose condition is a text date in a cell, a date without a year or cut out of a longer text, and a date joined from separate cells can still give a wrong or blank result. If a save would change an array formula's range or text, such as an overdue list built with `FILTER` that gets longer, it is refused and the cell is named. A summary in one cell, such as the average days open, saves. Today such a log can't be written at all ("Incomplete calculation after edit").
- A merged heading is read at its first cell, so merged headings are found. Writing into merged cells stays refused. In a log saved without columns, merged cells read as blank, as today. Merged text never counts as deal evidence, as today.
- A formula filled down below the last question, with a blank result, doesn't stop new questions. In a date column it stays, and the app doesn't fill in the date. Number, Status and Question must be written, so a formula there is refused with how to clear it.
- A log saved without columns ignores formula cells when the app looks for its heading row, as today.
- The size of a log doesn't stop a save: a log with 2,000 unnumbered questions can be numbered in one approval. If a save still has too many separate cells, the refusal says so and how to go on.
- Hidden sheets are listed by name and visibility, without cells (part 1).

## Constraints

- The app only runs a helper whose SHA-256 matches the build's pin (`packages/core/src/diligence/qa/engine.ts:13-33`). The owner build rebuilds the helper from `packages/core/workbook` and sets the pin from it (`script/owner-test/build.py:149-161`), so the changed helper ships with a matching pin.
- Stay behind the existing `workbook_editing` flag. No new flag.
- `packages/desktop`: no tests, explicit state machines for the dialog's states, files at most 800 lines (`packages/desktop/AGENTS.md`).
- Core tests use `bun test` from `packages/core`; read `.opencode/skills/unit-tests` first. Helper changes get Rust tests in `packages/core/workbook`. Run `bun run check` from the root.
- Commit and PR titles follow `type(scope): summary`.

## Left to the builder

- Field names and shape of the endpoint response and the saved map.
- Settings layout details and the wording of each reason, as long as each names the problem and the fix.
- How the template file is produced, as long as it matches the table and is checked with the helper.
- Test cases, following the unit-tests skill.
