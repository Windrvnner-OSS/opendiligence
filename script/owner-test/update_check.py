#!/usr/bin/env python3
"""Temporary: connect with released 0.1.2, then continue in this build without signing in."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from verify import REPO, require, run, runner_keychain

SYSTEM = sys.platform
ASSET = {"darwin": "OpenDiligence-0.1.2-macos-arm64.zip", "linux": "OpenDiligence-0.1.2-linux-x64.deb",
         "win32": "OpenDiligence-0.1.2-windows-x64-setup.exe"}[SYSTEM]
EXT = ".exe" if SYSTEM == "win32" else ""


def unpack(package, target):
    if SYSTEM == "darwin":
        run("extract", "/usr/bin/ditto", "-x", "-k", package, target, timeout=300)
        return target / "OpenDiligence.app/Contents/Resources"
    if SYSTEM == "linux":
        run("extract", "dpkg-deb", "-x", package, target, timeout=300)
        return target / "usr/share/opendiligence"
    run("setup", package, "--silent", "--dir", target / "app", timeout=300)
    return target / "app"


with tempfile.TemporaryDirectory(prefix="od-update-", ignore_cleanup_errors=True) as directory:
    work = Path(directory).resolve()
    subprocess.run(["gh", "release", "download", "v0.1.2-beta", "-R", os.environ["GITHUB_REPOSITORY"],
                    "-p", ASSET, "-D", str(work)], check=True, timeout=600)
    package = next(item for item in Path(os.environ["OD_OUTPUT"]).iterdir() if item.suffix in {".deb", ".zip", ".exe"})
    if os.environ.get("OD_SELF"):
        package = work / ASSET
    for name in ("old", "new"):
        (work / name).mkdir()
    old, new = unpack(work / ASSET, work / "old"), unpack(package, work / "new")
    office = new / "engines/office" / ("OpenCode Office Engine.app/Contents/MacOS" if SYSTEM == "darwin"
                                       else "OpenCode Office Engine") / ("opencode-office-engine" + EXT)
    require(office.is_file(), "Missing engine")
    with runner_keychain(work, "update"):
        result = subprocess.run([sys.executable, "-B", str(REPO / "script/owner-test/connection.py"),
                                 str(new / ("opencode-cli" + EXT)), str(office)], timeout=400,
                                env={**os.environ, "OD_OLD_CLI": str(old / ("opencode-cli" + EXT))})
    require(result.returncode == 0, "Update check failed")
