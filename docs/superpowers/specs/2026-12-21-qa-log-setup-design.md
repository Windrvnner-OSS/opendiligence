# Q&A log setup: own headings, clear reasons, standard template

Status: draft for approval · 2026-12-21

## Why

Today a banker can only use a workbook as the Q&A log if one row matches a fixed list of exact heading names. When a sheet doesn't match, Project Settings says "No worksheets in this workbook can be used as a Q&A log." with no reason, and there is no way to fix it from the app. A banker with a normal log ("Questions", "Q #", "Seller Response") hits a wall and gives up.

The goal is that a banker can use the Q&A log they already have, in whatever layout, or have the model create one from a standard template. They should never need to know a template's exact headings, and every change to the file is still approved by them.

## Goals

1. Settings says why each sheet can't be used, in plain words.
2. A sheet can be used as long as it has a Question column. Other columns only matter for the actions that need them, and Settings says which actions are unavailable.
3. The columns are confirmed once in Settings (auto-detected, then corrected with a dropdown per field) and saved with the log. The fixed list of names is only the first guess.
4. Moving columns around in Excel keeps working.
5. The model can propose adding a missing heading (for example Status), approved in the usual prompt.
6. New logs start from a standard, formatted template file, whether created with Save As in Settings or by the model.
7. The model can propose creating the log when the project has none, approved in the usual prompt.

## Non-goals

- Adding a Q&A sheet to an existing workbook. A new log is always its own file.
- The model choosing an existing workbook as the log. If it finds one, it tells the banker to choose it in Settings.
- Status dropdowns, filter buttons, a frozen heading row, real Excel dates and a Target line in the template. These were offered and left out of the first draft.

## Anti-goals

- Any write that wasn't shown cell by cell in an approval prompt. Every save stays a fresh approval; `qa_write` keeps refusing "always" (`packages/core/src/permission.ts`).
- Any silent failure. Every refusal names the sheet and the reason.
- Breaking logs that are already set up. A saved log without a column map behaves as today.

## How it works today

- `Workbook.log` scans every row of the sheet for a heading row: a row with a Question heading plus an Answer or Number heading, matched exactly against a fixed list after trimming, collapsing spaces and lowercasing (`packages/core/src/diligence/qa/log.ts:32-75, 96-108`). A duplicate field in that row, or more or fewer than one such row, throws (`log.ts:108, 141`).
- `Workbook.eligible` swallows that error and returns `false` (`log.ts:144-151`). The experimental endpoint `GET /api/experimental/project/:projectID/workbook/sheets` returns only `{ name, eligible }` per sheet (`packages/protocol/src/groups/project.ts:47-51`). The desktop Settings page shows "(unavailable)" and the generic message (`packages/desktop/features/settings/src/pages/project/workbook.rs:420-450`).
- Adding questions also needs Number and Status headings (`log.ts:297`), so a sheet can be chosen and then fail later.
- The saved log setting stores only `file`, `sheet` and `create` (`packages/schema/src/project.ts:41-45`). Only Settings can set it (`packages/core/src/project.ts:403`).
- Save As stores `create: true` with sheet "Q&A" (`workbook.rs:288`). The first approved save builds the working log from `Workbook.blank` (`packages/core/src/tool/plugin/qa.ts:255`), and the workbook helper creates a bare sheet with only the ten headings in row 1 and no formatting (`packages/core/workbook/src/main.rs:111-115`). After the save, `Scope.created` flips `create` to `false` (`packages/core/src/diligence/scope.ts:249-261`).
- Saves go through `qa_propose` (prepares and checks a batch) and `qa_write` (asks for approval and saves). The approval prompt lists the file, "<project> · <sheet>", " · Create" for a new file, and every cell change with its before and after (`qa.ts:415-427`).
- The Q&A tools are behind the `workbook_editing` flag (`qa.ts:134`), which OpenDiligence turns on at startup (`packages/cli/src/backend.ts:59`).

## Approaches considered

**How a new log gets its formatting.**
A. Ship a template `.xlsx` with the app. New logs start as a copy, then go through the helper's existing edit path. **Picked.** We checked this: the real helper (built from `packages/core/workbook`) opened the template mockup, reported the sheet as editable and with no hidden content, and appended a question while keeping the fonts, fills, white borders, widths and hidden columns.
B. Build the formatting in the helper's Rust code. Rejected because every template tweak would become a code change and a new helper build.

