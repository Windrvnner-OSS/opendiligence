#!/usr/bin/env python3
"""Temporary: replace an installed 0.1.2 app on a Mac while its service runs, then start the new one."""
import base64, json, os, shutil, signal, subprocess, sys, tempfile, time
from pathlib import Path
from urllib.request import Request, ProxyHandler, build_opener

from verify import runner_keychain

work = Path(tempfile.mkdtemp(prefix="od-update-")).resolve()
subprocess.run(["gh", "release", "download", "v0.1.2-beta", "-R", os.environ["GITHUB_REPOSITORY"],
                "-p", "OpenDiligence-0.1.2-macos-arm64.zip", "-D", str(work)], check=True)
new = next(item for item in Path(os.environ["OD_OUTPUT"]).iterdir() if item.suffix == ".zip")
apps = work / "Applications"
apps.mkdir()
cli = apps / "OpenDiligence.app/Contents/Resources/opencode-cli"
start = time.monotonic()


def say(*parts):
    print(f"[{time.monotonic() - start:6.1f}s]", *parts, flush=True)


def put(package):
    shutil.rmtree(apps / "OpenDiligence.app", ignore_errors=True)
    subprocess.run(["/usr/bin/ditto", "-x", "-k", str(package), str(apps)], check=True, timeout=300)
    say(package.name, "in place", subprocess.run([str(cli), "--version"], capture_output=True, timeout=30).stdout)


def serve(profile, label):
    registration = profile / "opencode" / "service.json"
    log = (work / f"{label}.txt").open("wb")
    child = subprocess.Popen([str(cli), "serve", "--service"], stdout=log, stderr=log, start_new_session=True)
    limit = time.monotonic() + 45
    while time.monotonic() < limit:
        if child.poll() is not None:
            say(label, "EXITED", child.returncode, (work / f"{label}.txt").read_text(errors="replace")[-400:])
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
    say(label, "NO ANSWER in 45s", (work / f"{label}.txt").read_text(errors="replace")[-400:])
    subprocess.run(["ps", "-axo", "pid,etime,command"], check=False)
    child.kill()


def lock(profile):
    return "lock left" if list(profile.glob("*.lock")) else "no lock"


with runner_keychain(work, "update"):
    put(work / "OpenDiligence-0.1.2-macos-arm64.zip")
    profile = Path(json.loads(subprocess.run([str(cli), "--install"], check=True, capture_output=True,
                                             timeout=60).stdout)["profile"])
    old = serve(profile, "released")
    put(new)
    say("old service still running:", old.poll() is None)
    beside = subprocess.run([str(cli), "serve", "--service"], capture_output=True, timeout=60)
    say("new beside old exits", beside.returncode, "old still runs", old.poll() is None)
    old.send_signal(signal.SIGTERM)
    say("old stops the app's way, exit", old.wait(timeout=60), lock(profile))
    first = serve(profile, "updated")
    again = None
    if first:
        first.kill()
        first.wait()
        say("new service killed,", lock(profile))
        again = serve(profile, "after-kill")
        if again:
            again.terminate()
            say("clean stop, exit", again.wait(timeout=60), lock(profile))
sys.exit(0 if first and again else 1)
