#!/usr/bin/env python3
"""Verify an owner-test artifact on a fresh native runner and OS credential store."""
from contextlib import ExitStack, contextmanager
import hashlib
import json
import mmap
import os
from pathlib import Path
import platform
import plistlib
import re
import secrets
import shlex
import signal
import struct
import subprocess
import sys
import tempfile
import time
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

from package_metadata import ARCHIVE_CHECK, PACKAGE_VERSION, package_name, service_version


REPO = Path(__file__).resolve().parents[2]
TARGETS = {
    "darwin": ("macos", "arm64"),
    "linux": ("linux", "x64"),
    "win32": ("windows", "x64"),
}
UNVERIFIED = [
    "Finder and LaunchServices on macOS, including downloaded-file quarantine",
    "Accepting setup and using the workspace and manual model picker through the GUI",
    "Interactive Office and PDF viewing, browser navigation, Stop and automatic recovery",
    "Browser publisher checks and production signature policy",
    "Installer repair and update",
    "Interactive Windows uninstall",
    "Quiet Windows uninstall and local profile retention",
    "Linux package uninstall",
    "Interactive workbook proposal, approval and restore through the desktop, and reopen in Microsoft Excel",
]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def invoke(purpose, *command, cwd=None, timeout=60, data=None, env=None):
    # The backend smoke can include registration details in captured output on
    # failure. Keep child output out of the public runner log and status file.
    try:
        result = subprocess.run(
            command, cwd=cwd, input=data, capture_output=True, timeout=timeout, check=False, env=env
        )
    except subprocess.TimeoutExpired:
        raise ValueError(f"{purpose} timed out after {timeout} seconds") from None
    except OSError as error:
        raise ValueError(f"{purpose} could not start (OS error {error.errno})") from None
    return result


def probe_failure(stderr):
    # Never return raw service output, which can contain registration data.
    text = stderr.decode("utf-8", errors="replace")
    labels = {
        "loopback certificate": "certificate creation",
        "SSL": "TLS",
        "Installed backend --installation failed": "receipt check",
        "fresh credential store": "fresh credential store",
        "Installed backend --install failed": "installer",
        "escaped the isolated home": "home directory",
        "Installed service exited": "service startup",
        "service did not register": "service registration",
        "North integration did not": "provider initialization",
        "synthetic TLS provider": "provider connection",
        "manual probe": "manual probe",
        "verified manual model": "model listing",
        "returned HTTP": "chat API",
        "missing from the transcript": "chat reply",
        "Q&A log": "workbook selection",
        "installed lead agent": "workbook agent",
        "Analyze did not request": "workbook permission",
        "before approval": "workbook approval",
        "one inspect, proposal": "workbook save",
        "Installed Office did not reopen": "workbook reopen",
        "Restore": "workbook restore",
        "clean disposable installation receipts": "cleanup",
        "timed out": "timeout",
        "Permission denied": "OS permissions",
        "marker=True": "installation marker created",
        "marker=False": "no installation marker",
        "operation=SecItemCopyMatching": "Keychain read",
        "operation=SecItemAdd": "Keychain write",
        "operation=SecItemUpdate": "Keychain update",
        "operation=SecKeychainAddGenericPassword": "Keychain add",
        "operation=SecKeychainFindGenericPassword": "Keychain lookup",
        "operation=SecKeychainItemCopyContent": "Keychain content",
        "operation=unresolved": "unresolved",
        "Failed to remove service smoke-test directory": "directory cleanup",
    }
    stages = [label for marker, label in labels.items() if marker in text]
    if "timed out after" in text:
        # Python includes the child command in TimeoutExpired. Only identify
        # the known operation; arguments and paths stay out of test reports.
        for flag, label in (("--installation", "installation state"), ("--install", "installation write"),
                            ("-e", "receipt cleanup"), ("req", "certificate creation")):
            if f"'{flag}'" in text:
                stages.append(label)
    for stage in ("installation-preflight", "create-installation", "start-service", "service-readiness",
                  "service-policy", "service-lease", "stop-service", "crash-service", "recover-stale-lease",
                  "stop-recovered-service", "replace-installation", "damaged-installation",
                  "orphaned-installation", "credential-cleanup", "profile-cleanup"):
        if f"OPENDILIGENCE_SMOKE_STAGE={stage}" in text.splitlines():
            stages.append(stage)
    lines = re.findall(r"(service-smoke\.ts:|connection\.py\", line )(\d{1,3})\b", text)
    stages += [("service-smoke.ts:" if name.startswith("service") else "connection.py:") + n for name, n in lines[:5]]
    return ", ".join(stages) or "no matching stage"


