"""Package versions and installed evidence shared by owner builds and beta staging."""

import os
import re

OPENCODE_VERSION = "2.5.1"
# Local development and service-only PR checks have no release input.
PACKAGE_VERSION = os.environ.get("OD_PACKAGE_VERSION", "0.0.0")
if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.[0-9]+)?", PACKAGE_VERSION):
    raise ValueError("Expected a package version such as 0.1.4-rc.1 or 0.1.4")

PACKAGE_SUFFIXES = {"macos": ".zip", "windows": "-setup.exe", "linux": ".deb"}
CALC_CHECK = "Installed private Calc files and links matched the manifest and the worker recalculated a scenario"
ARCHIVE_CHECK = (
    "Installed Analyze archived and saved the log, then Restore recovered the original bytes "
    "after another source was withdrawn"
)


def service_version(sha):
    # The app replaces a running service only when its version differs, so every build needs its own.
    # The "g" keeps an all-digit commit from being an invalid version number.
    return f"{OPENCODE_VERSION}-od.{PACKAGE_VERSION}.g{sha[:7]}"


def package_name(system, arch):
    return f"OpenDiligence-{PACKAGE_VERSION}-{system}-{arch}{PACKAGE_SUFFIXES[system]}"
