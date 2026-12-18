#!/usr/bin/env python3
"""Verify an owner-test artifact on a fresh native runner and OS credential store."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import struct
import subprocess
import sys
import tempfile


REPO = Path(__file__).resolve().parents[2]
TARGETS = {
    "darwin": ("arm64", ".zip"),
    "linux": ("x64", ".deb"),
    "win32": ("x64", ".exe"),
}
UNVERIFIED = [
    "Interactive desktop launch, setup confirmation, controlled connection and manual model",
    "Workbook citation, Office and PDF rendering, browser navigation, source add/revoke, Stop and Resume in the UI",
    "OS quarantine, browser publisher checks and production signature policy",
    "Installer repair, update and uninstall",
    "X workbook editing and Excel reopen",
]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(purpose, *command, cwd=None, timeout=60):
    # The backend smoke can include registration details in captured output on
    # failure. Keep child output out of the public runner log and status file.
    try:
        result = subprocess.run(
            command, cwd=cwd, capture_output=True, timeout=timeout, check=False
        )
    except subprocess.TimeoutExpired:
        raise ValueError(f"{purpose} timed out after {timeout} seconds") from None
    except OSError as error:
        raise ValueError(f"{purpose} could not start (OS error {error.errno})") from None
    require(result.returncode == 0, f"{purpose} exited with status {result.returncode}")
    return result.stdout.decode("utf-8", errors="replace").strip()


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check_arch(path, system):
    require(path.is_file() and os.access(path, os.X_OK), f"Missing executable {path.name}")
    if system == "darwin":
        require(run("Mach-O inspection", "lipo", "-archs", path) == "arm64",
                f"{path.name} must contain only arm64 Mach-O code")
        return
    with path.open("rb") as stream:
        header = stream.read(64)
        if system == "linux":
            # ELF64, little endian, EM_X86_64.
            require(len(header) == 64 and header[:6] == b"\x7fELF\x02\x01"
                    and header[18:20] == b"\x3e\x00", f"{path.name} is not x64 ELF")
            return
        require(len(header) == 64 and header[:2] == b"MZ", f"{path.name} has no DOS header")
        stream.seek(struct.unpack_from("<I", header, 0x3C)[0])
        # PE signature and IMAGE_FILE_MACHINE_AMD64.
        require(stream.read(6) == b"PE\0\0\x64\x86", f"{path.name} is not x64 PE")


def artifact(output, system):
    require(system in TARGETS, f"Unsupported verification platform: {system}")
    arch, suffix = TARGETS[system]
    machine = platform.machine().lower()
    require(machine in {"arm64": {"arm64", "aarch64"}, "x64": {"x86_64", "amd64"}}[arch],
            f"Verification requires a native {arch} runner")
    manifest = json.loads((output / "result.json").read_text(encoding="utf-8-sig"))
    require(isinstance(manifest, dict), "Artifact manifest must be a JSON object")
    candidate = os.environ.get("OD_CANDIDATE")
    require(candidate in {"F", "X"} and manifest.get("candidate") == candidate,
            "Artifact candidate does not match OD_CANDIDATE")
    sha = os.environ.get("GITHUB_SHA", "")
    require(re.fullmatch("[0-9a-f]{40}", sha) and manifest.get("sha") == sha,
            "Artifact commit does not match GITHUB_SHA")
    require(manifest.get("arch") == arch, "Manifest architecture does not match runner")
    name = manifest.get("package", "")
    require(isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9_.+~-]+", name)
            and name.endswith(suffix), "Unexpected package name or extension")
    version = manifest.get("version", "")
    require(isinstance(version, str) and re.fullmatch(r"[0-9A-Za-z.+~-]+", version),
            "Missing or invalid build version")
    package = output / name
    require(package.is_file() and not package.is_symlink(), "Missing regular downloaded package")
    candidates = {item.name for item in output.iterdir() if item.suffix.lower() in {".deb", ".zip", ".exe"}}
    require(candidates == {name}, "Expected exactly one downloaded package")
    size = package.stat().st_size
    require(type(manifest.get("size")) is int and manifest["size"] == size and size > 0,
            "Downloaded package size mismatch")
    checksum = digest(package)
    require(manifest.get("sha256") == checksum, "Downloaded package SHA-256 mismatch")
    return package, {
        "candidate": candidate, "sha": sha, "version": version, "platform": system,
        "arch": arch, "package": name, "size": size, "sha256": checksum,
    }


def install(package, system, work):
    if system == "darwin":
        run("macOS app extraction", "/usr/bin/ditto", "-x", "-k", package, work, timeout=180)
        contents = work / "OpenDiligence.app" / "Contents"
        run("app property list lint", "plutil", "-lint", contents / "Info.plist")
        return contents / "MacOS" / "OpenDiligence", contents / "Resources", "App ZIP extracted with ditto"
    if system == "win32":
        check_arch(package, system)
        root = work / "installed"
        run("Windows silent setup", package, "--silent", "--dir", root, timeout=300)
        check_arch(root / "opencode-desktop.dll", system)
        return root / "opencode-desktop.exe", root, "x64 setup executed with --silent --dir"

    require(run("Debian package identity", "dpkg-deb", "--field", package, "Package") == "opendiligence",
            "Unexpected Debian package identity")
    require(run("Debian package architecture", "dpkg-deb", "--field", package, "Architecture") == "amd64",
            "Debian package does not target amd64")
    status = subprocess.run(["dpkg-query", "-W", "-f=${Status}", "opendiligence"],
                            capture_output=True, check=False, timeout=30)
    require(status.stdout != b"install ok installed", "Linux verification requires a fresh install")
    run("Debian package installation", "sudo", "-n", "apt-get", "install", "-y", package, timeout=600)
    require(run("Debian install status", "dpkg-query", "-W", "-f=${Status}", "opendiligence")
            == "install ok installed", "Debian package is not installed")
    return Path("/usr/bin/opendiligence"), Path("/usr/share/opendiligence"), "amd64 Debian package installed via apt"


def verify_binaries(desktop, resources, metadata):
    system, arch, version = (metadata[key] for key in ("platform", "arch", "version"))
    extension = ".exe" if system == "win32" else ""
    cli = resources / f"opencode-cli{extension}"
    engines = resources / "engines"
    if system == "darwin":
        office_dir = engines / "office" / "OpenCode Office Engine.app" / "Contents" / "MacOS"
        browser_dir = engines / "browser" / "OpenCode Browser Engine.app" / "Contents" / "MacOS"
    else:
        office_dir = engines / "office" / "OpenCode Office Engine"
        browser_dir = engines / "browser" / "OpenCode Browser Engine"
    office = office_dir / f"opencode-office-engine{extension}"
    browser = browser_dir / f"opencode-browser-engine{extension}"
    for binary in (desktop, cli, office, browser):
        check_arch(binary, system)

    require(run("desktop version", desktop, "--version") == f"opencode-rune {version} (stable)",
            "Desktop build identity mismatch")
    require(run("service version", cli, "--version") == f"OpenDiligence {version} {system}-{arch}",
            "Service build identity mismatch")
    require(run("desktop's backend pin", desktop, "--backend-sha256") == digest(cli),
            "Installed service does not match the desktop's SHA-256 pin")
    require(run("service's Office pin", cli, "--office-sha256") == digest(office),
            "Installed Office renderer does not match the service's SHA-256 pin")
    workbook = office_dir / f"opencode-workbook{extension}"
    if metadata["candidate"] == "X":
        check_arch(workbook, system)
        require(run("service's workbook pin", cli, "--workbook-sha256") == digest(workbook),
                "Installed workbook helper does not match the service's SHA-256 pin")
    else:
        require(not workbook.exists() and not workbook.is_symlink(), "F contains the X workbook helper")
    return cli


def main():
    output = Path(os.environ.get("OD_OUTPUT", ""))
    require(output.is_absolute() and output.is_dir(), "OD_OUTPUT must be the absolute download directory")
    status = {"status": "failed", "checks": [], "unverified": UNVERIFIED}
    try:
        package, metadata = artifact(output, sys.platform)
        status.update(metadata)
        status["checks"].append("Manifest identity, native host, package size and SHA-256 matched")
        with tempfile.TemporaryDirectory(prefix="od-verify-") as directory:
            desktop, resources, installed = install(package, sys.platform, Path(directory).resolve())
            status["checks"].append(installed)
            cli = verify_binaries(desktop, resources, metadata)
            status["checks"].append("Native executable architectures, versions and embedded SHA-256 pins matched")
            handshake = run("installed desktop Office handshake", desktop, "--office-check")
            require(handshake.startswith("office: installed sidecar verified"),
                    "Desktop did not report a completed Office handshake")
            status["checks"].append("Installed desktop completed Office handshake")
            run("receipt-aware installed service smoke", "bun", "run", "script/service-smoke.ts",
                "--backend", cli, cwd=REPO / "packages" / "cli", timeout=180)
            status["checks"].append("Installed service passed fresh receipt and loopback lifecycle smoke")
    except (OSError, ValueError) as error:
        status["failure"] = str(error)
    else:
        status["status"] = "passed"
    report = json.dumps(status, indent=2, ensure_ascii=True) + "\n"
    (output / "verification.json").write_text(report, encoding="utf-8")
    print(report, end="")
    return 0 if status["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