def run(purpose, *command, cwd=None, timeout=60, data=None, env=None):
    result = invoke(purpose, *command, cwd=cwd, timeout=timeout, data=data, env=env)
    if result.returncode and purpose in {"controlled installed-service chat", "receipt-aware installed service smoke"}:
        raise ValueError(f"{purpose} exited with status {result.returncode} ({probe_failure(result.stderr)})")
    require(result.returncode == 0, f"{purpose} exited with status {result.returncode}")
    return result.stdout.decode("utf-8", errors="replace").strip()


@contextmanager
def runner_keychain(directory, name):
    # Hosted Macs can prompt to unlock the login keychain during the first
    # receipt write. Exercise the real OS store in a fresh, unlocked keychain
    # on the disposable runner only. Do not change signing or trust policy.
    if sys.platform != "darwin" or os.environ.get("OD_TEST_RUNNER") != "github-hosted":
        yield
        return

    def security(operation, *args):
        return run("test keychain " + operation, "/usr/bin/security", operation, *args, timeout=15)

    default = shlex.split(security("default-keychain", "-d", "user"))
    search = shlex.split(security("list-keychains", "-d", "user"))
    require(len(default) == 1 and search, "Cannot preserve runner keychain settings")
    path = str(directory / f"{name}.keychain-db")
    password = secrets.token_urlsafe(32)
    with ExitStack() as cleanup:
        security("create-keychain", "-p", password, path)
        cleanup.callback(security, "delete-keychain", path)
        cleanup.callback(security, "default-keychain", "-d", "user", "-s", *default)
        cleanup.callback(security, "list-keychains", "-d", "user", "-s", *search)
        security("list-keychains", "-d", "user", "-s", path)
        security("default-keychain", "-d", "user", "-s", path)
        security("unlock-keychain", "-p", password, path)
        selected = shlex.split(security("default-keychain", "-d", "user"))
        require(len(selected) == 1 and Path(selected[0]).samefile(path), "Disposable Keychain was not selected")
        yield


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
    target, arch = TARGETS[system]
    machine = platform.machine().lower()
    require(machine in {"arm64": {"arm64", "aarch64"}, "x64": {"x86_64", "amd64"}}[arch],
            f"Verification requires a native {arch} runner")
    manifest = json.loads((output / "result.json").read_text(encoding="utf-8-sig"))
    require(isinstance(manifest, dict), "Artifact manifest must be a JSON object")
    sha = os.environ.get("GITHUB_SHA", "")
    require(re.fullmatch("[0-9a-f]{40}", sha) and manifest.get("sha") == sha,
            "Artifact commit does not match the selected build SHA")
    require(manifest.get("arch") == arch, "Manifest architecture does not match runner")
    name = package_name(target, arch)
    require(manifest.get("package") == name, "Unexpected package name")
    require(manifest.get("version") == PACKAGE_VERSION and manifest.get("service_version") == service_version(sha),
            "Unexpected package or service version")
    package = output / name
    require(package.is_file() and not package.is_symlink(), "Missing regular downloaded package")
    packages = {item.name for item in output.iterdir() if item.suffix.lower() in {".deb", ".zip", ".exe"}}
    require(packages == {name}, "Expected exactly one downloaded package")
    size = package.stat().st_size
    require(type(manifest.get("size")) is int and manifest["size"] == size and size > 0,
            "Downloaded package size mismatch")
    checksum = digest(package)
    require(manifest.get("sha256") == checksum, "Downloaded package SHA-256 mismatch")
    return package, {
        "sha": sha, "version": PACKAGE_VERSION, "platform": system,
        "arch": arch, "package": name, "size": size, "sha256": checksum, "service_version": service_version(sha),
    }


