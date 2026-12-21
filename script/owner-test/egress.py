#!/usr/bin/env python3
"""Fail the owner tests when installed OpenDiligence processes leave the machine (issue #51).

  egress.py start DIR                 begin a per-process network capture
  egress.py wrap DIR PHASE CMD...     run CMD (under the capture) and record its time window as PHASE
  egress.py install DIR PACKAGES      find the backend and browser engine to use below
  egress.py crash DIR [REPO]          crash the bundled Bun backend once, in the environment the desktop gives it
                                      (read from REPO's shell_env.rs, default this checkout)
  egress.py doh DIR [ENGINE]          load a loopback page in the browser engine (default and private contexts)
                                      with the system resolver set to 8.8.8.8
  egress.py check DIR                 end the capture, write DIR/summary.json, and exit 1 on any failure

The checks talk only to local stand-ins, so an OpenDiligence process (or a helper it started) that reaches
any other address, or looks up any name, is a failure; so is any process reaching bun.report. Two lookups are
allowed because the name is fixed and carries no user data: Windows proxy auto-discovery (wpad), and the
machine's own loopback address.

macOS: tcpdump on the pktap interface tags each packet with its process and the process it acts for.
Windows: the Filtering Platform connection audit, process creation audit (for parents) and DNS Client log.
Linux: strace on the command's process tree (execve and clone for parents, connect and sends for traffic).
On macOS a helper is recognised only by the process it acts for. On Linux Bun does not upload crash reports,
so there the crash check only guards against that changing. The summary keeps processes, names, addresses,
ports and counts, never payloads.
"""
from collections import Counter
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import getpass
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import xml.etree.ElementTree as ET

MAC = sys.platform == "darwin"
WIN = sys.platform == "win32"
LINUX = sys.platform.startswith("linux")
HERE = Path(__file__).resolve().parent
APP = re.compile(r"opencode|opendiligence", re.I)
ALLOWED_NAMES = re.compile(r"(wpad(\.[\w.-]+)?|localhost|\d+\.\d+\.\d+\.127\.in-addr\.arpa|1\.(0\.){31}ip6\.arpa)\.?", re.I)
# Chromium checks for IPv6 by connecting a UDP socket here, which sends nothing. Anything sent on it counts.
IPV6_PROBE = ("2001:4860:4860::8888", "443")
SHELL_ENV = "packages/desktop/apps/desktop/src/workspace/servers/sidecar/shell_env.rs"
PAGE_TITLE = "ODMARK-EGRESS-PAGE"
ENGINE_SECONDS = 60


def main():
    command, d = sys.argv[1], Path(sys.argv[2]).resolve()
    d.mkdir(parents=True, exist_ok=True)
    if command == "start":
        return start(d)
    if command == "wrap":
        began = time.time()
        code = subprocess.run(traced(d, sys.argv[3], sys.argv[4:])).returncode
        phase(d, sys.argv[3], began, time.time(), exit=code)
        return code
    if command == "install":
        return install(d, Path(sys.argv[3]))
    if command == "crash":
        return crash(d, Path(sys.argv[3]) if len(sys.argv) > 3 else HERE.parent.parent)
    if command == "doh":
        return doh(d, Path(sys.argv[3]) if len(sys.argv) > 3 else Path(paths(d)["engine"]))
    if command == "check":
        return check(d)
    raise SystemExit(f"unknown command {command}")


def phase(d, name, began, ended, **extra):
    with (d / "phases.jsonl").open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(dict(name=name, start=began, end=ended, **extra)) + "\n")


def paths(d):
    return json.loads((d / "paths.json").read_text(encoding="utf-8"))


def traced(d, name, cmd):
    """On Linux, run CMD as this user under strace (run as root, so sudo inside CMD still works)."""
    if not LINUX:
        return cmd
    user = getpass.getuser()
    return ["sudo", "-E", "env", f"PATH={os.environ['PATH']}", f"HOME={Path.home()}", f"USER={user}",
            f"LOGNAME={user}", "strace", "-f", "--seccomp-bpf", "-qq", "-ttt", "-s", "512", "-xx", "-u", user,
            "-e", "trace=execve,clone,clone3,fork,vfork,socket,close,connect,sendto,sendmsg,sendmmsg",
            "-o", str(d / f"strace-{name}.txt"), "--", *map(str, cmd)]


