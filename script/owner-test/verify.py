#!/usr/bin/env python3
"""Verify an owner-test artifact on a fresh native runner and OS credential store."""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import signal
import struct
import subprocess
import sys
import tempfile
import time
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile


REPO = Path(__file__).resolve().parents[2]
TARGETS = {
    "darwin": ("arm64", ".zip"),
    "linux": ("x64", ".deb"),
    "win32": ("x64", ".exe"),
}
UNVERIFIED = [
    "Accepting setup and using the workspace and manual model picker through the GUI",
    "Interactive Office and PDF viewing, browser navigation, Stop and Resume",
    "Downloaded-file quarantine behavior, browser publisher checks and production signature policy",
    "Installer repair, update and uninstall",
    "X workbook proposal and apply through the desktop and service, and reopen in Microsoft Excel",
]


def require(condition, message):
    if not condition:
        raise ValueError(message)


def invoke(purpose, *command, cwd=None, timeout=60, data=None):
    # The backend smoke can include registration details in captured output on
    # failure. Keep child output out of the public runner log and status file.
    try:
        result = subprocess.run(
            command, cwd=cwd, input=data, capture_output=True, timeout=timeout, check=False
        )
    except subprocess.TimeoutExpired:
        raise ValueError(f"{purpose} timed out after {timeout} seconds") from None
    except OSError as error:
        raise ValueError(f"{purpose} could not start (OS error {error.errno})") from None
    return result


def run(purpose, *command, cwd=None, timeout=60, data=None):
    result = invoke(purpose, *command, cwd=cwd, timeout=timeout, data=data)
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


def extract_cells(office, data):
    rows, warnings = json.loads(run("Office workbook extraction", office, "--extract", ".xlsx", "46000", data=data))
    cells = dict(rows)
    require(set(warnings) <= {"Cached formula results are unverified"} and len(cells) == len(rows),
            "Workbook extraction was incomplete or ambiguous")
    return cells


def workbook_request(cell, before, value, data):
    return json.dumps({
        "sheet": SHEET, "header": 1, "append": 0,
        "changes": [{"cell": cell, "before": before, "value": value}],
    }).encode("utf-8") + b"\n" + data


def verify_workbook_edit(workbook, office, sample, original):
    edited = invoke("X workbook correction", workbook, data=workbook_request("C2", ANSWER, CORRECTION, original))
    require(edited.returncode == 0 and edited.stdout != original and edited.stdout.startswith(b"PK"),
            f"X workbook correction did not produce edited XLSX bytes (exit {edited.returncode})")
    # A separate read-only Office process checks the edit and every other cited cell.
    require(extract_cells(office, edited.stdout) == {**EXPECTED_CELLS, "Q&A!C2": CORRECTION},
            "Reopened workbook did not retain the correction and surrounding cells")
    refused = invoke("X workbook formula refusal", workbook, data=workbook_request("D2", 2, 7, edited.stdout))
    require(refused.returncode != 0 and not refused.stdout and b"Changed or formula target" in refused.stderr,
            "X workbook helper did not explicitly refuse replacing a formula")
    require(sample.read_bytes() == original, "X workbook correction changed the source bytes")


SETUP_TITLE = "Set up OpenDiligence"

MAC_WINDOWS = r"""
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
function run(argv) {
    const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
    let pid = 0;
    for (let i = 0; i < Number(apps.count); i++) {
        const app = apps.objectAtIndex(i);
        if (ObjC.unwrap(app.bundleIdentifier) === "app.opendiligence.desktop" &&
            ObjC.unwrap(app.bundleURL.path) === argv[0])
            pid = Number(app.processIdentifier);
    }
    const windows = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(17, 0)) || [];
    return JSON.stringify({pid, windows: windows.filter(w => w.kCGWindowLayer === 0 &&
        w.kCGWindowBounds.Width > 0 && w.kCGWindowBounds.Height > 0).map(w => ({
        pid: w.kCGWindowOwnerPID, title: w.kCGWindowName || ""
    }))});
}
"""


def mac_windows(bundle):
    return json.loads(run("macOS window enumeration", "/usr/bin/osascript", "-l", "JavaScript",
                          "-e", MAC_WINDOWS, bundle, timeout=10))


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