def install(package, system, work, metadata):
    version = metadata["version"]
    if system == "darwin":
        run("macOS app extraction", "/usr/bin/ditto", "-x", "-k", package, work, timeout=180)
        contents = work / "OpenDiligence.app" / "Contents"
        plist = contents / "Info.plist"
        run("app property list lint", "plutil", "-lint", plist)
        bundle = plistlib.loads(plist.read_bytes())
        require(bundle.get("CFBundleIdentifier") == "app.opendiligence.desktop"
                and bundle.get("CFBundleDisplayName") == "OpenDiligence"
                and bundle.get("CFBundleIconFile") == "icon.icns"
                and bundle.get("CFBundleShortVersionString") == version,
                "Unexpected macOS bundle identity, icon or version")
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
    deb_version = version.replace("-", "~", 1).replace("-", ".")
    require(run("Debian package version", "dpkg-deb", "--field", package, "Version") == deb_version,
            "Unexpected Debian package version")
    # The setup prompt can appear before Rune loads the X11 keyboard library.
    depends = run("Debian dependencies", "dpkg-deb", "--field", package, "Depends")
    require("libxkbcommon-x11-0" in {item.strip() for item in depends.split(",")},
            "Debian package is missing the X11 keyboard dependency")
    status = subprocess.run(["dpkg-query", "-W", "-f=${Status}", "opendiligence"],
                            capture_output=True, check=False, timeout=30)
    require(status.stdout != b"install ok installed", "Linux verification requires a fresh install")
    run("Debian package installation", "sudo", "-n", "apt-get", "install", "-y", package, timeout=600)
    require(run("Debian install status", "dpkg-query", "-W", "-f=${Status}", "opendiligence")
            == "install ok installed", "Debian package is not installed")
    require(run("Installed Debian package version", "dpkg-query", "-W", "-f=${Version}", "opendiligence")
            == deb_version, "Installed Debian package version mismatch")
    return Path("/usr/bin/opendiligence"), Path("/usr/share/opendiligence"), "amd64 Debian package installed via apt"