def start(d):
    (d / "started").write_text(str(time.time()))
    if MAC:
        # -k prints pktap metadata: interface, process (proc) and the process it acts for (eproc).
        subprocess.Popen(["sudo", "-n", "/usr/sbin/tcpdump", "-i", "pktap,all", "-kA", "-n", "-tt", "-l"],
                         stdout=(d / "pktap.txt").open("wb"), stderr=(d / "tcpdump.err").open("wb"),
                         stdin=subprocess.DEVNULL, start_new_session=True)
        time.sleep(5)
        if "listening on" not in (d / "tcpdump.err").read_text(errors="replace"):
            raise SystemExit("tcpdump did not start: " + (d / "tcpdump.err").read_text(errors="replace"))
    if WIN:
        for args in (
            # Filtering Platform Connection and Process Creation (subcategory GUIDs avoid localized names).
            ["auditpol", "/set", "/subcategory:{0CCE9226-69AE-11D9-BED3-505054503030}", "/success:enable", "/failure:enable"],
            ["auditpol", "/set", "/subcategory:{0CCE922B-69AE-11D9-BED3-505054503030}", "/success:enable"],
            ["wevtutil", "sl", "Security", "/ms:2147483648"],
            ["wevtutil", "sl", "Microsoft-Windows-DNS-Client/Operational", "/e:true", "/ms:536870912"],
        ):
            subprocess.run(args, check=True)
    return 0


def install(d, packages):
    root = d / "app"
    if MAC:
        package, = packages.glob("OpenDiligence-*.zip")
        subprocess.run(["/usr/bin/ditto", "-x", "-k", package, root], check=True)
        resources = root / "OpenDiligence.app/Contents/Resources"
        cli = resources / "opencode-cli"
        engine = resources / "engines/browser/OpenCode Browser Engine.app/Contents/MacOS/opencode-browser-engine"
    elif WIN:
        package, = packages.glob("OpenDiligence-*-setup.exe")
        subprocess.run([package, "--silent", "--dir", root], check=True, timeout=300)
        cli = root / "opencode-cli.exe"
        engine = root / "engines/browser/OpenCode Browser Engine/opencode-browser-engine.exe"
    else:
        # verify.py leaves the Debian package installed. Its AppArmor profile covers only this path, which the
        # browser engine's sandbox needs on Ubuntu 24.04.
        root = Path("/usr/share/opendiligence")
        cli = root / "opencode-cli"
        engine = root / "engines/browser/OpenCode Browser Engine/opencode-browser-engine"
    if not (cli.is_file() and engine.is_file()):
        raise SystemExit("installed backend or browser engine missing")
    (d / "paths.json").write_text(json.dumps({"cli": str(cli), "engine": str(engine)}))
    print(cli, engine, sep="\n")
    return 0


def service_env(repo):
    """The environment the desktop gives the backend: shell_env::service_env in REPO, read as text."""
    source = (repo / SHELL_ENV).read_text(encoding="utf-8")
    body = source[source.index("fn service_env("):]
    body = re.sub(r"(^|\s)//.*", "", body[:body.index("\n}")])  # a commented-out line sets nothing
    names = re.findall(r'"([A-Za-z_]+)"', body[body.index("["):body.index("]")])
    fixed = re.findall(r'\(\s*"([A-Za-z_]+)"\.to_owned\(\),\s*"([^"]*)"\.to_owned\(\),?\s*\)', body)
    if not names:
        raise SystemExit(f"no environment names found in {repo / SHELL_ENV}")
    return {**{key: os.environ[key] for key in names if key in os.environ}, **dict(fixed)}