**How the model creates a log.**
A. Creating is part of the model's first save: one approval prompt with the new file, the project name and any first questions. **Picked**, and only when the project has no log.
B. A separate create step, then the usual prompt for questions. Rejected: two prompts and more code.

**How the model adds a missing heading.**
A. A new kind of proposal ("add a Status heading"). The app picks the cell. **Picked.**
B. Let the model write any empty cell in the heading row. Rejected because it's harder to check.

**Delivery.** One PR with one commit per part. AGENTS.md asks for one logical change per PR, but this repo has no workflow that closes large PRs, and the parts work together.

## Design

### 1. Reasons, and a check that matches what's needed

- A sheet can be chosen if it is visible, editable, and has exactly one heading row with a Question column.
- Today hidden sheets never reach the sheets endpoint: the helper's workbook export leaves them out by default (`include_hidden_sheets` defaults to false in betteroffice's `structured/walk.rs:286`). The helper changes to list hidden sheets by name and visibility only, without their cells, so hidden content still never reaches the model. Settings shows them in the list, marked hidden, with how to fix it. They can't be chosen while hidden, because the helper refuses to write to hidden sheets (`main.rs:183-184`). See Constraints.
- `editable: false` means the sheet is protected or isn't a regular worksheet (for example a chart sheet), so the reason says both.
- The sheets endpoint returns, for each sheet: whether it can be used; if not, one plain reason; and if it can, which actions are unavailable and why. Examples:
  - "This sheet is protected, or isn't a regular worksheet. Unprotect it in Excel."
  - "This sheet is hidden. Unhide it in Excel."
  - "No Question column was found. Choose the heading row and columns."
  - "Rows 2 and 14 both look like heading rows. Remove one, or choose the row below."
  - Unavailable action: "Adding questions needs Number and Status columns. The model can add them."
  - Unavailable action: "Adding questions needs whole numbers in the Number column. Rows 8 and 12 aren't numbered."
- The dialog shows the reason next to each unusable sheet in the Worksheet dropdown and under it when selected, replacing the generic message.
- The endpoint is experimental, so its response changes without an alias (AGENTS.md). Regenerate the clients with `bun run generate` in `packages/client`.

### 2. Saved column map

- Detection is more forgiving. Matching ignores case, spacing, punctuation and a plural "s", and the list of known names grows (for example "Questions", "Q #", "Q No.", "Query", "Seller Response"). If two columns match the same field, the sheet is no longer rejected: the field is left unset and Settings asks which one.
- Settings keeps its one-line Q&A log row. Choosing or changing the workbook opens a dialog, like the other Settings dialogs: the file name, a Worksheet dropdown, and one dropdown per field, always all ten (Number, Date of Question, Asking Party, Category, Status, Priority, Question, Response Date, Answer, Reference). Each is pre-filled from detection, so a wrong guess is visible and can be corrected before saving. Each offers the texts in the heading row, plus "Not in this sheet".
- A field that two columns match shows "Choose a column". "Use this log" stays disabled until Question is set and no field is left on "Choose a column". If no heading row was found, the dialog first asks for the heading row from the sheet's first rows that contain text. Cancel or close leaves the saved log unchanged.
- Saving stores a complete map: for every field, either the heading text the banker chose or "not in this sheet", so a banker's "not in this sheet" is never overridden by detection. It is part of the log setting (`schema/src/project.ts` `Log` and `SavedLog`, carried into `Diligence.Scope`). Project update validates it against the workbook, as it validates the sheet today (`project.ts:403-420`).
- Reading the log finds the one row that contains all saved heading texts and locates each column by its text. Moving columns in Excel therefore keeps working. If a saved heading is renamed or deleted, the log reports which heading is missing and asks the banker to check the columns in Settings.
- A saved log without a map behaves as today, with the more forgiving detection.

### 3. Standard template

The template is a committed `.xlsx`, embedded in the build like other bundled files (for example `with { type: "file" }` in `packages/core/src/image/photon-wasm.bun.ts`). This layout is a first draft. It is a file, so changing it later doesn't need code changes.