def verify_icon(package, desktop, resources, work, status):
    art = REPO / "packages/desktop/apps/desktop/assets/opendiligence"
    if sys.platform == "darwin":
        probe = work / "file-icon"
        run("compile file icon probe", "xcrun", "clang", "-fobjc-arc", "-framework", "Foundation", "-framework", "AppKit",
            Path(__file__).with_name("macos-icon.m"), "-o", probe)
        images = run("macOS file icon comparison", probe, desktop.parents[2], art / "art-512.png")
        status["macos_file_icons"] = dict(line.split() for line in images.splitlines())
        status["checks"].append("macOS file icon matched the launcher artwork at 16 through 512 pixels before launch")
    elif sys.platform == "win32":
        ico = (art / "icon.ico").read_bytes()
        count, = struct.unpack_from("<H", ico, 4)
        require(count > 0, "Empty Windows icon")
        for path in (package, desktop, resources / "opencode-desktop.dll"):
            with path.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as binary:
                for index in range(count):
                    length, offset = struct.unpack_from("<II", ico, 6 + index * 16 + 8)
                    require(binary.find(ico[offset:offset + length]) >= 0, f"Missing icon frame {index} in {path.name}")
        require(digest(resources / "notification-icon.png") == digest(art / "art-512.png"), "Wrong notification icon")
        status["checks"].append("Setup, EXE, DLL and notification icons matched the launcher artwork")
    else:
        for size in (16, 22, 24, 32, 48, 64, 128, 256, 512):
            icon = resources.parent / f"icons/hicolor/{size}x{size}/apps/opendiligence.png"
            source = art / ("art-512.png" if size == 512 else f"linux/{size}.png")
            require(digest(icon) == digest(source), f"Wrong Linux icon at {size} pixels")
        status["checks"].append("All nine installed hicolor icons matched the launcher artwork")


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
    if system == "darwin":
        frameworks = browser_dir.parent / "Frameworks"
        helpers = [f"opencode-browser-engine Helper{kind}"
                   for kind in ("", " (GPU)", " (Renderer)", " (Plugin)", " (Alerts)")]
        parts = [frameworks / "Chromium Embedded Framework.framework/Chromium Embedded Framework",
                 *(frameworks / f"{name}.app/Contents/MacOS/{name}" for name in helpers)]
    elif system == "win32":
        parts = [browser_dir / name for name in ("opencode-browser-engine.dll", "chrome_elf.dll", "libcef.dll")]
    else:
        parts = [browser_dir / name for name in ("opencode-browser-engine-helper", "libcef.so")]
    for binary in (desktop, cli, office, browser, *parts):
        check_arch(binary, system)

    require(run("desktop version", desktop, "--version") == f"opencode-rune {version} (stable)",
            "Desktop build identity mismatch")
    require(run("service version", cli, "--version") == f"OpenDiligence {metadata['service_version']} {system}-{arch}",
            "Service build identity mismatch")
    require(run("desktop's backend pin", desktop, "--backend-sha256") == digest(cli),
            "Installed service does not match the desktop's SHA-256 pin")
    require(run("service's Office pin", cli, "--office-sha256") == digest(office),
            "Installed Office renderer does not match the service's SHA-256 pin")
    workbook = office_dir / f"opencode-workbook{extension}"
    check_arch(workbook, system)
    require(run("service's workbook pin", cli, "--workbook-sha256") == digest(workbook),
            "Installed workbook helper does not match the service's SHA-256 pin")
    return cli, office, workbook



SHEET = "Q&A"
QUESTION = "Is the blue widget included?"
ANSWER = "Blue widget available"
CORRECTION = "Blue widget included"
EXPECTED_CELLS = {
    "Q&A!A1": "Number", "Q&A!B1": "Question", "Q&A!C1": "Answer", "Q&A!D1": "Next number",
    "Q&A!A2": "1", "Q&A!B2": QUESTION, "Q&A!C2": ANSWER,
    "Q&A!D2": "2 [formula =A2+1; verify result]",
}


