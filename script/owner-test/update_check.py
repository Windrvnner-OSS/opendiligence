#!/usr/bin/env python3
"""Temporary: update an installed 0.1.2 whose service is running, with the real setup programs."""
import base64, hashlib, json, os, shutil, signal, subprocess, sys, tempfile, time
from pathlib import Path
from urllib.request import Request, ProxyHandler, build_opener

FIXED = os.environ.get("OD_FIXED")
STOP = os.environ.get("OD_STOP")
work = Path(tempfile.mkdtemp(prefix="od-update-")).resolve()
subprocess.run(["gh", "release", "download", "v0.1.2-beta", "-R", os.environ["GITHUB_REPOSITORY"],
                "-p", "OpenDiligence-0.1.2-windows-x64-setup.exe", "-D", str(work)], check=True)
new = next(item for item in Path(os.environ["OD_OUTPUT"]).iterdir() if item.suffix == ".exe")
app, home = work / "app", work / "home"
home.mkdir()
env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
cli = app / "opencode-cli.exe"
start = time.monotonic()


def say(*parts):
    print(f"[{time.monotonic() - start:6.1f}s]", *parts, flush=True)


def version():
    say("installed", subprocess.run([str(cli), "--version"], capture_output=True).stdout, "sha256 of setup", hashlib.sha256(new.read_bytes()).hexdigest())


def setup(package):
    begun = time.monotonic()
    subprocess.run([str(package), "--silent", "--dir", str(app)], check=True, timeout=300)
    say(package.name, f"setup took {time.monotonic() - begun:.1f}s")


def serve(profile, label, flags=0):
    registration = profile / "opencode" / "service.json"
    log = (work / f"{label}.txt").open("wb")
    child = subprocess.Popen([str(cli), "serve", "--service"], env=env, stdout=log, stderr=log, creationflags=flags)
    limit = time.monotonic() + 30
    while time.monotonic() < limit:
        if child.poll() is not None:
            say(label, "EXITED", child.returncode, (work / f"{label}.txt").read_text(errors="replace")[-300:])
            return None
        try:
            info = json.loads(registration.read_text())
            if info["pid"] == child.pid:
                request = Request(info["url"] + "/api/info", headers={"Authorization": "Basic " + base64.b64encode(
                    ("opencode:" + info["password"]).encode()).decode()})
                say(label, "ANSWERS", build_opener(ProxyHandler({})).open(request, timeout=10).status)
                return child
        except (OSError, ValueError):
            pass
        time.sleep(.1)
    say(label, "TIMED OUT")


def lock(profile):
    found = list(profile.glob("*.lock"))
    return found and f"lock left, heartbeat {time.time() - (found[0] / 'heartbeat').stat().st_mtime:.0f}s old" or "no lock"


setup(work / "OpenDiligence-0.1.2-windows-x64-setup.exe")
profile = Path(json.loads(subprocess.run([str(cli), "--install"], env=env, check=True, capture_output=True).stdout)["profile"])
if STOP:
    # The app's own stop: Ctrl+Break. Both starts use the build under test.
    setup(new)
    if FIXED:
        shutil.copy2(FIXED, cli)
    old = serve(profile, "first", subprocess.CREATE_NEW_PROCESS_GROUP)
    os.kill(old.pid, signal.CTRL_BREAK_EVENT)
    say("ctrl-break exit", old.wait(timeout=30), lock(profile))
else:
    old = serve(profile, "released")
    setup(new)
    if FIXED:
        shutil.copy2(FIXED, cli)
    say("old service exit", old.poll(), lock(profile))
version()
again = serve(profile, "updated")
if again:
    second = subprocess.run([str(cli), "serve", "--service"], env=env, capture_output=True, timeout=30)
    say("second service beside it exits", second.returncode, "first still runs", again.poll() is None)
    again.kill()
    again.wait()
    pair = [subprocess.Popen([str(cli), "serve", "--service"], env=env, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL) for _ in range(2)]
    time.sleep(12)
    left = sum(child.poll() is None for child in pair)
    say("two at once after a kill, still running:", left)
    for child in pair:
        child.kill()
sys.exit(0 if again and left == 1 and second.returncode == 1 else 1)
