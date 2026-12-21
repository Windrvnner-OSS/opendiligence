"""Package versions and installed evidence shared by owner builds and beta staging."""

SERVICE_VERSION = "2.5.1-od.2"
PACKAGE_VERSION = "0.1.1"
PACKAGE_SUFFIXES = {"macos": ".zip", "windows": "-setup.exe", "linux": ".deb"}
ARCHIVE_CHECK = (
    "Installed Analyze archived and saved the log, then Restore recovered the original bytes "
    "after another source was withdrawn"
)


def package_name(system, arch):
    return f"OpenDiligence-{PACKAGE_VERSION}-{system}-{arch}{PACKAGE_SUFFIXES[system]}"