def create_workbook(path):
    # A minimal Open XML workbook with inline strings, a number, and a formula.
    # Keep worksheet markup in the helper's normal serialization form so this
    # test exercises a cell edit without requesting unrelated metadata changes.
    package = "http://schemas.openxmlformats.org/package/2006"
    document = "http://schemas.openxmlformats.org/officeDocument/2006"
    spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    content = "application/vnd.openxmlformats-officedocument"
    rows = []
    for number, values in enumerate((
        ("Number", "Question", "Answer", "Next number"),
        (None, QUESTION, ANSWER),
    ), 1):
        cells = [
            f'<c r="{column}{number}" t="inlineStr"><is><t xml:space="preserve">{escape(value)}</t></is></c>'
            for column, value in zip("ABCD", values) if value is not None
        ]
        if number == 2:
            cells = ['<c r="A2"><v>1</v></c>', *cells, '<c r="D2"><f>A2+1</f><v>2</v></c>']
        rows.append(f'<row r="{number}">{"".join(cells)}</row>')
    parts = {
        "[Content_Types].xml": (
            f'<Types xmlns="{package}/content-types">'
            f'<Default Extension="rels" ContentType="{content}.package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            f'<Override PartName="/xl/workbook.xml" ContentType="{content}.spreadsheetml.sheet.main+xml"/>'
            f'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="{content}.spreadsheetml.worksheet+xml"/>'
            '</Types>'
        ),
        "_rels/.rels": (
            f'<Relationships xmlns="{package}/relationships"><Relationship Id="rId1" '
            f'Type="{document}/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
        ),
        "xl/workbook.xml": (
            f'<workbook xmlns="{spreadsheet}" xmlns:r="{document}/relationships">'
            f'<sheets><sheet name="{escape(SHEET)}" sheetId="1" r:id="rId1"/></sheets></workbook>'
        ),
        "xl/_rels/workbook.xml.rels": (
            f'<Relationships xmlns="{package}/relationships"><Relationship Id="rId1" '
            f'Type="{document}/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'
        ),
        "xl/worksheets/sheet1.xml": (
            f'<worksheet xmlns="{spreadsheet}"><sheetData>{"".join(rows)}</sheetData></worksheet>'
        ),
    }
    with ZipFile(path, "w", compression=ZIP_DEFLATED) as archive:
        for name, xml in parts.items():
            archive.writestr(name, '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + xml)
    return path.read_bytes()


CACHED_NOTE = "Cached formula results are unverified"
# A log that the app saved asks to be calculated when it opens, so Office calculates it and says so.
CALCULATED_NOTE = ("Formulas show the app's own calculation, not Excel's saved results: "
                   "the file has none for some of them, or asks to be calculated when it opens")


def extract_cells(office, data, notes=(CACHED_NOTE,)):
    rows, warnings, _ = json.loads(run("Office workbook extraction", office, "--extract", ".xlsx", "46000", data=data))
    cells = dict(rows)
    require(sorted(warnings) == sorted(notes) and len(cells) == len(rows),
            "Workbook extraction was incomplete or ambiguous")
    return cells


def workbook_request(cell, before, value, data):
    return json.dumps({
        "sheet": SHEET, "header": 1, "append": 0, "own": [],
        "changes": [{"cell": cell, "before": before, "value": value}],
    }).encode("utf-8") + b"\n" + data


def verify_workbook_edit(workbook, office, sample, original):
    edited = invoke("workbook correction", workbook, data=workbook_request("C2", ANSWER, CORRECTION, original))
    require(edited.returncode == 0 and edited.stdout != original and edited.stdout.startswith(b"PK"),
            f"Workbook correction did not produce edited XLSX bytes (exit {edited.returncode})")
    # A separate read-only Office process checks the edit and every other cited cell.
    require(extract_cells(office, edited.stdout, (CALCULATED_NOTE, CACHED_NOTE)) == {**EXPECTED_CELLS, "Q&A!C2": CORRECTION},
            "Reopened workbook did not retain the correction and surrounding cells")
    refused = invoke("workbook formula refusal", workbook, data=workbook_request("D2", 2, 7, edited.stdout))
    require(refused.returncode != 0 and not refused.stdout and b"Q&A!D2 is a formula" in refused.stderr,
            "Workbook helper did not explicitly refuse replacing a formula")
    require(sample.read_bytes() == original, "Workbook correction changed the source bytes")


SETUP_TITLE = "Set up OpenDiligence"


def mac_windows(probe):
    lines = run("macOS window enumeration", probe, timeout=10).splitlines()
    require(all(line.isdecimal() for line in lines), "Invalid macOS window ownership result")
    return set(map(int, lines))


def mac_observation(pid, probe):
    # Rune displays its alert in a child before the normal application
    # event loop. Match a live descendant to its visible window, never an
    # app with a similar name. Only fixed diagnostic strings leave the host.
    children = mac_process_tree(pid) - {pid}
    if not children:
        return "no dialog child"
    visible = mac_windows(probe)
    state = "no visible child window" if children.isdisjoint(visible) else "unrecognized child window"
    for child in children:
        result = invoke("macOS dialog identity", "ps", "-ww", "-p", str(child), "-o", "command=", timeout=5)
        if result.returncode != 0:
            continue  # A short-lived service check can end while we observe it.
        command = result.stdout.decode("utf-8", errors="replace").strip()
        if not command.startswith(("/usr/bin/osascript -e ", "osascript -e ")):
            continue
        if (f" -- {SETUP_TITLE} Create a new installation for this account?" in command
                and "display alert" in command):
            if child in visible:
                return "visible setup"
            state = "setup dialog running without a visible window"
        else:
            state = "different native alert"
    return state


def mac_process_tree(pid):
    if not pid:
        return set()
    table = [tuple(map(int, line.split())) for line in
             run("macOS process enumeration", "ps", "-axo", "pid=,ppid=", timeout=5).splitlines()]
    owned = {pid}
    while True:
        descendants = {child for child, parent in table if parent in owned}
        if descendants <= owned:
            return owned
        owned.update(descendants)


def linux_setup_window(group):
    tree = run("X11 window tree enumeration", "xwininfo", "-root", "-tree", timeout=5)
    for window in re.findall(rf'^\s*(0x[0-9a-f]+)\s+"{re.escape(SETUP_TITLE)}":', tree, re.MULTILINE):
        info = run("X11 window ownership query", "xprop", "-id", window, "_NET_WM_PID", timeout=5)
        owner = re.search(r"= (\d+)$", info)
        if not owner:
            continue
        try:
            if os.getpgid(int(owner[1])) != group:
                continue
        except ProcessLookupError:
            continue
        attributes = run("X11 window visibility query", "xwininfo", "-id", window, timeout=5)
        if "Map State: IsViewable" in attributes:
            return True
    return False


def windows_setup_window(pid):
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = [callback_type, wintypes.LPARAM]
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsIconic.argtypes = [wintypes.HWND]
    found = []

    @callback_type
    def scan(hwnd, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value == pid and user32.IsWindowVisible(hwnd) and not user32.IsIconic(hwnd):
            title = ctypes.create_unicode_buffer(256)
            if user32.GetWindowTextW(hwnd, title, len(title)) and title.value == SETUP_TITLE:
                found.append(hwnd)
        return True

    require(user32.EnumWindows(scan, 0), "Windows window enumeration failed")
    return found[0] if found else None


def close_windows_prompt(window):
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    return bool(user32.PostMessageW(window, 0x0010, 0, 0))  # WM_CLOSE


class WindowNotObserved(ValueError):
    """The test app closed cleanly but the OS did not confirm the setup window."""


def verify_launch(desktop, cli, system):
    require(run("fresh installation state", cli, "--installation") == "new",
            "Desktop launch requires a fresh OS receipt")
    require(system != "linux" or os.environ.get("DISPLAY"), "Desktop launch requires an X11 display")
    bundle = desktop.parents[2] if system == "darwin" else None
    if bundle:
        # Start the executable in the installed bundle directly. The setup
        # prompt runs before AppKit has registered the main window.
        probe = bundle.parent / "window-probe"
        run("macOS window probe compilation", "/usr/bin/clang", "-fobjc-arc", "-framework", "Foundation",
            "-framework", "CoreGraphics", Path(__file__).with_name("macos-window.m"),
            "-o", probe, timeout=90)
    process = subprocess.Popen([desktop, "--live"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               start_new_session=system != "win32")
    window = None
    detail = ""
    observed = None
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            require(process.poll() is None, f"Desktop launch exited before a visible window (status {process.returncode})")
            if system == "linux" and linux_setup_window(process.pid):
                observed = "X11 mapped the OpenDiligence setup prompt"
            elif system == "win32":
                window = windows_setup_window(process.pid)
                if window:
                    observed = "Windows displayed the OpenDiligence setup prompt"
            elif system == "darwin":
                detail = mac_observation(process.pid, probe)
                if detail == "visible setup":
                    observed = "macOS displayed the installed OpenDiligence setup dialog"
            if observed:
                break
            time.sleep(0.3)
    finally:
        if system != "win32":
            # GTK and AppleScript prompts may outlive the original process.
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        elif window:
            if not close_windows_prompt(window):
                process.terminate()
        else:
            process.terminate()
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            if system != "win32":
                os.killpg(process.pid, signal.SIGKILL)
            process.kill()
            process.wait(timeout=5)
            raise ValueError("Desktop launch did not close within eight seconds")
    require(run("installation state after desktop launch", cli, "--installation") == "new",
            "Opening and closing the first-run window changed the OS receipt")
    if not observed:
        reason = f" ({detail})" if detail else ""
        raise WindowNotObserved(f"Desktop launch had no verifiable visible window within 30 seconds{reason}")
    return observed


def verify_windows_uninstall(desktop, work):
    root = work / "installed"
    require(desktop == root / "opencode-desktop.exe" and root.resolve() == root and desktop.is_file(),
            "Windows uninstall requires the fresh setup inside the verifier directory")
    home = work / "uninstall-home"
    data = home / ".opendiligence"
    profile = "00000000-0000-4000-8000-000000000001"
    # These files stand in for profile data without creating an OS credential.
    files = {
        data / "installation.json": json.dumps({"id": profile, "state": "setup"}).encode("utf-8"),
        data / profile / "config" / "opencode.json": b'{"synthetic": "settings"}',
        data / profile / "opendiligence.db": b"synthetic local chat history",
    }
    for path, contents in files.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)

    env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
    log = work / "uninstall-refusal.log"
    refused = invoke("Windows uninstall deletion refusal", desktop, "--uninstall", "--plan", "--quiet",
                     "--delete-data", "--log", log, cwd=work, env=env)
    require(refused.returncode == 2 and log.is_file() and b"Windows uninstall keeps local data" in log.read_bytes(),
            "Windows uninstall did not explicitly refuse the retired data deletion option")
    require(desktop.is_file(), "Windows uninstall refusal changed the setup directory")

    run("Windows quiet uninstall", desktop, "--uninstall", "--quiet", cwd=work, env=env)
    deadline = time.monotonic() + 60
    while root.exists() and time.monotonic() < deadline:
        time.sleep(0.25)
    require(not root.exists(), "Windows uninstall did not remove the setup directory")
    require(all(path.is_file() and path.read_bytes() == contents for path, contents in files.items()),
            "Windows uninstall changed the synthetic local profile")


def main():
    output = Path(os.environ.get("OD_OUTPUT", ""))
    require(output.is_absolute() and output.is_dir(), "OD_OUTPUT must be the absolute download directory")
    status = {"status": "failed", "checks": [], "unverified": UNVERIFIED}
    try:
        package, metadata = artifact(output, sys.platform)
        status.update(metadata)
        status["verification_sha"] = os.environ.get("GITHUB_SHA")
        status["unverified"] = [item for item in UNVERIFIED
                                if (sys.platform == "darwin" or not item.startswith("Finder "))
                                and (sys.platform == "win32" or "Windows uninstall" not in item)
                                and (sys.platform == "linux" or not item.startswith("Linux "))]
        status["checks"].append("Manifest identity, native host, package size and SHA-256 matched")
        with tempfile.TemporaryDirectory(prefix="od-verify-") as directory:
            work = Path(directory).resolve()
            desktop, resources, installed = install(package, sys.platform, work, metadata)
            status["checks"].append(installed)
            verify_icon(package, desktop, resources, work, status)
            if sys.platform == "darwin":
                for bundle in (resources / "engines/office/OpenCode Office Engine.app",
                               resources / "engines/browser/OpenCode Browser Engine.app", resources.parent.parent):
                    run(f"installed {bundle.name} signature", "/usr/bin/codesign", "--verify", "--deep", "--strict", bundle)
                status["checks"].append("Extracted app, Office and browser bundles passed deep strict signature verification")
            cli, office, workbook = verify_binaries(desktop, resources, metadata)
            status["checks"].append("Native executable architectures, versions and embedded SHA-256 pins matched")
            if sys.platform == "darwin":
                check = invoke("backend integrity check", "/usr/bin/codesign", "--verify", cli)
                status["backend_code_integrity"] = check.returncode == 0
                import pdf_preview

                engine = resources / "engines/browser/OpenCode Browser Engine.app/Contents/MacOS/opencode-browser-engine"
                preview = pdf_preview.check(engine, work / "pdf-profile")
                status["pdf_renderer"] = preview
                if all(preview.get(key) for key in ("ready", "pdf", "first", "internal", "link")):
                    status["checks"].append("Installed private PDF renderer drew page one and followed an internal link and a clicked loopback URL")
            if sys.platform == "win32":
                refused = invoke("detached argument check", desktop, "--spawn-detached", cli, "--version", data=b"G")
                require(refused.returncode == 1 and refused.stdout.strip() == b"ERR 0 unverified service",
                        "Windows launcher did not enforce the detached service argument check")
                status["checks"].append("Windows launcher refused an unsupported detached command")
            handshake = run("installed desktop Office handshake", desktop, "--office-check")
            require(handshake.startswith("office: installed sidecar verified"),
                    "Desktop did not report a completed Office handshake")
            status["checks"].append("Installed desktop completed Office handshake")
            try:
                status["checks"].append(verify_launch(desktop, cli, sys.platform))
            except WindowNotObserved as error:
                # Still exercise the independent service and workbook checks.
                # The native job must fail even if those succeed.
                status["window_failure"] = str(error)
            status["checks"].append("First-run launch left the OS installation receipt fresh")
            with runner_keychain(Path(directory).resolve(), "connection"):
                run("controlled installed-service chat", sys.executable, "-B", REPO / "script/owner-test/connection.py",
                    cli, office, timeout=180)
            status["checks"].append("Setup offered built-in and custom providers and locked to the chosen connection")
            status["checks"].append("Installed service verified a manual model and used two cited sources in one chat")
            status["checks"].append("Revocation retained history and allowed a fresh read of the remaining workbook in the same chat")
            status["checks"].append(ARCHIVE_CHECK)
            status["checks"].append("Code Mode computed two debt balances from selected terms without host tools or writes")
            sample = Path(directory).resolve() / "synthetic-qa.xlsx"
            original = create_workbook(sample)
            preview = run("installed desktop workbook open", desktop, "--office-check", sample, timeout=150)
            require(re.search(r" opened: \d+ pages, 1 sheets? ", preview),
                    "Installed desktop did not report opening the synthetic workbook")
            cells = extract_cells(office, original)
            require(cells == EXPECTED_CELLS, "Office did not extract the expected cited workbook cells")
            require(sample.read_bytes() == original, "Opening the workbook changed the source bytes")
            status["checks"].append("Installed desktop opened synthetic XLSX and Office extracted cited cells")
            verify_workbook_edit(workbook, office, sample, original)
            status["checks"].append("Workbook helper corrected a cell, Office reopened the result, and a formula edit was refused")
            with runner_keychain(Path(directory).resolve(), "lifecycle"):
                run("receipt-aware installed service smoke", "bun", "run", "script/service-smoke.ts",
                    "--backend", cli, cwd=REPO / "packages" / "cli", timeout=300 if sys.platform == "win32" else 180)
            if sys.platform == "darwin" and os.environ.get("OD_TEST_RUNNER") == "github-hosted":
                status["checks"].append("Both disposable Keychains removed and runner settings restored")
            status["checks"].append("Installed service passed fresh receipt and loopback lifecycle smoke")
            status["checks"].append("Reset cleared an orphaned receipt and was refused for damaged and fresh installations")
            if sys.platform == "darwin":
                require(all(status["pdf_renderer"].get(key) for key in ("ready", "pdf", "first", "internal", "link")),
                        "Installed private PDF renderer or its links failed")
            if "window_failure" in status:
                raise ValueError(status["window_failure"])
            if sys.platform == "win32" and os.environ.get("OD_TEST_RUNNER") == "github-hosted":
                verify_windows_uninstall(desktop, work)
                status["checks"].append("Windows uninstall refused data deletion, removed the setup, and preserved synthetic profile files")
                status["unverified"].remove("Quiet Windows uninstall and local profile retention")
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
