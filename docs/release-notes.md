OpenDiligence 0.1.3 searches **every file of a large deal**, reads **Word contracts** with their clause numbers and tracked changes, and matches **replies in a returned Q&A log** itself.

OpenDiligence sends no telemetry or crash reports. Your prompts and relevant document content go to the AI provider you choose, so make sure you're authorized to share that data with them. If you turn on web access, websites also see the addresses of the pages and pictures that load. An MCP server you add sees what the assistant sends it.

**Check Excel figures you took from version 0.1.2 or earlier.** Those versions recalculated Excel files themselves, and could show an error or a wrong number where Excel had saved the right one. One cause is an `INDEX` formula with an empty row, such as `INDEX(A1:C1,,2)`. This version shows the results that Excel saved. It calculates a workbook itself only if a formula has no saved result or the file asks to be calculated when it opens, as files from some other programs do. The same goes for a Q&A log with formulas that this app has saved, until you save it again in Excel. The AI is then told that the figures are not Excel's. The preview doesn't show this.

## What's new

- **Recalculate a model.** Ask what happens when inputs of an Excel model change. The app recalculates the model in memory with the model's own formulas, after comparing its results with the ones Excel saved. Your file isn't changed. This is new and has not been tried in a chat with a live AI provider yet.
- **Automations.** Ask in a deal chat for something to run later or on a schedule, such as a list of changed files every morning. See, run, pause or delete it on the Automations page. It runs while the app is open or in the background, and a run missed while the app was closed happens once, late, at the next start. It can draft Q&A log changes, and a save needs the same approval as in any chat. It can also start when an MCP server you added sends an event. It can't run scripts. This has not been tried with a live AI provider yet.
- **Web access.** The assistant can open web pages and show web pictures in its replies, if you turn this on for a project in **Project Settings → Web access**. It is off by default. It can't search the web. Each site sees the full address, which can contain details from your documents.
- **Large deals.** A search covers every selected file and shows how far it is. The app reads documents in the background and keeps their text on your computer, so later searches are faster. Removing a file or the deal deletes that text.
- **Better matches.** A search ignores capitals and treats straight and curly quotes, dashes and spaces alike. A match in a workbook shows its whole row.
- **Word files.** Clause numbers, cross-references, table rows, text boxes and tracked changes are now read.
- **Excel files.** Files from other apps that leave out cell addresses are read in full. Before, only their last row was.
- **Long PDFs.** A long PDF no longer blocks a chat, and the text of PDFs up to 100 MB is read.
- **Your own instructions.** Put standing instructions in an `AGENTS.md` file and every chat follows them. **Settings → Preferences** shows the folder, and says what is wrong with your settings file if something in it can't be used. Such files in a deal folder are still ignored. Without an `AGENTS.md` of your own, chats follow `.claude/CLAUDE.md` in your home folder if you have one. The same page names the file in use. A reinstall keeps your `AGENTS.md` and `skills` folder but not your settings file, because it can contain keys.
- **Your own skills.** Add skills to the same folder, or use the ones you have in `.claude/skills` or `.agents/skills` in your home folder. Type @ in a chat to attach one, or let the assistant pick. **Settings → Extensions** lists them. Skills in a deal folder are ignored, and a skill can't run commands.
- **MCP servers.** Add MCP servers under `mcp` in your settings file, and the assistant can use their tools in every chat and automation. It doesn't ask first, and a call can contain details from your documents, so add only servers you trust. Servers in a deal folder are ignored. A local server starts in your settings folder, not in the open folder as in OpenCode. A chat tells you when a server isn't connected.
- **Network drives.** A deal stays in the list while its drive is disconnected. A search or file list says what it couldn't reach, and a project folder works again without a restart.
- **Returned Q&A logs.** The app matches each reply to its question, shows what differs, and asks you when it isn't sure. A placeholder such as "TBC" is no longer copied as an answer.
- **Several Q&A logs.** A project can have several logs, such as one for each counterparty. You can add, change and remove them in **Project Settings**.
- **Saving a Q&A log.** The app checks the parts of the workbook it changed, and doesn't save if it finds damage. Text with an invisible character, such as a manual line break pasted from Word, is saved correctly.
- **Archive folder.** The app can read the Archive folder it creates beside your Q&A log.
- **Side questions.** `/btw` followed by a question now uses the model shown in the message box, shows when it is waiting to try again and why, and stops when you close its tab. In a new chat or a narrow window it says why it can't be used, instead of sending the question as an ordinary message.
- **Helper agents.** The Q&A log can still be saved after a helper agent reports back.
- **Approvals.** A quick second click can no longer approve something before you have read it, and an answered request no longer comes back.
- **More providers.** Amazon Bedrock, Azure, Google Vertex, Databricks and GitHub Copilot can be connected. They have not been tested with real accounts yet. OpenCode Go can be chosen in Connect.
- **Proxies.** The app uses your computer's own proxy settings, including setup scripts (PAC), automatic detection and SOCKS. Proxies that need a sign-in are not supported yet.
- **Updates.** Installing a new version replaces the background service of the old one. On Windows, the app no longer fails to start for up to a minute after an update.