def crash(d, repo):
    env = dict(service_env(repo), BUN_BE_BUN="1")  # BUN_BE_BUN=1: the compiled backend runs as the Bun CLI
    print("backend environment:", sorted(env))
    # A folder of its own that is never deleted: the crash reporter's child process may still use it.
    cwd = d / "crash"
    cwd.mkdir(exist_ok=True)
    began = time.time()
    # Reads address 0x10: a real segmentation fault / access violation inside the backend.
    run = subprocess.run(traced(d, "crash", [paths(d)["cli"], "-e", "require('bun:ffi').read.u8(16)"]), cwd=cwd,
                         env=env, capture_output=True, text=True, errors="replace", timeout=180)
    time.sleep(30)  # leave time for a report upload, which may come from a child process
    output = run.stdout + run.stderr
    crashed = bool(re.search(r"segmentation fault|access violation|panic", output, re.I))
    phase(d, "crash", began, time.time(), exit=run.returncode, crashed=crashed)
    print(output[-1500:])
    return 0


def doh(d, engine):
    servers = set_dns(["8.8.8.8"]) if not LINUX else ["8.8.8.8 (this engine only)"]
    print("resolver:", servers)
    html = f"<!doctype html><title>{PAGE_TITLE}</title><p>synthetic</p>".encode()

    class Page(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)

    try:
        with ThreadingHTTPServer(("127.0.0.1", 0), Page) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            for kind in ("default", "private"):
                began = time.time()
                result = run_engine(d, engine, f"http://127.0.0.1:{server.server_port}/", kind)
                phase(d, f"doh-{kind}", began, time.time(), **result)
                print(kind, json.dumps(result))
            server.shutdown()
    finally:
        if not LINUX:
            print("resolver restored:", set_dns(None))
    return 0


def run_engine(d, engine, url, kind):
    out = d / f"engine-{kind}"
    out.mkdir(parents=True, exist_ok=True)
    # Unix socket paths are limited to about 100 bytes.
    short = Path(tempfile.mkdtemp(prefix="ode", dir="/tmp" if not WIN else os.environ.get("RUNNER_TEMP")))
    sock, profile = short / "e.sock", out / "profile"
    env = dict(os.environ, OPENCODE_BROWSER_PROFILE=str(profile))
    began = time.time() - 1
    cmd = [engine, "--socket", sock, "--lang", "en-US", "--cpu-frames"]
    if LINUX:
        # Only the engine sees 8.8.8.8 as its resolver, through a private mount of /etc/resolv.conf.
        resolv = d / "resolv.conf"
        resolv.write_text("nameserver 8.8.8.8\n")
        cmd = ["sudo", "-E", "unshare", "-m", "--propagation", "private", "sh", "-c",
               'mount --bind "$0" /etc/resolv.conf && exec "$@"', str(resolv), *traced(d, f"doh-{kind}", cmd)[2:]]
    child = subprocess.Popen(cmd, env=env, stdout=(out / "engine.out").open("wb"), stderr=subprocess.STDOUT,
                             stdin=subprocess.DEVNULL, start_new_session=not WIN)
    log = out / "client.log"
    try:
        subprocess.run(["pwsh", "-NoProfile", "-File", HERE / "egress-engine.ps1", "-Socket", sock, "-Url", url,
                        "-Seconds", str(ENGINE_SECONDS), "-Context", kind, "-Log", log],
                       timeout=ENGINE_SECONDS + 90)
        child.wait(timeout=20)
    except subprocess.TimeoutExpired:
        pass
    finally:
        if child.poll() is None:
            if WIN:
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(child.pid)], capture_output=True)
            else:
                subprocess.run(["sudo", "-n", "kill", "-KILL", "--", f"-{child.pid}"], capture_output=True)
            child.wait()
    text = log.read_text(errors="replace") if log.exists() else ""
    doh_pref = [json.loads(path.read_text(errors="replace")).get("dns_over_https")
                for path in local_states(profile, began)]
    shutil.rmtree(short, ignore_errors=True)
    return {"page_loaded": PAGE_TITLE in text, "local_state_dns_over_https": doh_pref}


