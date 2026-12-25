# Test tools from the over-engineering review

Unfinished and untested as saved. Do not merge. These are throwaway tools copied as they were, so the next person need not rewrite them.
All data is made up. Paths point at the old session's scratch folder and must be changed.

- `slowfs`: a read-only folder that behaves like a slow network drive (`slowfs <source> <mount> <megabits/s> <round trip ms> <stats file>`).
- `data-room`: `gen.py` makes a made-up data room, `mkbig.py` makes large PDFs, and `bench.ts.txt` times the app's background reading and search. The timing file was written for the branch of PR 123, goes in `packages/core/test/diligence/bench.ts`, and may not run on current `dev`.
- `paste-test`: runs the packaged Linux app against a stand-in North server on this machine to check pasted images.
- `excel`: makes odd workbooks and compares two builds of the Office engine.
- `open-without-setup.patch`: lets a test build of the desktop app open without the installation steps. Never ship it.
