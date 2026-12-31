OpenDiligence {version} · [Source `{sha}`](https://github.com/Windrvnner-OSS/opendiligence/commit/{sha})

This release candidate focuses on provider compatibility, usability and improvements to the desktop application.

### What's new

- **Model pricing** — Automatic cost estimates for manually added and discovered models where pricing information is unavailable, using the bundled pricing catalog.
- **Update checking** — Check for new versions directly from Settings.
- **Provider compatibility** — Improved Cohere North integration, including enterprise authentication, session renewal, tool calling and document handling.
- **Diagnostics** — Improved provider error reporting and added troubleshooting tools for custom deployments.
- **Settings** — Improved consistency, wording and layout across the application.

### Downloads

| Platform | Package | Install |
| --- | --- | --- |
| Mac with Apple silicon | [App ZIP](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/OpenDiligence-{version}-macos-arm64.zip) | Extract the ZIP and move OpenDiligence.app to Applications. [Automated installation checks][macos-arm64] target macOS 15 on Apple silicon. |
| Windows x64 | [Setup EXE](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/OpenDiligence-{version}-windows-x64-setup.exe) | Run setup for your account and launch OpenDiligence from Start. [Automated installation checks][windows-x64] |
| Linux x64 | [Debian package](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/OpenDiligence-{version}-linux-x64.deb) | On Ubuntu 24.04, run `sudo apt install ./OpenDiligence-{version}-linux-x64.deb` in the download folder. Launch from the app menu with an unlocked Secret Service keyring. [Automated installation checks][linux-x64] |

{availability}Compare your download with [SHA256SUMS](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/SHA256SUMS). Quit the previous version and back up your work before installing.

### Known limitations

- Not all functionality has been tested in a live environment.
- Existing spreadsheet calculation compatibility limitations remain.
- Windows and macOS installers are not commercially signed.

**Updating from 0.1.2**

- **What was tested:** the new background service takes over from a running 0.1.2 service on Windows, Mac and Linux. The tests used builds made shortly before this release and did not cover the app window.
- **On a Mac**, macOS may ask for your password once after the update. Choose **Always Allow**. OpenDiligence reads its saved installation record, and macOS treats each version as a different app because the app has no Apple developer signature.
- **The first search in a deal can take longer.** Version 0.1.2 did not save the text of your documents, so the new version has to read each of them once.

The Mac app is ad hoc signed without Apple Developer ID or notarization. The Windows installer has no publisher signature. Your browser or operating system may block installation. Leave security protections in place and report any warning that prevents launch.

<details>
<summary><strong>Build the desktop app from source</strong></summary>

Build on the same operating system and processor type you plan to use. The [packaging script](https://github.com/Windrvnner-OSS/opendiligence/blob/{tag}/script/owner-test/build.py) builds the desktop app, its local service, the Excel workbook helper and both document engines. It downloads LibreOffice, fonts, browser components and other dependencies.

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

**For either option**, run these commands from the project root, then follow the instructions for your platform. Each build needs a fresh `OD_ENGINES` path. The commands below create a temporary parent folder and leave the `engines` folder for the build to create.

```sh
rustup toolchain install 1.99.1
bun install --frozen-lockfile
```

**Apple silicon Mac** — Install Xcode and its command line tools, CMake and NASM. In a native Apple silicon terminal, run the following from the repository root.

```sh
export RUSTUP_TOOLCHAIN=1.99.1
export OD_PACKAGE_VERSION="{version}"
export GITHUB_SHA="$(git rev-parse HEAD)"
export OD_TARGET=macos-arm64
export OD_OUTPUT="$PWD/dist"
export OD_ENGINES="$(mktemp -d /tmp/od.XXXXXXXX)/engines"
python3 script/owner-test/build.py
```

**Windows x64** — Use PowerShell 7.4 or newer with the x64 Visual Studio C++ developer environment, Windows SDK and CMake. Install 7-Zip and put `7z.exe` on `PATH`. Use a short checkout path.

```powershell
$env:RUSTUP_TOOLCHAIN = "1.99.1"
$env:OD_PACKAGE_VERSION = "{version}"
$env:GITHUB_SHA = git rev-parse HEAD
$env:OD_TARGET = "windows-x64"
$env:OD_OUTPUT = Join-Path $PWD.Path "dist"
$env:OD_ENGINES = Join-Path ([IO.Directory]::CreateTempSubdirectory().FullName) "engines"
python script/owner-test/build.py
```

**Ubuntu 24.04 x64** — Install `build-essential`, `bzip2` and `curl`. The first command below uses `sudo` to install the [Linux build dependencies](https://github.com/Windrvnner-OSS/opendiligence/blob/{tag}/script/owner-test/linux.sh).

```sh
bash script/owner-test/linux.sh setup
export RUSTUP_TOOLCHAIN=1.99.1
export OD_PACKAGE_VERSION="{version}"
export GITHUB_SHA="$(git rev-parse HEAD)"
export OD_TARGET=linux-x64
export OD_OUTPUT="$PWD/dist"
export OD_ENGINES="$(mktemp -d /tmp/od.XXXXXXXX)/engines"
bash script/owner-test/linux.sh run python3 script/owner-test/build.py
```

Open `dist` in the checkout to find the Mac ZIP, Windows installer or Debian package for your platform, along with `SHA256SUMS` and `result.json`. See the [tagged build workflow](https://github.com/Windrvnner-OSS/opendiligence/blob/{tag}/.github/workflows/owner-test.yml) for the exact compiler settings and automated checks.

</details>

[Earlier Aurora comparison](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/Aurora-Comparison.pdf) · [Report an issue](https://github.com/Windrvnner-OSS/opendiligence/issues/new)

Please omit API keys, deal data and private logs from issue reports.
