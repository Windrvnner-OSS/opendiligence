# OpenDiligence

OpenDiligence is a desktop app for **investment banking and credit due diligence**. Review a data room, reconcile figures across financial models and deal documents, and draft follow-up questions. Open the sources beside the conversation to check the evidence.

## Install

[Download OpenDiligence v0.1.2 Beta](https://github.com/Windrvnner-OSS/opendiligence/releases/tag/v0.1.2-beta) for macOS (Apple silicon), Windows x64 or Linux x64. The release notes include installation instructions, signing details and checksums. This beta can update a confirmed Excel Q&A log. Try it on a copy first.

On the [Releases page](https://github.com/Windrvnner-OSS/opendiligence/releases), choose an **OpenDiligence** beta. LibreOffice is a build dependency. If you [build from source](#build-from-source), the script downloads it automatically.

## Security and deal access

**One AI provider per installation.** During setup, you choose a provider and endpoint. OpenDiligence locks that connection across all deals to prevent accidental disclosure to another provider. If the connection fails, the app never falls back to another provider.

You can switch models on that connection and replace an API key in Settings. Changing the provider or endpoint requires reinstalling OpenDiligence.

**Configurable file access for each deal.** You choose which files and folders the AI can read in each project. You can change that selection at any time in Project Settings.

**Deal isolation.** Each project has its own chat history and file permissions. A chat in Deal A cannot read Deal B’s conversations or access files shared only with Deal B.

**Data privacy and retention.** OpenDiligence sends your prompts and relevant document content to your selected AI provider. The provider’s privacy and data retention policies, together with any terms specific to your account or deployment, govern how that data is processed, stored and retained. The app keeps the text it reads from a deal’s documents on your computer to make searches faster, and deletes it when you remove the deal.

**User responsibility.** You assume full responsibility for ensuring that you are authorized to share data with your selected provider and that your use of OpenDiligence complies with all applicable laws, regulations, firm policies, contractual obligations and client confidentiality requirements.

## Review a deal

1. Connect to your provider and choose a model that supports tools.
2. Open a project for the deal. In **Project Settings → Agent file access**, select the files or folders to include.
3. Use **Plan** to outline a review or **Analyze** to investigate a question. You can add sources to the same chat as new documents arrive.

### Investment banking

> Why does EBITDA differ between the management presentation and the financial model? Reconcile the adjustments, cite the relevant pages and cells, and draft a question for the seller about any unexplained difference.

### Credit

> Which EBITDA add-backs does the credit agreement permit for the leverage covenant? Compare them with the borrower’s compliance certificate. Cite the relevant clauses and flag any adjustments that need support.

## Try a sample deal

[Set up the Aurora Eggs data room](https://github.com/Windrvnner-OSS/opendiligence/blob/dev/docs/evaluations/aurora/REPRODUCE.md) using public sample files from Artificial Analysis. Start with 146 files, introduce one new document and see which conclusions change.

[Read the results from three runs](https://github.com/Windrvnner-OSS/opendiligence/blob/dev/docs/evaluations/aurora/README.md) · [Download the two-page report](https://github.com/Windrvnner-OSS/opendiligence/raw/dev/docs/evaluations/aurora/Aurora-Comparison.pdf) · [Report an issue](https://github.com/Windrvnner-OSS/opendiligence/issues/new)

## Build from source

Build the `dev` branch on the platform you plan to use. Install Git, Node.js 24, Bun 1.4.4, Python 3.11 or newer with setuptools, rustup and the tools listed below for your platform. Use the default Cargo target directories. The [packaging script](./script/owner-test/build.py) downloads LibreOffice, fonts, browser components and other dependencies.

```sh
git clone --depth 1 --branch dev -c core.autocrlf=false -c core.longpaths=true https://github.com/Windrvnner-OSS/opendiligence.git
cd opendiligence
rustup toolchain install 1.99.1
bun install --frozen-lockfile
```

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

Look in `dist` for the Mac ZIP, Windows installer or Debian package and `SHA256SUMS`. See the [native build workflow](./.github/workflows/owner-test.yml) for compiler settings and automated checks.

---

Built on [OpenCode](https://github.com/anomalyco/opencode)
