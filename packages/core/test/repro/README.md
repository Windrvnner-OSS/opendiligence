# Reproductions of issues #337 to #356

Made-up files only. This folder shows the faults and is not meant to be merged: it prints what the tools answer and asserts nothing.

Run `packages/core/test/repro/run.sh <issue>` on Linux.

| Issue              | Shows                                                                    | Needs                             |
| ------------------ | ------------------------------------------------------------------------ | --------------------------------- |
| 337, 341, 354, 355 | One run for all four: rounded figures, the Q&A log, a missed link        | Office engine and workbook helper |
| 338                | A replaced PDF answered from old text, also after a restart              |                                   |
| 339                | "What changed" without a baseline, and with folders that can't be listed |                                   |
| 342                | The citation check for files that can't be read                          | Office engine for the Excel rows  |
| 344, 350, 351, 353 | One run for all four: the notes on the files in `office/`                | Office engine                     |
| 348                | Linked files and folders                                                 |                                   |
| 349                | A folder that can't be opened, in a short and in a truncated list        |                                   |
| 352                | Scanned pages in a PDF over 20 MiB                                       |                                   |

- **Office engine:** set `OPENDILIGENCE_OFFICE_ENGINE` to a built `opencode-office-engine`. The helper, `opencode-workbook`, must be in the same folder.
- **339:** the case where the selection changes during a check depends on timing. If the last list isn't empty, run it again.
- **340 (Excel preview):** see `screens/340-preview.png`. From left to right: `p2-fullcalc-wrong-saved`, `p3-circular-saved-stale`, `p3b-circular-no-saved` and, as a control, `p2-saved-control`, all in `office/`.
- **356:** run `documents.test.ts` and `qa-save.test.ts` with and without the variable.