## Download

| Platform | Package | Install |
| --- | --- | --- |
| Mac with Apple silicon | [App ZIP](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/OpenDiligence-{version}-macos-arm64.zip) | Extract the ZIP and move OpenDiligence.app to Applications. [Automated installation checks](https://github.com/Windrvnner-OSS/opendiligence/actions/runs/{run}) target macOS 15 on Apple silicon. |
| Windows x64 | [Setup EXE](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/OpenDiligence-{version}-windows-x64-setup.exe) | Run setup for your account and launch OpenDiligence from Start. |
| Linux x64 | [Debian package](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/OpenDiligence-{version}-linux-x64.deb) | On Ubuntu 24.04, run `sudo apt install ./OpenDiligence-{version}-linux-x64.deb` in the download folder. Launch from the app menu with an unlocked Secret Service keyring. |

Compare your download with [SHA256SUMS](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/SHA256SUMS). Quit the previous version and back up your work before installing.

**Updating from 0.1.2**

- **What was tested:** the new background service takes over from a running 0.1.2 service on Windows, Mac and Linux. The tests used builds made shortly before this release and did not cover the app window.
- **On a Mac**, macOS may ask for your password once after the update. Choose **Always Allow**. OpenDiligence reads its saved installation record, and macOS treats each version as a different app because the app has no Apple developer signature.
- **The first search in a deal can take longer.** Version 0.1.2 did not save the text of your documents, so the new version has to read each of them once.

The Mac app is ad hoc signed without Apple Developer ID or notarization. The Windows installer has no publisher signature. Your browser or operating system may block installation. Leave security protections in place and report any warning that prevents launch.

<details>
<summary><strong>Build the desktop app from source</strong></summary>

Build on the same operating system and processor type you plan to use. The [packaging script](https://github.com/Windrvnner-OSS/opendiligence/blob/{tag}/script/owner-test/build.py) builds the desktop app, its local service, the Excel workbook helper and both document engines. It downloads dependencies, fonts and browser components.

Install Git, Node.js 24, Bun 1.4.4, Python 3.11 or newer with setuptools, and rustup. Use the default Cargo target directories. Start with **one** of the two options below.

**Downloaded the source?** Extract [Source code (zip)](https://github.com/Windrvnner-OSS/opendiligence/archive/refs/tags/{tag}.zip) or [tar.gz](https://github.com/Windrvnner-OSS/opendiligence/archive/refs/tags/{tag}.tar.gz) into a new folder. Open a terminal in the extracted folder that contains `bun.lock`. On Windows, use a short path. The build needs a Git commit ID, which the archive omits. Run these commands only in that fresh copy. They create a local snapshot without uploading files or requiring a GitHub account.

```sh
git init
git config core.longpaths true
git add .
git -c user.name="Local build" -c user.email="build@example.invalid" commit -qm "OpenDiligence {version} local build"
```

**Prefer Git?** Clone the tag instead.

```sh
git clone --depth 1 --branch {tag} -c core.autocrlf=false -c core.longpaths=true https://github.com/Windrvnner-OSS/opendiligence.git
cd opendiligence
```

**For either option**, run these commands from the project root, then follow the instructions for your platform.

```sh
rustup toolchain install 1.99.1
bun install --frozen-lockfile
```

**Apple silicon Mac** — Install Xcode and its command line tools, CMake and NASM. In a native Apple silicon terminal, run the following from the repository root.

```sh
export RUSTUP_TOOLCHAIN=1.99.1
export GITHUB_SHA="$(git rev-parse HEAD)"
export OD_TARGET=macos-arm64
export OD_OUTPUT="$PWD/dist"
python3 script/owner-test/build.py
```

**Windows x64** — Use PowerShell 7.4 or newer with the x64 Visual Studio C++ developer environment, Windows SDK and CMake. Use a short checkout path.

```powershell
$env:RUSTUP_TOOLCHAIN = "1.99.1"
$env:GITHUB_SHA = git rev-parse HEAD
$env:OD_TARGET = "windows-x64"
$env:OD_OUTPUT = Join-Path $PWD.Path "dist"
python script/owner-test/build.py
```

**Ubuntu 24.04 x64** — Install `build-essential` and `curl`. The first command below uses `sudo` to install the [Linux build dependencies](https://github.com/Windrvnner-OSS/opendiligence/blob/{tag}/script/owner-test/linux.sh).

```sh
bash script/owner-test/linux.sh setup
export RUSTUP_TOOLCHAIN=1.99.1
export GITHUB_SHA="$(git rev-parse HEAD)"
export OD_TARGET=linux-x64
export OD_OUTPUT="$PWD/dist"
bash script/owner-test/linux.sh run python3 script/owner-test/build.py
```

Open `dist` in the checkout to find the Mac ZIP, Windows installer or Debian package for your platform, along with `SHA256SUMS` and `result.json`. See the [tagged build workflow](https://github.com/Windrvnner-OSS/opendiligence/blob/{tag}/.github/workflows/owner-test.yml) for the exact compiler settings and automated checks.

</details>

## Try it with a sample deal

1. Choose an authorized provider or a custom endpoint and a model with tool support. Open a deal folder, then grant access to the files you want the agent to use. You can remove the project from the app without deleting those files.
2. Ask a question about a document and follow its citation to the workbook cell, PDF page or line. If you remove a file from the deal, your chats go on, but can no longer open it.
3. Confirm a **disposable copy** of a Q&A workbook and its sheet. Ask for unresolved questions and review the proposed edits. Before overwriting the confirmed log, OpenDiligence archives the original file beside it. Restore checks for later edits. Keep Auto Accept off if you want to approve each batch yourself.
4. Add a file and ask what changed. Tracking runs locally. AI review runs on request. Try a cash-flow sensitivity on selected inputs and check the assumptions, units and source figures.

For a rotated key, use **Settings → Providers → Replace API key**. If you signed out, select **Sign in again** and enter a valid key for the same provider and endpoint. Retry requests that failed while the key was invalid. Your work stays on the device.

## Beta limits

Your chosen provider receives prompts and relevant content and may charge for usage. Check calculations, citations, partial reads and proposed edits before relying on them. You control communications with the counterparty.

North offers browser sign-in and manual token entry. If a site requires a separate popup or a blocking dialog, use the manual option. Tests used controlled providers. Live provider sign-in, Finder handling of downloaded apps and the permissions on a Windows Archive copy remain unverified.

[Source `{sha}`](https://github.com/Windrvnner-OSS/opendiligence/commit/{sha}) · [Native builds and installed checks](https://github.com/Windrvnner-OSS/opendiligence/actions/runs/{run}) · [Earlier Aurora comparison](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/Aurora-Comparison.pdf) · [Report an issue](https://github.com/Windrvnner-OSS/opendiligence/issues/new)

Please omit API keys, deal data and private logs from issue reports.
