OpenDiligence {version} · [Source `e24fa301c36`](https://github.com/Windrvnner-OSS/opendiligence/commit/{sha})

This release candidate addresses provider compatibility and error reporting issues identified during RC1 testing.

### Changes since RC1

- **Tool compatibility** — Improved tool definitions and execution when using local and hosted tools together.
- **Error reporting** — Preserve provider error messages and tool rejection explanations to make troubleshooting easier.

### Downloads

| Platform | Package | Installation |
|---|---|---|
| macOS Apple silicon | [App ZIP](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/OpenDiligence-{version}-macos-arm64.zip) | Extract the ZIP and move OpenDiligence.app to Applications. <!-- [checks][macos-arm64] --> |
| Windows x64 | [Setup EXE](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/OpenDiligence-{version}-windows-x64-setup.exe) | Run setup for your account and launch OpenDiligence from Start. <!-- [checks][windows-x64] --> |
| Linux x64 | [Debian package](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/OpenDiligence-{version}-linux-x64.deb) | On Ubuntu 24.04, run `sudo apt install ./OpenDiligence-{version}-linux-x64.deb` in the download folder. Launch from the app menu with an unlocked Secret Service keyring. <!-- [checks][linux-x64] --> |

{availability}Quit the previous version and back up your work before installing.

[SHA256 checksums](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/SHA256SUMS) · [Automated installation checks](https://github.com/Windrvnner-OSS/opendiligence/actions/runs/53030574958)

### Known limitations

- Not all functionality has been tested in a live environment.
- Existing spreadsheet calculation compatibility limitations remain.
- Windows and macOS installers are not commercially signed.

Your browser or operating system may block installation. Leave security protections in place and report any warning that prevents launch.

<details>
<summary><strong>Build the desktop app from source</strong></summary>

Build on the same operating system and processor type you plan to use. The [packaging script](https://github.com/Windrvnner-OSS/opendiligence/blob/{tag}/script/owner-test/build.py) builds the desktop app, its local service, the Excel workbook helper and both document engines. It downloads LibreOffice, fonts, browser components and other dependencies.

Install Git, Node.js 24, Bun 1.4.4, Python 3.11 or newer with setuptools, and rustup. Use the default Cargo target directories.

**Option 1 — Download the source**

Extract [Source code (ZIP)](https://github.com/Windrvnner-OSS/opendiligence/archive/refs/tags/{tag}.zip) or [tar.gz](https://github.com/Windrvnner-OSS/opendiligence/archive/refs/tags/{tag}.tar.gz) into a new folder.

Open a terminal in the extracted folder containing `bun.lock`. On Windows, use a short path.

The build requires a Git commit ID, which the archive omits. Run these commands only in that fresh copy to create a local snapshot without uploading files or requiring a GitHub account.

```sh
git init
git config core.longpaths true
git add .
git -c user.name="Local build" -c user.email="build@example.invalid" commit -qm "OpenDiligence {version} local build"
```

**Option 2 — Clone the release tag**

```sh
git clone --depth 1 --branch {tag} -c core.autocrlf=false -c core.longpaths=true https://github.com/Windrvnner-OSS/opendiligence.git
cd opendiligence
```

**Common setup**

For either option, run these commands from the project root.

```sh
rustup toolchain install 1.99.1
bun install --frozen-lockfile
```

Each build requires a fresh `OD_ENGINES` path. The following commands create a temporary parent folder and leave the `engines` folder for the build to create.

**Apple silicon Mac**

Install Xcode and its command line tools, CMake and NASM. In a native Apple silicon terminal, run the following from the repository root.

```sh
export RUSTUP_TOOLCHAIN=1.99.1
export OD_PACKAGE_VERSION="{version}"
export GITHUB_SHA="$(git rev-parse HEAD)"
export OD_TARGET=macos-arm64
export OD_OUTPUT="$PWD/dist"
export OD_ENGINES="$(mktemp -d /tmp/od.XXXXXXXX)/engines"
python3 script/owner-test/build.py
```

**Windows x64**

Use PowerShell 7.4 or newer with the x64 Visual Studio C++ developer environment, Windows SDK and CMake. Install 7-Zip and put `7z.exe` on `PATH`. Use a short checkout path.

```powershell
$env:RUSTUP_TOOLCHAIN = "1.99.1"
$env:OD_PACKAGE_VERSION = "{version}"
$env:GITHUB_SHA = git rev-parse HEAD
$env:OD_TARGET = "windows-x64"
$env:OD_OUTPUT = Join-Path $PWD.Path "dist"
$env:OD_ENGINES = Join-Path ([IO.Directory]::CreateTempSubdirectory().FullName) "engines"
python script/owner-test/build.py
```

**Ubuntu 24.04 x64**

Install `build-essential`, `bzip2` and `curl`. The first command uses `sudo` to install the [Linux build dependencies](https://github.com/Windrvnner-OSS/opendiligence/blob/{tag}/script/owner-test/linux.sh).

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

Open `dist` in the checkout to find the package for your platform, along with `SHA256SUMS` and `result.json`.

See the [tagged build workflow](https://github.com/Windrvnner-OSS/opendiligence/blob/{tag}/.github/workflows/owner-test.yml) for compiler settings and automated checks.

</details>

[Full changelog](https://github.com/Windrvnner-OSS/opendiligence/compare/v0.1.4-rc.1...{tag}) · [Earlier Aurora comparison](https://github.com/Windrvnner-OSS/opendiligence/releases/download/{tag}/Aurora-Comparison.pdf) · [Report an issue](https://github.com/Windrvnner-OSS/opendiligence/issues/new)

Please omit API keys, deal data and private logs from issue reports.

### Assets

- `Aurora-Comparison.pdf`
- `OpenDiligence-{version}-linux-x64.deb` <!-- [checks][linux-x64] -->
- `OpenDiligence-{version}-macos-arm64.zip` <!-- [checks][macos-arm64] -->
- `OpenDiligence-{version}-windows-x64-setup.exe` <!-- [checks][windows-x64] -->
- `SHA256SUMS`
- Source code (zip)
- Source code (tar.gz)
