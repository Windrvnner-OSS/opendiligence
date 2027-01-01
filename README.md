# OpenDiligence

OpenDiligence is a desktop app for **investment banking and credit due diligence**. Review a data room, reconcile figures across financial models and deal documents, and draft follow-up questions. Open the sources beside the conversation to check the evidence.

## Install

Download the **OpenDiligence 0.1.4 Beta** installer for your platform from [Releases](https://github.com/Windrvnner-OSS/opendiligence/releases). Each release includes installation instructions and SHA-256 checksums.

- **macOS on Apple silicon** — Extract the ZIP and move OpenDiligence.app to Applications.
- **Windows x64** — Run the setup EXE and launch OpenDiligence from Start.
- **Linux x64** — On Ubuntu 24.04, install the `.deb` using the command in the release notes. Launch from the app menu with an unlocked Secret Service keyring.

The Windows installer and Mac app lack commercial signatures. Leave security protections in place if installation is blocked. The installers include LibreOffice.

**Upgrading from 0.1.4 RC1 or RC2?** Download the beta directly from Releases. The update checker in those builds ranks RC2 above the beta. If you already use RC2, the beta has the same app features and fixes.

For future updates, **Settings → About → Check for updates** opens GitHub when it finds a newer version for your platform. You install updates manually.

## Connect a provider

In **Connect**, choose your provider, check the endpoint and sign in. Pick a model that supports tools. OpenDiligence locks the provider and endpoint across all deals and never falls back to another provider. You can switch models on that connection. Changing the provider or endpoint requires reinstalling OpenDiligence.

For a rotated key, use **Settings → Providers → Replace API key** where available.

For **Cohere North**, enter your HTTPS instance URL. If the API is separate, enter the full sign-in URL and the exact **North API base URL**, without `/v1/chat`. Use the integrated browser, paste a North API token or use email and password if your deployment supports basic authentication.

## Security and deal access

**Project and chat access.** Each project has its own chats and file permissions. A selected folder includes new files. You can also attach a document to just one chat. Removing file access stops the built-in file tools from reopening it. Text already in a chat stays there.

**Data privacy and retention.** OpenDiligence sends prompts and relevant document content to your provider. Its policies and your account or deployment terms govern processing and retention. Removing a project clears its local search cache or warns you if deletion fails. Reopening the folder restores chats and file access settings. With North, supported files can also be uploaded in full to **My Files** and reused by the same account across projects. Removing the project leaves those uploads in North. See the [security guide](./SECURITY.md) for web access, integrations and workbook macros.

**User responsibility.** You assume full responsibility for ensuring that you are authorized to share data with your selected provider and that your use of OpenDiligence complies with all applicable laws, regulations, firm policies, contractual obligations and client confidentiality requirements.

## Review a deal

1. Open the deal folder as a project. In **Project Settings → Agent file access**, select the files or folders to include.
2. Use **Plan** to outline a review or **Analyze** to investigate a question. Search PDFs, Word documents (`.docx`), PowerPoint slides (`.pptx`) and Excel workbooks. Open citations beside the chat to check the evidence.
3. Ask what changed after adding files. You can also ask the assistant to schedule a review and manage it on the **Automations** page.

### Work with Excel

- **Test assumptions.** In **Analyze**, ask how changing an input affects a selected or attached Excel model. LibreOffice Calc recalculates a private copy. Check the baseline against Excel and review any warnings before relying on the results.
- **Track questions.** In **Project Settings → Q&A log**, choose a copy of an existing `.xlsx` workbook and confirm the sheet and columns, or create a log in a selected folder. Ask **Analyze** to draft questions or match replies from a returned copy. Review and approve each batch before saving. OpenDiligence archives the previous workbook beside the log before overwriting it.

### Investment banking

> Why does EBITDA differ between the management presentation and the financial model? Reconcile the adjustments, cite the relevant pages and cells, and draft a question for the seller about any unexplained difference.

### Credit

> Which EBITDA add-backs does the credit agreement permit for the leverage covenant? Compare them with the borrower’s compliance certificate. Cite the relevant clauses and flag any adjustments that need support.

## Try a sample deal

The [Aurora Eggs guide](./docs/evaluations/aurora/REPRODUCE.md) uses public sample files from Artificial Analysis. Start with 146 files, introduce one new document and see which conclusions change. The guide links to an earlier beta. The 19 December 2026 comparison used a pre-beta build.

[Read the results from three runs](./docs/evaluations/aurora/README.md) · [View the two-page report](./docs/evaluations/aurora/Aurora-Comparison.pdf) · [Report an issue](https://github.com/Windrvnner-OSS/opendiligence/issues/new)

## Build from source

Build the `dev` branch on the platform you plan to use. Install Git, Node.js 24, Bun 1.4.4, Python 3.11 or newer with setuptools, rustup and the tools listed below for your platform. Use the default Cargo target directories. The [packaging script](./script/owner-test/build.py) downloads LibreOffice, fonts, browser components and other dependencies.

```sh
git clone --depth 1 --branch dev -c core.autocrlf=false -c core.longpaths=true https://github.com/Windrvnner-OSS/opendiligence.git
cd opendiligence
rustup toolchain install 1.99.1
bun install --frozen-lockfile
```

Local builds default to package version `0.0.0` when `OD_PACKAGE_VERSION` is unset. To build a specific release, follow the source instructions in its [release notes](./CHANGELOG.md) for the matching tag and version.

From the repository root, run the commands for your platform. They set `OD_ENGINES` to a fresh path outside the checkout. The script builds the engines only if this folder doesn’t exist.

**Apple silicon Mac** — Install Xcode and its command line tools, CMake and NASM. Use a native Apple silicon terminal.

```sh
export RUSTUP_TOOLCHAIN=1.99.1
export GITHUB_SHA="$(git rev-parse HEAD)"
export OD_TARGET=macos-arm64
export OD_OUTPUT="$PWD/dist"
export OD_ENGINES="$(mktemp -d /tmp/od.XXXXXXXX)/engines"
python3 script/owner-test/build.py
```

**Windows x64** — Use PowerShell 7.4 or newer with the x64 Visual Studio C++ developer environment, Windows SDK and CMake. Install 7-Zip and put `7z.exe` on `PATH`. Use a short checkout path.

```powershell
$env:RUSTUP_TOOLCHAIN = "1.99.1"
$env:GITHUB_SHA = git rev-parse HEAD
$env:OD_TARGET = "windows-x64"
$env:OD_OUTPUT = Join-Path $PWD.Path "dist"
$env:OD_ENGINES = Join-Path ([IO.Directory]::CreateTempSubdirectory().FullName) "engines"
python script/owner-test/build.py
```

**Ubuntu 24.04 x64** — Install `build-essential`, `bzip2` and `curl`. The first command below uses `sudo` to install the [Linux build dependencies](./script/owner-test/linux.sh).

```sh
bash script/owner-test/linux.sh setup
export RUSTUP_TOOLCHAIN=1.99.1
export GITHUB_SHA="$(git rev-parse HEAD)"
export OD_TARGET=linux-x64
export OD_OUTPUT="$PWD/dist"
export OD_ENGINES="$(mktemp -d /tmp/od.XXXXXXXX)/engines"
bash script/owner-test/linux.sh run python3 script/owner-test/build.py
```

Look in `dist` for the Mac ZIP, Windows installer or Debian package, plus `SHA256SUMS` and `result.json`. See the [native build workflow](./.github/workflows/owner-test.yml) for compiler settings and automated checks.

---

Built on [OpenCode](https://github.com/anomalyco/opencode)
