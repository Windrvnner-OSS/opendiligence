"""Build one native package from a clean checkout. macOS bundles get ad-hoc signatures only; no publisher signing or release steps."""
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

from package_metadata import PACKAGE_VERSION, package_name, service_version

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


MACHO = {b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"}


def adhoc_sign(bundle):
    # Without a bundle signature, a downloaded app reads as "damaged" to Gatekeeper. An ad-hoc one
    # lets users choose Open Anyway. Sign inside-out: Mach-O files, then nested bundles, then the bundle.
    walk = [(Path(top), dirs, files) for top, dirs, files in os.walk(bundle)]
    files = [top / name for top, _, names in walk for name in names if not (top / name).is_symlink()]
    nested = [top / name for top, dirs, _ in walk for name in dirs
              if name.endswith((".app", ".framework")) and not (top / name).is_symlink()]
    for path in [*filter(is_macho, files), *sorted(nested, key=lambda path: len(path.parts), reverse=True), bundle]:
        run("codesign", "--force", "--sign", "-", path)
    run("codesign", "--verify", "--deep", "--strict", bundle)


def is_macho(path):
    with path.open("rb") as stream:
        return stream.read(4) in MACHO


def verify_backend(backend):
    expected = {
        "--version": f"OpenDiligence {os.environ['OPENCODE_VERSION']} {sys.platform}-{ARCH}",
        "--office-sha256": os.environ["OPENDILIGENCE_OFFICE_SHA256"],
        "--workbook-sha256": os.environ["OPENDILIGENCE_WORKBOOK_SHA256"],
    }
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


def build_office(work, engines):
    renderer("office", work, engines)
    office = engines / "office" / ("OpenCode Office Engine.app/Contents/MacOS" if MAC else "OpenCode Office Engine")
    engine = ROOT / "packages/core/workbook"
    run("cargo", "test", "--locked", cwd=engine)
    run("cargo", "build", "--release", "--locked", cwd=engine)
    helper = "opencode-workbook" + EXT
    shutil.copy2(engine / "target/release" / helper, office / helper)
    # Signing rewrites the binaries, so it comes before the digests the service pins.
    if MAC:
        adhoc_sign(office.parent.parent)


def build_engines(work, engines):
    build_office(work, engines)
    renderer("browser", work, engines)
    if MAC:
        adhoc_sign(engines / "browser" / "OpenCode Browser Engine.app")
    fonts(engines)


def build_service(work, sha, make_engines):
    engines = Path(os.environ["OD_ENGINES"])
    version = service_version(sha)
    os.environ.update(OPENCODE_VERSION=version, OPENCODE_CHANNEL="latest",
                      OPENCODE_CLI_VERSION=version, OPENCODE_RUNE_VERSION=PACKAGE_VERSION,
                      OPENCODE_RUNE_BUILD_CHANNEL="stable", OPENDILIGENCE_ENGINES=str(engines),
                      CEF_PATH=str(work / "cef"))
    # The workflow restores finished engines when nothing they are built from has changed.
    if not engines.exists():
        make_engines(work, engines)
    office = engines / "office" / ("OpenCode Office Engine.app/Contents/MacOS" if MAC else "OpenCode Office Engine")
    os.environ["OPENDILIGENCE_OFFICE_SHA256"] = digest(office / ("opencode-office-engine" + EXT))
    os.environ["OPENDILIGENCE_WORKBOOK_SHA256"] = digest(office / ("opencode-workbook" + EXT))
    cli = ROOT / "packages/cli"
    run("bun", "run", "build", "--single", "--skip-install", "--skip-web-ui", cwd=cli)
    target = "darwin" if MAC else OS
    backend = cli / f"dist/cli-{target}-{ARCH}/bin" / ("opencode" + EXT)
    verify_backend(backend)
    return engines, backend


def build(work, dest, sha):
    _, backend = build_service(work, sha, build_engines)
    os.environ["OPENCODE_RUNE_CLI_BIN"] = str(backend)
    if WIN:
        run("pwsh", "-NoProfile", "-File", "script/owner-test/windows.ps1")
    elif MAC:
        run("bash", "script/owner-test/macos.sh")
    else:
        run("cargo", "build", "--locked", "--profile", "release-thin", "-p", "opencode-desktop", cwd=DESK)
        run("bash", "apps/desktop/scripts/package-linux.sh", DESK / "target/release-thin/opencode-desktop",
            dest, "--deb", cwd=DESK)
    package = dest / package_name(OS, ARCH)
    if package.is_symlink() or not package.is_file() or not package.stat().st_size:
        raise ValueError("Missing test package")
    return package


def main():
    sha = os.environ["GITHUB_SHA"]
    verify_host(sha)
    dest = Path(os.environ["OD_OUTPUT"])
    if not dest.is_absolute():
        raise ValueError("Expected absolute output directory")
    dest.mkdir(parents=True)
    if sys.argv[1:] == ["service"]:
        # Only what connection.py runs: the service beside the Office engine, laid out as installed.
        with tempfile.TemporaryDirectory(prefix="od-") as temp:
            engines, backend = build_service(Path(temp), sha, build_office)
        shutil.copytree(engines / "office", dest / "engines/office", symlinks=True)
        shutil.copy2(backend, dest / ("opencode-cli" + EXT))
        return
    with tempfile.TemporaryDirectory(prefix="od-") as temp:
        package = build(Path(temp), dest, sha)
    result = dict(sha=sha, arch=ARCH, version=PACKAGE_VERSION,
                  service_version=service_version(sha), package=package.name,
                  size=package.stat().st_size, sha256=digest(package), publisher_signed=False,
                  notarized=False, installed_test="separate job")
    (dest / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    (dest / "SHA256SUMS").write_text(result["sha256"] + "  " + package.name + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