def local_states(profile, since):
    # Chromium's "Local State" holds global prefs such as dns_over_https. A temporary engine profile
    # puts it under the per-user CEF data folder rather than the profile folder.
    roots = [profile, Path.home() / ".config", Path.home() / "Library/Application Support",
             *(Path(os.environ[key]) for key in ("LOCALAPPDATA", "APPDATA") if key in os.environ)]
    for root in roots:
        for top, dirs, files in os.walk(root):
            if len(Path(top).relative_to(root).parts) >= 4:
                dirs.clear()
            if "Local State" in files and (Path(top) / "Local State").stat().st_mtime >= since:
                yield Path(top) / "Local State"


def set_dns(servers):
    if MAC:
        listed = subprocess.run(["networksetup", "-listallnetworkservices"], capture_output=True, text=True).stdout
        for service in [line for line in listed.splitlines()[1:] if line and not line.startswith("*")]:
            subprocess.run(["sudo", "-n", "networksetup", "-setdnsservers", service, *(servers or ["Empty"])], check=True)
        subprocess.run(["sudo", "-n", "dscacheutil", "-flushcache"], check=True)
        subprocess.run(["sudo", "-n", "killall", "-HUP", "mDNSResponder"], check=True)
        time.sleep(3)
        shown = subprocess.run(["scutil", "--dns"], capture_output=True, text=True).stdout
        return sorted(set(re.findall(r"nameserver\[\d+\] : (\S+)", shown)))
    script = ("Get-NetAdapter | Where-Object Status -eq 'Up' | ForEach-Object { "
              + (f"Set-DnsClientServerAddress -InterfaceIndex $_.ifIndex -ServerAddresses {','.join(servers)}" if servers
                 else "Set-DnsClientServerAddress -InterfaceIndex $_.ifIndex -ResetServerAddresses")
              + " }; Clear-DnsClientCache; Start-Sleep 3; "
              "(Get-DnsClientServerAddress -AddressFamily IPv4 | Where-Object ServerAddresses).ServerAddresses -join ','")
    shown = subprocess.run(["pwsh", "-NoProfile", "-Command", script], capture_output=True, text=True, check=True).stdout
    return sorted(set(shown.strip().split(",")) - {""})


