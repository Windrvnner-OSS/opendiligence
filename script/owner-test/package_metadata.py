"""Package versions and installed evidence shared by owner builds and beta staging."""

OPENCODE_VERSION = "2.5.1"
PACKAGE_VERSION = "0.1.4-rc.1"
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
