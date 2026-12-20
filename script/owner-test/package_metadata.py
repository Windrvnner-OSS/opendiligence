"""Public package versions and the bundled service compatibility version."""

SERVICE_VERSION = "2.5.1-od.2"
PACKAGE_VERSION = SERVICE_VERSION
PACKAGE_SUFFIXES = {"macos": ".zip", "windows": "-setup.exe", "linux": ".deb"}


def package_name(system, arch):
    return f"OpenDiligence-{PACKAGE_VERSION}-{system}-{arch}{PACKAGE_SUFFIXES[system]}"