def check(d):
    phases = [json.loads(line) for line in (d / "phases.jsonl").read_text().splitlines()]
    began = float((d / "started").read_text())
    flows, dns, local = mac_events(d) if MAC else windows_events(began) if WIN else linux_events(d)

    def phase_of(stamp):
        # Phases follow each other closely, so an exact match wins over one that allows for clock differences.
        return next((p["name"] for slack in (0, 1) for p in phases if p["start"] - slack <= stamp <= p["end"] + slack),
                    "between-phases")

    names = {}
    for item in dns:
        for address in item["answers"]:
            names.setdefault(address, set()).add(item["name"])
    app_flows, app_dns, bun_report = Counter(), Counter(), Counter()
    for flow in flows:
        host = ",".join(sorted(names.get(flow["remote"], ())))
        key = (phase_of(flow["time"]), flow["process"], flow["proto"], f"{flow['remote']}:{flow['port']}", host)
        if flow["app"]:
            app_flows[key] += 1
        if "bun.report" in host:
            bun_report[key] += 1
    for item in dns:
        key = (phase_of(item["time"]), item["process"], "dns", item["name"], "")
        if item["app"] and not ALLOWED_NAMES.fullmatch(item["name"]):
            app_dns[key] += 1
        if "bun.report" in item["name"]:
            bun_report[key] += 1

    def rows(counter):
        return [dict(zip(("phase", "process", "kind", "destination", "dns_names"), key), count=count)
                for key, count in sorted(counter.items())]

    local_by_phase = Counter(phase_of(stamp) for stamp, _ in local)
    failures = [f"{label}: {row}" for label, counter in (
        ("OpenDiligence reached a non-local address", app_flows),
        ("OpenDiligence looked up a name", app_dns),
        ("bun.report was contacted", bun_report)) for row in rows(counter)]
    for p in phases:
        if p["name"] != "crash" and not local_by_phase[p["name"]]:
            failures.append(f"the capture saw no OpenDiligence loopback traffic during {p['name']}, so it cannot vouch for it")
        if p["name"] == "crash" and not p.get("crashed"):
            failures.append("the backend did not crash, so the crash-upload check proved nothing")
        if p["name"].startswith("doh-") and not p.get("page_loaded"):
            failures.append(f"{p['name']}: the browser engine did not load the page, so the check proved nothing")
    summary = {"platform": sys.platform, "phases": phases, "failures": failures,
               "app_remote": rows(app_flows), "app_dns": rows(app_dns), "bun_report": rows(bun_report),
               "app_loopback_events_by_phase": dict(sorted(local_by_phase.items())),
               "app_loopback_events_by_process": dict(Counter(process for _, process in local).most_common()),
               "counts": {"flows": len(flows), "dns": len(dns)}}
    (d / "summary.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps(summary, indent=2))
    for failure in failures:
        print(f"::error::{failure}")
    return 1 if failures else 0


def remote_address(value):
    try:
        address = ipaddress.ip_address(value.split("%")[0])
    except ValueError:
        return None
    mapped = address.ipv4_mapped if address.version == 6 else None
    if address.is_loopback or address.is_unspecified or (mapped and (mapped.is_loopback or mapped.is_unspecified)):
        return None
    return str(address.ipv4_mapped or address) if address.version == 6 else str(address)


def mac_events(d):
    subprocess.run(["sudo", "-n", "pkill", "-INT", "-x", "tcpdump"])
    time.sleep(3)
    # "<epoch> (<iface>, proc <name>:<pid>:..., eproc <name>:<pid>:..., ..., out, ...) IP <src>.<port> > <dst>.<port>: ..."
    line_re = re.compile(r"^(\d+\.\d+) \((.*?)\) IP6? (\S+) > (\S+): (.*)$")
    flows, dns, queries, local = [], [], {}, []
    for line in (d / "pktap.txt").read_text(errors="replace").splitlines():
        match = line_re.match(line)
        if not match:
            continue
        stamp, meta, src, dst, rest = match.groups()
        stamp = float(stamp)
        parts = [part.strip() for part in meta.split(",")]
        proc = next((re.sub(r":\d+(:.*)?$", "", part[5:]) for part in parts if part.startswith("proc ")), "?")
        eproc = next((re.sub(r":\d+(:.*)?$", "", part[6:]) for part in parts if part.startswith("eproc ")), "")
        app = bool(APP.search(proc) or APP.search(eproc))
        if parts[0] == "lo0":
            if app:
                local.append((stamp, proc))
            continue
        process = f"{proc} (for {eproc})" if eproc and eproc != proc else proc
        outbound = "in" not in parts
        host, _, port = (dst if outbound else src).rpartition(".")
        address = remote_address(host)
        if address is None or not port.isdigit():
            continue
        flows.append({"time": stamp, "process": process, "app": app, "proto": "tcp" if "Flags [" in rest else "udp",
                      "remote": address, "port": int(port)})
        if port != "53":
            continue
        query = re.search(r"^(\d+)[+%*-]* (?:\[\S+\] )?(?:A|AAAA|HTTPS|SVCB|CNAME|TXT|SRV|PTR)\? (\S+?)\.? ", rest)
        if outbound and query:
            queries[query.group(1)] = query.group(2)
            dns.append({"time": stamp, "process": process, "app": app, "name": query.group(2), "answers": []})
            continue
        reply = re.search(r"^(\d+)\S* \S+/\S+/\S+ (.*)", rest)
        if not outbound and reply and reply.group(1) in queries:
            answers = re.findall(r"\bA{1,4} ([0-9a-fA-F:.]*[0-9a-fA-F])", reply.group(2))
            dns.append({"time": stamp, "process": process, "app": app, "name": queries[reply.group(1)],
                        "answers": [remote_address(item) or item for item in answers]})
    return flows, dns, local


def windows_events(began):
    since = datetime.fromtimestamp(began - 5, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    # Process ID -> (name, the OpenDiligence process it is or descends from). IDs are reused, so events are
    # read in time order and a process's owner is settled when it starts.
    procs, flows, dns, local = {}, [], [], []

    def who(pid, name=None):
        known, app = procs.get(pid, (f"pid {pid}", None))
        name = name or known
        app = name if APP.search(name) else app if name == known else None
        return (name if app in (None, name) else f"{name} (started by {app})"), app is not None

    query = f"*[System[(EventID=5156 or EventID=5157 or EventID=4688) and TimeCreated[@SystemTime>='{since}']]]"
    lookups = f"*[System[(EventID=3008) and TimeCreated[@SystemTime>='{since}']]]"
    for event in sorted(wevtutil("Security", query) + wevtutil("Microsoft-Windows-DNS-Client/Operational", lookups),
                        key=event_time):
        data, stamp, kind = event_data(event), event_time(event), event_id(event)
        if kind == 4688:
            name, parent = basename(data.get("NewProcessName", "?")), basename(data.get("ParentProcessName", "?"))
            app = next((n for n in (name, parent) if APP.search(n)), None)
            procs[int(data.get("NewProcessId", "0"), 16)] = (
                name, app or procs.get(int(data.get("ProcessId", "0"), 16), ("", None))[1])
            continue
        if kind == 3008:
            execution = event.find("{*}System/{*}Execution")
            process, app = who(int(execution.get("ProcessID", "0")) if execution is not None else 0)
            answers = [remote_address(item.strip()) or item.strip() for item in data.get("QueryResults", "").split(";")
                       if re.match(r"^[0-9a-fA-F:.]+$", item.strip())]
            dns.append({"time": stamp, "process": process, "app": app, "name": data.get("QueryName", "?"),
                        "answers": answers})
            continue
        process, app = who(int(data.get("ProcessID", "0") or 0), basename(data.get("Application", "?")))
        address = remote_address(data.get("DestAddress", ""))
        if address is None:
            if app:
                local.append((stamp, process))
            continue
        proto = {"6": "tcp", "17": "udp"}.get(data.get("Protocol"), data.get("Protocol", "?"))
        flows.append({"time": stamp, "process": process, "app": app, "proto": proto, "remote": address,
                      "port": int(data.get("DestPort", "0") or 0)})
    return flows, dns, local


def linux_events(d):
    """Parse strace -f -ttt -xx output: parents from clone/fork, programs from execve, traffic from connect and sends."""
    # strace pads the process ID to five columns.
    line_re = re.compile(r"^(\d+) +(\d+\.\d+) (?:<\.\.\. (\w+) resumed>|(\w+)\()(.*)$")
    inet = re.compile(r'sa_family=AF_INET6?, sin6?_port=htons\((\d+)\), .*?(?:inet_addr\("|inet_pton\(AF_INET6, ")([^"]*)"')
    flows, dns, local = [], [], []
    for capture in sorted(d.glob("strace-*.txt")):
        lines = []
        for line in capture.read_text(errors="replace").splitlines():
            if match := line_re.match(line):
                result = re.search(r"= (-?\d+)(?: \S+.*)?$", match[5])
                lines.append((int(match[1]), float(match[2]), match[4], match[3] or match[4], match[5],
                              int(result[1]) if result else None))
        parent, exe, pending, group, opening, dns_fds, udp_fds, probe_fds = {}, {}, {}, {}, {}, set(), set(), set()
        # Parents first: a child can act before the line that records its parent's clone.
        for pid, _, call, name, rest, result in lines:
            if name in ("clone", "clone3", "fork", "vfork"):
                if call:
                    pending[pid] = "CLONE_THREAD" in rest
                if result and result > 0:
                    parent[result] = pid
                    # Threads share their process's sockets.
                    group[result] = group.get(pid, pid) if pending.pop(pid, False) else result
        pending.clear()
        for pid, stamp, call, name, rest, result in lines:
            if name == "execve":
                if call and (path := re.match(r'"([^"]*)"', rest)):
                    pending[pid] = unhex(path[1]).decode("utf-8", "replace")
                if result == 0 and pid in pending:
                    exe[pid] = pending.pop(pid)
            elif name == "socket":
                if call:
                    opening[pid] = "SOCK_DGRAM" in rest
                if result is not None:
                    fd = (group.get(pid, pid), result)
                    (udp_fds.add if opening.pop(pid, False) else udp_fds.discard)(fd)
                    probe_fds.discard(fd)
            elif call == "close" and (number := re.match(r"\d+", rest)):
                # The number can come back as a local socket that no traced call created.
                for fds in (udp_fds, dns_fds, probe_fds):
                    fds.discard((group.get(pid, pid), int(number[0])))
            elif call in ("connect", "sendto", "sendmsg", "sendmmsg"):
                fd = (group.get(pid, pid), int(re.match(r"(-?\d+)", rest)[1]))
                address = inet.search(rest)
                if call == "connect" and address:
                    # A closed socket's number is reused, so the latest connect decides.
                    (dns_fds.add if address[1] == "53" else dns_fds.discard)(fd)
                probe = call != "connect" and not address and fd in probe_fds
                lookup = (address and address[1] == "53") or (call != "connect" and fd in dns_fds)
                if not (address or lookup or probe):
                    continue
                process, app = linux_process(pid, parent, exe)
                if probe:
                    flows.append({"time": stamp, "process": process, "app": app, "proto": "udp",
                                  "remote": IPV6_PROBE[0], "port": int(IPV6_PROBE[1])})
                if lookup:
                    # The local stub resolver (127.0.0.53) makes a lookup look like loopback traffic, so a
                    # connect or send to port 53 counts as a lookup; a send also names what was looked up.
                    packet = re.search(r'"((?:\\x[0-9a-f]{2})+)"', rest) if call != "connect" else None
                    dns.append({"time": stamp, "process": process, "app": app,
                                "name": dns_name(unhex(packet[1])) if packet else "?", "answers": []})
                if not address:
                    continue
                remote = remote_address(unhex(address[2]).decode("ascii", "replace"))
                if remote is None:
                    if app and call == "connect":
                        local.append((stamp, process))
                    continue
                if call == "connect" and fd in udp_fds and (remote, address[1]) == IPV6_PROBE:
                    probe_fds.add(fd)
                    continue
                flows.append({"time": stamp, "process": process, "app": app, "remote": remote, "port": int(address[1]),
                              "proto": "udp" if fd in udp_fds else "tcp"})
    return flows, dns, local


def linux_process(pid, parent, exe):
    names, seen = [], set()
    while pid not in seen and len(seen) < 64:
        seen.add(pid)
        if pid in exe:
            names.append(Path(exe[pid]).name)
        if pid not in parent:
            break
        pid = parent[pid]
    own = names[0] if names else "?"
    app = next((name for name in names if APP.search(name)), None)
    return (own if app in (None, own) else f"{own} (started by {app})"), app is not None


def unhex(text):
    """strace -xx prints every byte of a string as \\xNN."""
    return bytes.fromhex(text.replace("\\x", ""))


def dns_name(data):
    labels, at = [], 12
    while at < len(data) and data[at] and len(labels) < 64:
        labels.append(data[at + 1:at + 1 + data[at]].decode("ascii", "replace"))
        at += 1 + data[at]
    return ".".join(labels) if labels and all(re.fullmatch(r"[\w-]+", label) for label in labels) else "?"


def basename(path):
    return Path(path.replace("\\", "/")).name


def wevtutil(log, query):
    raw = subprocess.run(["wevtutil", "qe", log, f"/q:{query}", "/f:xml", "/e:Events"], capture_output=True,
                         check=True).stdout.decode("utf-8", "replace")
    return list(ET.fromstring(raw)) if raw.strip() else []


def event_data(event):
    return {item.get("Name"): (item.text or "") for item in event.iterfind("{*}EventData/{*}Data")}


def event_id(event):
    return int(event.find("{*}System/{*}EventID").text)


def event_time(event):
    value = event.find("{*}System/{*}TimeCreated").get("SystemTime")
    return datetime.fromisoformat(value[:26].rstrip("Z") + "+00:00").timestamp()


if __name__ == "__main__":
    sys.exit(main())
