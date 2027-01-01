# Changelog

Release notes for OpenDiligence, newest first. Each version links to its full notes and downloads.

OpenDiligence is built on OpenCode 2.5.1. For the changes up to that version, see [OpenCode's changelog](https://github.com/anomalyco/opencode/blob/v2.5.1/CHANGELOG.md).

## [0.1.4 Beta](https://github.com/Windrvnner-OSS/opendiligence/releases/tag/v0.1.4-beta)

- The update checker now ranks a beta above release candidates with the same version number. Updated the installation, provider setup and source-build instructions.
- Since 0.1.3, adds manual update checks and cost estimates for models with missing prices. Improves North sign-in, file handling, tool compatibility and error reporting.
- If you use RC1 or RC2, download the beta directly from the release page.

## [0.1.4 RC2](https://github.com/Windrvnner-OSS/opendiligence/releases/tag/v0.1.4-rc.2) — 2026-12-31

- Improved compatibility between local and hosted tools.
- Preserved provider errors and explanations for rejected tool calls.

## [0.1.4 RC1](https://github.com/Windrvnner-OSS/opendiligence/releases/tag/v0.1.4-rc.1) — 2026-12-31

- Check for updates in Settings and see estimated model costs when pricing is missing.
- Improved North sign-in, session renewal, document handling and tool diagnostics.

## [0.1.3 beta (hotfix)](https://github.com/Windrvnner-OSS/opendiligence/releases/tag/v0.1.3-beta) — 2026-12-31

- Search large deals, read Word clauses and tracked changes, and match replies from returned Q&A logs.
- Run model sensitivities, schedule reviews and enable web access per project.
- **Recheck Excel figures from 0.1.2 or earlier.** Older builds could recalculate formulas incorrectly. See the release notes for when the app uses Excel’s saved results.
- The refreshed installers use the [0.1.3 hotfix source](https://github.com/Windrvnner-OSS/opendiligence/tree/v0.1.3-beta-hotfix.1).

## [0.1.2 beta](https://github.com/Windrvnner-OSS/opendiligence/releases/tag/v0.1.2-beta) — 2026-12-23

- Use your own Q&A log: choose the sheet and columns, or let the chat set one up.
- Read large workbooks, and macro-enabled (`.xlsm`) and older (`.xls`, `.xlsb`) ones.
- Deals on network drives open, search and save more reliably.
- North signs in again in the background when a browser sign-in expires.
- PDF and Office files named with @ work with models that can't read them directly.
- Automatic crash uploads and the browser engine's automatic DNS-over-HTTPS are off.

## [0.1.1 beta](https://github.com/Windrvnner-OSS/opendiligence/releases/tag/v0.1.1-beta) — 2026-12-21

- Update a confirmed Excel Q&A log, with the original archived beside it.
- Run financial models on selected inputs in a sandbox.
- See which files changed in the deal folder. The app tracks changes on your computer.
- Replace a rotated API key without losing projects and chats.

## [0.1.0 beta](https://github.com/Windrvnner-OSS/opendiligence/releases/tag/v0.1.0-beta) — 2026-12-20

- First beta: review a data room, ask questions in Analyze or Plan, and open the cited sources beside the chat. Read-only.
