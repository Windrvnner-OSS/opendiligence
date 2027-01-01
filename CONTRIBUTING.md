# Contributing to OpenDiligence

OpenDiligence is a desktop app for reviewing deals, built on [OpenCode](https://github.com/anomalyco/opencode). Most of the code here is OpenCode's. If a change isn't specific to OpenDiligence, it usually belongs in OpenCode.

## Issues

Use the [issue forms](https://github.com/Windrvnner-OSS/opendiligence/issues/new/choose) for bugs, ideas and questions. Never include deal data, API keys or private logs. For a security problem, follow the [security policy](./SECURITY.md).

For a larger change, open an issue first, so that we can agree on the approach before you build it.

## Set up

You need Git and the Bun version in the `packageManager` field of [`package.json`](./package.json). The desktop app also needs Rust. From the repository root:

```bash
bun install --frozen-lockfile
```

The code that makes OpenDiligence different from OpenCode is mostly here:

- `packages/core/src/diligence`: file access, document reading, search, the Q&A log and the rules for provider requests
- `packages/core/calc` and `packages/core/workbook` handle LibreOffice recalculation and Excel Q&A edits.
- `packages/cli/src/backend.ts`: the app's background service
- `packages/desktop`: the desktop app (Rust). Read its [`AGENTS.md`](./packages/desktop/AGENTS.md) first and run its commands from that folder.
- `script/owner-test`: building, testing and publishing the installers

For the native toolchain and installer commands, follow [Build from source](./README.md#build-from-source). Maintainers can find the release workflow in [Publishing desktop installers](./docs/publishing.md). OpenCode's own development commands, such as `bun dev`, start OpenCode, not OpenDiligence.

## Check your change

Run lint and type checks from the repository root:

```bash
bun run check
```

Run tests from the package you changed, not from the root:

```bash
cd packages/core
bun run test
```

`packages/desktop` has no automated tests. Run the app and `scripts/guardrails.sh` (`pwsh scripts/guardrails.ps1` on Windows) there. After changing the public Protocol or Server `HttpApi`, run `bun run generate` from `packages/client`. Never edit generated files.

Follow the [style guide](./AGENTS.md) and any `AGENTS.md` near the code you change.

## Pull requests

- Base your branch on `dev` and target `dev`.
- Fill in the pull request template. Say what was wrong, why the change fixes it, and what you tested. Also say what you couldn't test.
- Link an issue for a `fix`, `chore` or `test`, for example `Closes #123`.
- Use a title such as `fix(core): read merged cells`. The types are `feat`, `fix`, `docs`, `chore`, `refactor` and `test`.
- Keep it to one change, and keep changes to OpenCode's files small so that its updates still merge.
- For a change on screen, add screenshots.

A pull request is merged once it is reviewed and its checks pass.
