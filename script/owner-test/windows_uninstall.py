"""Uninstall the installed Windows app with and without its data, in the disposable runner's own profile."""
import ctypes
from ctypes import wintypes
import json
from pathlib import Path
import subprocess
import time

CREDENTIAL = "{service: 'app.opendiligence.desktop', name: 'installation'}"
EARLIER = "00000000-0000-4000-8000-000000000001"
WM_CLICK_BUTTON, WM_CLICK_VERIFICATION = 0x0400 + 102, 0x0400 + 113
UNINSTALL = 100


def snapshot(root):
    return {path.relative_to(root): path.read_bytes() for path in root.rglob("*") if path.is_file()}


def junction(link, target, run):
    run("junction", "cmd", "/c", "mklink", "/J", link, target)


def press(process, tick, require):
    """Answer the uninstaller's own dialog, as a click would."""
    user = ctypes.windll.user32
    user.FindWindowW.restype = wintypes.HWND
    user.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    deadline = time.monotonic() + 30
    window = None
    while not window and time.monotonic() < deadline:
        require(process.poll() is None, f"The uninstaller ended with status {process.poll()} without asking")
        window = user.FindWindowW(None, "Uninstall OpenDiligence")
        time.sleep(0.2)
    require(window, "The uninstaller showed no dialog")
    if tick:
        user.SendMessageW(window, WM_CLICK_VERIFICATION, 1, 0)
    user.SendMessageW(window, WM_CLICK_BUTTON, UNINSTALL, 0)


def check(package, desktop, work, require, invoke, run):
    root = desktop.parent
    data = Path.home() / ".opendiligence"
    require(not data.exists(), "The uninstall check needs a profile without app data")
    log = work / "uninstall.log"

    def text():
        return log.read_text(encoding="utf-8") if log.is_file() else ""

    def uninstall(*args):
        return invoke("Windows uninstall", desktop, "--uninstall", "--log", log, *args, cwd=work)

    def gone():
        deadline = time.monotonic() + 60
        while root.exists() and time.monotonic() < deadline:
            time.sleep(0.25)
        require(not root.exists(), "Windows uninstall did not remove the setup directory:\n" + text())

    def setup():
        run("Windows silent setup", package, "--silent", "--dir", root, timeout=300)

    def backend(flag):
        return run("Installed backend " + flag, root / "opencode-cli.exe", flag)

    # A deal folder with a Q&A log next to the app's data, and one that a link in the data leads to.
    deal = Path.home() / "Synthetic deal"
    (deal / "Archive").mkdir(parents=True)
    (deal / "terms.txt").write_text("synthetic terms")
    (deal / "Q&A log.xlsx").write_bytes(b"synthetic log")
    (deal / "Archive" / "Q&A log 1.xlsx").write_bytes(b"synthetic older log")
    deals = snapshot(deal)

    def fill():
        profile = Path(json.loads(backend("--install"))["profile"])
        for path in (profile / "data" / "chat.db", profile / "config" / "opencode.json",
                     data / EARLIER / "data" / "earlier.db"):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"synthetic")
        read_only = profile / "data" / "read-only.txt"
        read_only.write_text("synthetic")
        read_only.chmod(0o444)
        junction(profile / "data" / "link", deal, run)
        return profile

    profile = fill()
    before = snapshot(data)

    # Refusals leave the app and all of its data in place.
    junction(data / "link", deal, run)
    refused = uninstall("--quiet", "--delete-data")
    require(refused.returncode == 1 and "is a junction or link" in text(), "A link among the installations was not refused")
    (data / "link").rmdir()
    (data / "own notes.txt").write_text("synthetic")
    refused = uninstall("--quiet", "--delete-data")
    require(refused.returncode == 1 and "isn't part of the app's data" in text(), "A foreign file was not refused")
    (data / "own notes.txt").unlink()
    with (profile / "data" / "chat.db").open("rb"):
        refused = uninstall("--quiet", "--delete-data")
        require(refused.returncode == 1 and "is in use" in text(), "Data in use was not refused")
    require(desktop.is_file() and snapshot(data) == before, "A refused uninstall changed the app or its data")

    plan = uninstall("--plan", "--quiet").stdout.decode()
    require(str(data) not in plan, "An uninstall without the option plans to delete data")
    plan = uninstall("--plan", "--quiet", "--delete-data").stdout.decode()
    require(f"delete {data}" in plan and str(deal) not in plan, "The plan does not name the data folder alone")

    # An update, then an uninstall with the box left alone, keep everything.
    setup()
    require(snapshot(data) == before, "An update changed the app's data")
    process = subprocess.Popen([desktop, "--uninstall", "--log", log], cwd=work)
    press(process, False, require)
    require(process.wait(120) == 0, "The uninstall without data failed:\n" + text())
    gone()
    require(snapshot(data) == before, "An uninstall without the tick changed the app's data")

    # A new setup finds the old data. With the tick all of it goes, and nothing else.
    setup()
    require(json.loads(backend("--installation"))["profile"] == str(profile), "A new setup did not find the kept data")
    process = subprocess.Popen([desktop, "--uninstall", "--log", log], cwd=work)
    press(process, True, require)
    require(process.wait(120) == 0, "The uninstall with data failed:\n" + text())
    gone()
    left = [path.name for path in Path.home().glob(".opendiligence*")]
    require(not left, f"The uninstall with data left {left}")
    require(snapshot(deal) == deals, "The uninstall with data changed the deal folder")
    receipt = run("receipt", "bun", "-e", f"console.log(await Bun.secrets.get({CREDENTIAL}))")
    require(receipt == "null", "The uninstall with data left the record in the credential store")
