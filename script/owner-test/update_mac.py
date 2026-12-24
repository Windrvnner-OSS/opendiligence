#!/usr/bin/env python3
"""Temporary: replace an installed 0.1.2 app on a Mac while its service runs, then start the new one."""
import base64, hashlib, json, os, shutil, signal, subprocess, sys, tempfile, time
from pathlib import Path
from urllib.request import Request, ProxyHandler, build_opener

import verify
from verify import runner_keychain

SERVICE = "app.opendiligence.desktop"
PASSWORD = []
token = verify.secrets.token_urlsafe
verify.secrets.token_urlsafe = lambda size: PASSWORD.append(token(size)) or PASSWORD[-1]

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


def accounts(items):
    return [line.split('="', 1)[1].rstrip('"') for line in items.splitlines() if '"acct"<blob>="' in line]


def secret_of(account, profile):
    """The receipt's value, worked out from the file it seals. The service writes its own entry again."""
    if account.startswith("service-"):
        return None
    root = profile.parent
    return f"{root}\n" + hashlib.sha256((root / "installation.json").read_bytes()).hexdigest()


def asked(label, pid):
    found = subprocess.run("ps -axo pid,etime,comm | grep SecurityAgent | grep -v grep", shell=True,
                           capture_output=True, text=True).stdout.strip()
    stack = subprocess.run(["/usr/bin/sample", str(pid), "1"], capture_output=True, text=True).stdout
    calls = sorted({word for word in ("SecItemCopyMatching", "SecItemUpdate", "SecItemAdd", "SecKeychainItemCopyContent",
                                      "SecKeychainItemModifyContent", "SecKeychainItemModifyAttributesAndData",
                                      "SecKeychainItemDelete") if word in stack})
    say(label, "| macOS question open:", found or "no", "| waiting in:", calls or "nothing")


def acl(label):
    text = subprocess.run(["/usr/bin/security", "dump-keychain", "-a", str(work / "update.keychain-db")],
                          capture_output=True, text=True).stdout
    return label + "\n" + "\n".join(line.strip() for line in text.splitlines() if any(
        word in line for word in ('"acct"', "requirement", "authorizations", "applications", '"mdat"')))


def lock(profile):
    return "lock left" if list(profile.glob("*.lock")) else "no lock"


with runner_keychain(work, "update"):
    put(work / "OpenDiligence-0.1.2-macos-arm64.zip")
    profile = Path(json.loads(subprocess.run([str(cli), "--install"], check=True, capture_output=True,
                                             timeout=60).stdout)["profile"])
    old = serve(profile, "released")
    put(new)
    say("old service still running:", old.poll() is None)
    waiting = subprocess.Popen([str(cli), "serve", "--service"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(8)
    say("new service with no permission yet, exit:", waiting.poll())
    stack = subprocess.run(["/usr/bin/sample", str(waiting.pid), "2"], capture_output=True, text=True, timeout=60).stdout
    print(*sorted({line.strip(" +!:|").split("  (in")[0] for line in stack.splitlines()
                   if any(word in line for word in ("Sec", "securityd", "ucsp", "mach_msg"))})[:25], sep="\n")
    print(subprocess.run("ps -axo pid,etime,comm | grep -iE 'SecurityAgent|opencode-cli' | grep -v grep", shell=True,
                         capture_output=True, text=True).stdout)
    waiting.kill()
    waiting.wait()
    keychain = str(work / "update.keychain-db")
    items = subprocess.run(["/usr/bin/security", "dump-keychain", "-a", keychain], capture_output=True, text=True).stdout
    print(*[line.strip() for line in items.splitlines() if any(word in line for word in (
        '"acct"', '"svce"', "cdhash", "applications", "requirement", "description", "authorizations"))][:60], sep="\n")
    # What "Always Allow" gives: this app may read the saved records.
    for account in accounts(items):
        value = secret_of(account, profile)
        if not value:
            say("left as 0.1.2 saved it:", account)
            continue
        subprocess.run(["/usr/bin/security", "delete-generic-password", "-s", SERVICE, "-a", account, keychain],
                       check=True, capture_output=True)
        if value:
            subprocess.run(["/usr/bin/security", "add-generic-password", "-A", "-s", SERVICE, "-a", account,
                            "-w", value, keychain], check=True, capture_output=True)
            code = subprocess.run(["codesign", "-dvvv", str(cli)], capture_output=True, text=True).stderr
            hashed = next(line for line in code.splitlines() if line.startswith("CDHash=")).removeprefix("CDHash=")
            done = subprocess.run(["/usr/bin/security", "set-generic-password-partition-list", "-S",
                                   "apple-tool:,apple:,cdhash:" + hashed, "-s", SERVICE, "-a", account, "-k",
                                   PASSWORD[0], keychain], capture_output=True, text=True)
            say("allowed the new app to read", account, done.returncode)
    beside = subprocess.run([str(cli), "serve", "--service"], capture_output=True, timeout=60)
    say("new beside old exits", beside.returncode, "old still runs", old.poll() is None)
    old.send_signal(signal.SIGTERM)
    say("old stops the app's way, exit", old.wait(timeout=60), lock(profile))
    registration = profile / "opencode" / "service.json"
    log = (work / "updated.txt").open("wb")
    first = subprocess.Popen([str(cli), "serve", "--service"], stdout=log, stderr=log, start_new_session=True)
    time.sleep(12)
    say("updated service exit:", first.poll(), "registered:", registration.exists()
        and json.loads(registration.read_text())["pid"] == first.pid, (work / "updated.txt").read_text()[-600:])
    asked("updated service", first.pid)
    # The desktop reads the entry through this command before it trusts a service.
    reader = subprocess.Popen([str(cli), "--registration"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    time.sleep(10)
    say("--registration exit:", reader.poll())
    asked("--registration", reader.pid)
    print(acl("after the new service wrote it"))
    time.sleep(110)
    say("two minutes on: service exit", first.poll(), "--registration exit", reader.poll())
sys.exit(0)