def verify_launch(desktop, cli, system):
    require(run("fresh installation state", cli, "--installation") == "new",
            "Desktop launch requires a fresh OS receipt")
    require(system != "linux" or os.environ.get("DISPLAY"), "Desktop launch requires an X11 display")
    bundle = desktop.parents[2] if system == "darwin" else None
    command = ["/usr/bin/open", "-n", "-W", bundle, "--args", "--live"] if bundle else [desktop, "--live"]
    process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               start_new_session=system == "linux")
    window = None
    mac_pid = None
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
                state = mac_windows(bundle)
                mac_pid = state["pid"]
                owned = mac_process_tree(mac_pid)
                titles = {item["title"] for item in state["windows"] if item["pid"] in owned}
                if SETUP_TITLE in titles:
                    observed = "macOS displayed the OpenDiligence setup prompt via LaunchServices"
                elif "" in titles:
                    observed = "macOS displayed a window owned by the LaunchServices app or its dialog process (title unavailable)"
            if observed:
                break
            time.sleep(0.3)
        require(observed, "Desktop launch had no verifiable visible window within 30 seconds")
    finally:
        if system == "linux":
            # The GTK prompt can be a child process. Stop the isolated launch group.
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
        elif system == "darwin":
            # open -W is a waiter, not the app. Address only the exact bundle's
            # process and its dialog children, never a process matched by name.
            if process.poll() is None and not mac_pid:
                try:
                    mac_pid = mac_windows(bundle)["pid"]
                except (OSError, ValueError):
                    # The original probe can fail when the runner has no GUI
                    # session. Stop the LaunchServices waiter in that case.
                    process.terminate()
            owned = mac_process_tree(mac_pid)
            for pid in sorted(owned - {mac_pid}) + ([mac_pid] if mac_pid else []):
                try:
                    os.kill(pid, signal.SIGTERM)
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
            if system == "linux":
                os.killpg(process.pid, signal.SIGKILL)
            elif system == "darwin":
                for pid in mac_process_tree(mac_pid):
                    try:
                        os.kill(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            process.kill()
            process.wait(timeout=5)
            raise ValueError("Desktop launch did not close within eight seconds")
    require(run("installation state after desktop launch", cli, "--installation") == "new",
            "Opening and closing the first-run window changed the OS receipt")
    return observed


def main():
    output = Path(os.environ.get("OD_OUTPUT", ""))
    require(output.is_absolute() and output.is_dir(), "OD_OUTPUT must be the absolute download directory")
    status = {"status": "failed", "checks": [], "unverified": UNVERIFIED}
    try:
        package, metadata = artifact(output, sys.platform)
        status.update(metadata)
        if metadata["candidate"] == "F":
            status["unverified"] = [item for item in UNVERIFIED if not item.startswith("X ")]
        status["checks"].append("Manifest identity, native host, package size and SHA-256 matched")
        with tempfile.TemporaryDirectory(prefix="od-verify-") as directory:
            desktop, resources, installed = install(package, sys.platform, Path(directory).resolve())
            status["checks"].append(installed)
            cli, office, workbook = verify_binaries(desktop, resources, metadata)
            status["checks"].append("Native executable architectures, versions and embedded SHA-256 pins matched")
            if sys.platform == "win32":
                refused = invoke("detached argument check", desktop, "--spawn-detached", cli, "--version", data=b"G")
                require(refused.returncode == 1 and refused.stdout.strip() == b"ERR 0 unverified service",
                        "Windows launcher did not enforce the detached service argument check")
                status["checks"].append("Windows launcher refused an unsupported detached command")
            handshake = run("installed desktop Office handshake", desktop, "--office-check")
            require(handshake.startswith("office: installed sidecar verified"),
                    "Desktop did not report a completed Office handshake")
            status["checks"].append("Installed desktop completed Office handshake")
            status["checks"].append(verify_launch(desktop, cli, sys.platform))
            status["checks"].append("First-run launch left the OS installation receipt fresh")
            run("controlled installed-service chat", sys.executable, "-B", REPO / "script/owner-test/connection.py",
                cli, timeout=180)
            status["checks"].append("Installed service verified a manual model and used two cited sources in one chat")
            status["checks"].append("Revocation preserved chat history and blocked continuation before provider dispatch")
            sample = Path(directory).resolve() / "synthetic-qa.xlsx"
            original = create_workbook(sample)
            preview = run("installed desktop workbook open", desktop, "--office-check", sample, timeout=150)
            require(re.search(r" opened: \d+ pages, 1 sheets? ", preview),
                    "Installed desktop did not report opening the synthetic workbook")
            cells = extract_cells(office, original)
            require(cells == EXPECTED_CELLS, "Office did not extract the expected cited workbook cells")
            require(sample.read_bytes() == original, "Opening the workbook changed the source bytes")
            status["checks"].append("Installed desktop opened synthetic XLSX and Office extracted cited cells")
            if metadata["candidate"] == "X":
                verify_workbook_edit(workbook, office, sample, original)
                status["checks"].append("X helper corrected a cell, Office reopened the result, and a formula edit was refused")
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
