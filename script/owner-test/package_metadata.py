"""Public package versions and the bundled service compatibility version."""

SERVICE_VERSION = "2.5.1-od.2"
PACKAGE_VERSIONS = {"F": "0.1.0-beta", "X": SERVICE_VERSION}
PACKAGE_SUFFIXES = {"macos": ".zip", "windows": "-setup.exe", "linux": ".deb"}


def package_name(candidate, system, arch):
    return f"OpenDiligence-{PACKAGE_VERSIONS[candidate]}-{system}-{arch}{PACKAGE_SUFFIXES[system]}"