| Item | Value |
|---|---|
| Sheet | "Q&A" |
| Default font | Arial 10 |
| E3 | "Project []", bold Arial 14. Replaced with "Project <name>" when the log is created |
| Rows 1, 2, 4 | Empty |
| E5:N5 | Number, Date of Question, Asking Party / Firm, Category, Status, Priority, Question / Request, Response Date, Answer, VDR Reference Folder / referenced file |
| Heading style | Bold Arial 10, white text, black fill, thin white vertical borders between headings |
| Widths (as shown in Excel's Column Width box) | A–D 2.5 · E 8 · F–H 18 · I–J 8 · K 40 · L 18 · M 40 · N 40 · O default |
| Hidden | P to the last column |
| Rows below the headings | Arial 10, top-aligned; Question, Answer and VDR Reference wrap |

- "Project <name>" in E3 is also the deal identity the app already reads from a log's cover (`log.ts:124`), which lets returned copies be checked against the right deal (`log.ts:187, 232`).
- Both Save As and model creation build the working log from the template, not `Workbook.blank`, and pass the template's bytes to the helper instead of an empty workbook. The project name is required in the first save of a new log.
- New rows must come out with the template's font and wrapping. Set column styles in the template so appended cells inherit them, and check this with the helper.

### 4. The model creates the log

- Allowed only when the project has no log set. The tool refuses otherwise. Before proposing, the model searches the selected files for an existing log (glob, then `qa_inspect` with a candidate, as the diligence skill already says, `packages/core/src/plugin/skill/diligence.md:25`). If it finds a likely one, it tells the banker to choose it in Settings and doesn't create a new one.
- `qa_propose` accepts a create request: a new file name inside a folder the banker has given access to (the existing rule, `packages/core/src/diligence/qa/files.ts:24, 33`), the project name for E3, and optionally the first questions.
- The usual `qa_write` prompt shows the file, "Q&A · Create", a line saying the file starts from the standard template, and every cell change.
- On approval, the file is created and saved as the project's log, the same way `Scope.created` finalizes a Save As log. If the banker set a log in Settings in the meantime, the proposal is stale and refused.

### 5. The model adds missing headings

- `qa_propose` accepts headings to add, by field. The app places each one in the next empty, visible, unmerged cell to the right of the last heading in the heading row, using the field's standard name. If that cell isn't usable, the proposal is refused with a reason.
- Headings and the rows that use them can go in one proposal and one prompt. Headings are applied first.
- Saving an approved heading also updates the saved column map for that field, because the approval is the banker's confirmation. This includes a field set to "not in this sheet". The banker can move the column in Excel afterwards (see part 2).
- Numbering. Today, adding questions requires every existing question to have a unique whole number (`log.ts:311-319`), and the model can't edit the Number column (`log.ts:256`). When every existing question's Number cell is blank, because the column was just added or was never filled, the same proposal numbers them 1, 2, 3… in sheet row order, and new questions continue from there. Every number appears in the approval prompt. This needs a narrow exception to the edit rule for filling blank Number cells only.
- When some questions are numbered and others aren't, or the numbers aren't whole numbers (for example "Q12" or "1.01"), the sheet can still be chosen. Adding questions is unavailable, and Settings names the rows to fix.

## Constraints

- One small helper change: list hidden sheets by name and visibility, without cells (part 1). The app only runs a helper whose SHA-256 matches `OPENDILIGENCE_WORKBOOK_SHA256` (`packages/core/src/diligence/qa/engine.ts:13-33`). The build reads that value from the environment (`packages/cli/script/build.ts:190`), and nothing in this repo sets it, so the release build must ship the rebuilt helper with its new digest.
- Stay behind the existing `workbook_editing` flag. No new flag.
- `packages/desktop`: no tests, explicit state machines for new UI states, files at most 800 lines (`packages/desktop/AGENTS.md`). The dialog's states are one explicit state machine, like the page's existing `Draft` enum (`workbook.rs:17-34`).
- Core tests use `bun test` from `packages/core`; read `.opencode/skills/unit-tests` first. Run `bun run check` from the root.
- Commit and PR titles follow `type(scope): summary`. A `feat` PR doesn't need a linked issue.

## Left to the builder

- The exact list of known names and normalization rules, within the examples above.
- Field names and shape of the endpoint response and the saved map.
- Settings layout details and the wording of each reason, as long as each reason names the problem and the fix.
- How the template file is produced, as long as it matches the table and is checked with the helper.
- Test cases, following the unit-tests skill.
