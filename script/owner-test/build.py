"""Build one native package from a clean checkout. No signing or release steps."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.request import urlopen

from package_metadata import PACKAGE_VERSIONS, SERVICE_VERSION, package_name

ROOT = Path(__file__).resolve().parents[2]
DESK = ROOT / "packages/desktop"
WIN = sys.platform == "win32"
MAC = sys.platform == "darwin"
EXT = ".exe" if WIN else ""
ARCH = "arm64" if MAC else "x64"
OS = {"darwin": "macos", "win32": "windows", "linux": "linux"}[sys.platform]


def run(*args, cwd=ROOT):
    print("Running", args[0], *args[1:3], flush=True)
    subprocess.run(args, cwd=cwd, check=True)


def output(*args, cwd=ROOT):
    return subprocess.check_output(args, cwd=cwd, text=True).strip()


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_backend(backend, candidate):
    expected = {
        "--version": f"OpenDiligence {SERVICE_VERSION} {sys.platform}-{ARCH}",
        "--office-sha256": os.environ["OPENDILIGENCE_OFFICE_SHA256"],
    }
    if candidate == "X":
        expected["--workbook-sha256"] = os.environ["OPENDILIGENCE_WORKBOOK_SHA256"]
    failures = []
    for option, value in expected.items():
        probe = subprocess.run([backend, option], capture_output=True, timeout=30)
        actual = probe.stdout.strip()
        if probe.returncode or actual != value.encode():
            # Report the distinction between skipped entry, absent pin and wrong digest
            # without logging untrusted child output.
            kind = "empty" if not probe.stdout else "blank" if not actual else "unexpected"
            failures.append(f"{option} exit={probe.returncode} {kind} output ({len(probe.stdout)} bytes)")
        else:
            print(f"Verified backend {option} {value}", flush=True)
    forbidden = subprocess.run([backend, "run"], capture_output=True, timeout=30)
    if forbidden.returncode != 1 or forbidden.stdout:
        failures.append(f"unsupported command exit={forbidden.returncode}, stdout={len(forbidden.stdout)} bytes")
    if failures:
        raise ValueError("Backend identity checks failed: " + ", ".join(failures))


def verify_host(sha):
    target = f"{OS}-{ARCH}"
    machines = {"arm64": ("arm64", "aarch64"), "x64": ("amd64", "x86_64")}
    rust = "aarch64" if MAC else "x86_64"
    if (os.environ["OD_TARGET"] != target or platform.machine().lower() not in machines[ARCH]
            or output("bun", "-p", "process.arch") != ARCH
            or f"host: {rust}-" not in output("rustc", "-vV", cwd=DESK)
            or output("git", "rev-parse", "HEAD") != sha):
        raise ValueError("Wrong source revision or non-native toolchain")
    print(target, sha, flush=True)


def renderer_version(kind):
    browser = kind == "browser"
    installer = DESK / ("crates/browser-pane/src/installer.rs" if browser else "features/office/src/engine/installer.rs")
    revision = re.search(r"const (?:OFFICE_)?ENGINE_REVISION: u32 = (\d+);", installer.read_text()).group(1)
    lock = (DESK / f"apps/{kind}-engine/Cargo.lock").read_text()
    package = "cef-dll-sys" if browser else "betteroffice-opc"
    version = re.search(r'name = "' + package + r'"\nversion = "([^"]+)"', lock).group(1).split("+")[-1]
    return f"{version}-{revision}"


def renderer(kind, work, engines):
    folder = DESK / f"apps/{kind}-engine/scripts"
    dest = engines / kind
    dest.mkdir(parents=True)
    browser = kind == "browser"
    opts = ["--component", "combined"] if browser else []
    package = work / kind
    if WIN:
        run("pwsh", "-NoProfile", "-File", folder / "package-windows.ps1", "-Arch", ARCH,
            "-Out", package, "-StageOnly", cwd=DESK)
        bundle = f"OpenCode {kind.title()} Engine"
        shutil.move(package / f"stage-{ARCH}" / bundle, dest / bundle)
    elif MAC:
        archive = package.with_suffix(".zip")
        recipe = "package-release.sh" if browser else "package-macos.sh"
        run("bash", folder / recipe, "--arch", ARCH, *opts, "--assemble-only", archive, cwd=DESK)
        run("/usr/bin/ditto", "-x", "-k", archive, dest)
    else:
        run("bash", folder / "package-linux.sh", "--arch", ARCH, *opts, package, cwd=DESK)
        archive, = package.glob("*.tar.zst")
        run("tar", "--zstd", "-xf", archive, "-C", dest)
    (dest / "version").write_text(renderer_version(kind) + "\n")


def fonts(engines):
    source = (DESK / "crates/office-protocol/src/cjk.rs").read_text()
    url = re.search(r'const BASE_URL: &str = "([^"]+)"', source).group(1)
    version = re.search(r'const VERSION: &str = "([^"]+)"', source).group(1)
    dest = engines / "fonts" / version
    dest.mkdir(parents=True)
    for name, size, sha in re.findall(r'\("([^"]+)", ([\d_]+), "([0-9a-f]{64})"\)', source):
        with urlopen(f"{url}/{name}", timeout=90) as response:
            data = response.read(int(size) + 1)
        if len(data) != int(size) or hashlib.sha256(data).hexdigest() != sha:
            raise ValueError(f"Unexpected BetterOffice font bytes for {name}")
        (dest / name).write_bytes(data)


def build(work, dest, candidate):
    engines = work / "engines"
    os.environ.update(OPENCODE_VERSION=SERVICE_VERSION, OPENCODE_CHANNEL="latest",
                      OPENCODE_CLI_VERSION=SERVICE_VERSION, OPENCODE_RUNE_VERSION=PACKAGE_VERSIONS[candidate],
                      OPENCODE_RUNE_BUILD_CHANNEL="stable", OPENDILIGENCE_ENGINES=str(engines),
                      CEF_PATH=str(work / "cef"))
    os.environ.pop("OPENDILIGENCE_WORKBOOK_SHA256", None)
    renderer("office", work, engines)
    office = engines / "office" / ("OpenCode Office Engine.app/Contents/MacOS" if MAC else "OpenCode Office Engine")
    os.environ["OPENDILIGENCE_OFFICE_SHA256"] = digest(office / ("opencode-office-engine" + EXT))
    engine = ROOT / "packages/core/workbook"
    if candidate == "X":
        run("cargo", "test", "--locked", cwd=engine)
        run("cargo", "build", "--release", "--locked", cwd=engine)
        helper = "opencode-workbook" + EXT
        shutil.copy2(engine / "target/release" / helper, office / helper)
        os.environ["OPENDILIGENCE_WORKBOOK_SHA256"] = digest(office / helper)
    elif candidate != "F" or engine.exists():
        raise ValueError("F must have no workbook writer")
    cli = ROOT / "packages/cli"
    run("bun", "run", "build", "--single", "--skip-install", "--skip-web-ui", cwd=cli)
    target = "darwin" if MAC else OS
    backend = cli / f"dist/cli-{target}-{ARCH}/bin" / ("opencode" + EXT)
    verify_backend(backend, candidate)
    os.environ["OPENCODE_RUNE_CLI_BIN"] = str(backend)
    renderer("browser", work, engines)
    fonts(engines)
    if WIN:
        run("pwsh", "-NoProfile", "-File", "script/owner-test/windows.ps1")
    elif MAC:
        run("bash", "script/owner-test/macos.sh")
    else:
        run("cargo", "build", "--locked", "--profile", "release-thin", "-p", "opencode-desktop", cwd=DESK)
        run("bash", "apps/desktop/scripts/package-linux.sh", DESK / "target/release-thin/opencode-desktop",
            dest, "--deb", cwd=DESK)
    package = dest / package_name(candidate, OS, ARCH)
    if package.is_symlink() or not package.is_file() or not package.stat().st_size:
        raise ValueError("Missing test package")
    return package


def main():
    sha = os.environ["GITHUB_SHA"]
    candidate = os.environ["OD_CANDIDATE"]
    verify_host(sha)
    dest = Path(os.environ["OD_OUTPUT"])
    if not dest.is_absolute():
        raise ValueError("Expected absolute output directory")
    dest.mkdir(parents=True)
    with tempfile.TemporaryDirectory(prefix="od-") as temp:
        package = build(Path(temp), dest, candidate)
    result = dict(candidate=candidate, sha=sha, arch=ARCH, version=PACKAGE_VERSIONS[candidate],
                  service_version=SERVICE_VERSION, package=package.name,
                  size=package.stat().st_size, sha256=digest(package), publisher_signed=False,
                  notarized=False, installed_test="separate job")
    (dest / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    (dest / "SHA256SUMS").write_text(result["sha256"] + "  " + package.name + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
