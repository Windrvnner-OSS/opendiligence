#!/usr/bin/env python3
"""Record where installed OpenDiligence processes connect on a disposable GitHub runner (issue #51).

  egress.py start DIR                 begin a per-process network capture
  egress.py wrap DIR PHASE CMD...     run CMD and record its time window as PHASE
  egress.py install DIR PACKAGES      install the downloaded package again for the checks below
  egress.py crash DIR                 force a crash in the bundled Bun backend, once in the environment
                                      the shipped desktop gives it and once with DO_NOT_TRACK=1 added
  egress.py doh DIR LABEL [ENGINE]    load a loopback page in the browser engine (default and private
                                      contexts) with the system resolver set to 8.8.8.8
  egress.py build-engine DIR          package the browser engine from this checkout
  egress.py stop DIR                  end the capture and write DIR/summary.json

macOS: tcpdump on the pktap interface tags each packet with its process. Windows: the Filtering
Platform connection audit (process image, remote address) and the DNS Client log (requesting
process). Synthetic data only. The summary keeps processes, host names, addresses, ports and
counts, never payloads.
"""
from collections import Counter
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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
HERE = Path(__file__).resolve().parent
APP = re.compile(r"opencode|opendiligence", re.I)
# What the shipped 0.1.1 desktop passes to the service after env_clear()
# (packages/desktop/apps/desktop/src/workspace/servers/sidecar/shell_env.rs before the fix).
SERVICE_ENV = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
               "ProgramData", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "PATH", "DISPLAY",
               "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_DATA_HOME"]
GOOGLE_DNS = {"8.8.8.8", "8.8.4.4", "2001:4860:4860::8888", "2001:4860:4860::8844"}
PAGE_TITLE = "ODMARK-EGRESS-PAGE"
ENGINE_SECONDS = 60


def main():
    command, d = sys.argv[1], Path(sys.argv[2])
    d.mkdir(parents=True, exist_ok=True)
    if command == "start":
        return start(d)
    if command == "wrap":
        began = time.time()
        code = subprocess.run(sys.argv[4:]).returncode
        phase(d, sys.argv[3], began, time.time(), exit=code)
        return code
    if command == "install":
        return install(d, Path(sys.argv[3]))
    if command == "crash":
        return crash(d, Path(paths(d)["cli"]))
    if command == "doh":
        return doh(d, sys.argv[3], Path(sys.argv[4]) if len(sys.argv) > 4 else Path(paths(d)["engine"]))
    if command == "build-engine":
        return build_engine(d)
    if command == "stop":
        return stop(d)
    raise SystemExit(f"unknown command {command}")


def phase(d, name, began, ended, **extra):
    with (d / "phases.jsonl").open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(dict(name=name, start=began, end=ended, **extra)) + "\n")


def paths(d):
    return json.loads((d / "paths.json").read_text(encoding="utf-8"))


def start(d):
    (d / "started").write_text(str(time.time()))
    if MAC:
        # -k prints pktap metadata: interface, process (proc) and delegating process (eproc).
        subprocess.Popen(["sudo", "-n", "/usr/sbin/tcpdump", "-i", "pktap,all", "-kA", "-n", "-tt", "-l"],
                         stdout=(d / "pktap.txt").open("wb"), stderr=(d / "tcpdump.err").open("wb"),
                         stdin=subprocess.DEVNULL, start_new_session=True)
        time.sleep(5)
        print((d / "tcpdump.err").read_text(errors="replace"))
        return 0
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
    else:
        package, = packages.glob("OpenDiligence-*-setup.exe")
        subprocess.run([package, "--silent", "--dir", root], check=True, timeout=300)
        cli = root / "opencode-cli.exe"
        engine = root / "engines/browser/OpenCode Browser Engine/opencode-browser-engine.exe"
    if not (cli.is_file() and engine.is_file()):
        raise SystemExit("installed backend or browser engine missing")
    (d / "paths.json").write_text(json.dumps({"cli": str(cli), "engine": str(engine)}))
    print(cli, engine, sep="\n")
    return 0


def crash(d, cli):
    base = {key: os.environ[key] for key in SERVICE_ENV if key in os.environ}
    # BUN_BE_BUN=1 makes the compiled backend run as the Bun CLI so it can execute a one-line script.
    probe = subprocess.run([cli, "--version"], env=dict(base, BUN_BE_BUN="1"), capture_output=True,
                           text=True, errors="replace", timeout=60)
    result = {"bun_version": probe.stdout.strip()[:40], "runs": {}}
    for name, extra in (("crash-shipped-env", {}), ("crash-do-not-track", {"DO_NOT_TRACK": "1"})):
        began = time.time()
        # A folder of its own that is never deleted: the crash reporter's child process may still use it.
        cwd = d / name
        cwd.mkdir(exist_ok=True)
        # Reads address 0x10: a real segmentation fault / access violation inside the backend.
        run = subprocess.run([cli, "-e", "require('bun:ffi').read.u8(16)"], cwd=cwd,
                             env=dict(base, BUN_BE_BUN="1", **extra), capture_output=True, text=True,
                             errors="replace", timeout=120)
        time.sleep(30)  # leave time for a report upload, which may come from a child process
        phase(d, name, began, time.time())
        output = run.stdout + run.stderr
        result["runs"][name] = {"exit": run.returncode, "output_tail": output[-1500:],
                                "crash_banner": bool(re.search(r"segmentation|access violation|crash|panic", output, re.I))}
    (d / "crash.json").write_text(json.dumps(result, indent=2))
    print(json.dumps(result, indent=2))
    return 0


def doh(d, label, engine):
    result = {"engine": str(engine), "resolver": set_dns(["8.8.8.8"])}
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
            url = f"http://127.0.0.1:{server.server_port}/"
            for kind in ("default", "private"):
                began = time.time()
                result[kind] = run_engine(engine, url, kind, d / f"engine-{label}-{kind}")
                phase(d, f"doh-{label}-{kind}", began, time.time())
            server.shutdown()
    finally:
        result["resolver_restored"] = set_dns(None)
    (d / f"doh-{label}.json").write_text(json.dumps(result, indent=2))
    print(json.dumps(result, indent=2))
    return 0


def run_engine(engine, url, kind, out):
    out.mkdir(parents=True, exist_ok=True)
    # Unix socket paths are limited to about 100 bytes.
    short = Path(tempfile.mkdtemp(prefix="ode", dir="/tmp" if MAC else os.environ.get("RUNNER_TEMP")))
    sock, profile = short / "e.sock", out / "profile"
    env = dict(os.environ, OPENCODE_BROWSER_PROFILE=str(profile))
    began = time.time() - 1
    child = subprocess.Popen([engine, "--socket", sock, "--lang", "en-US", "--cpu-frames"], env=env,
                             stdout=(out / "engine.out").open("wb"), stderr=subprocess.STDOUT,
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
                os.killpg(child.pid, signal.SIGKILL)
            child.wait()
    text = log.read_text(errors="replace") if log.exists() else ""
    doh_pref = {str(path): json.loads(path.read_text(errors="replace")).get("dns_over_https")
                for path in local_states(profile, began)}
    shutil.rmtree(short, ignore_errors=True)
    return {"client_connected": "connected" in text, "page_loaded": PAGE_TITLE in text,
            "local_state_dns_over_https": doh_pref}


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


def build_engine(d):
    sys.path.insert(0, str(HERE))
    import build

    engines = d / "engines"
    build.renderer("browser", d / "work", engines)
    if MAC:
        bundle = engines / "browser/OpenCode Browser Engine.app"
        build.adhoc_sign(bundle)
        engine = bundle / "Contents/MacOS/opencode-browser-engine"
    else:
        engine = engines / "browser/OpenCode Browser Engine/opencode-browser-engine.exe"
    print(engine, (engines / "browser/version").read_text().strip())
    (d / "paths.json").write_text(json.dumps({"engine": str(engine)}))
    return 0


def stop(d):
    phases = [json.loads(line) for line in (d / "phases.jsonl").read_text().splitlines()] if (d / "phases.jsonl").exists() else []
    began = float((d / "started").read_text())
    flows, dns, local = (mac_events(d) if MAC else windows_events(began))
    names = {}
    for item in dns:
        for address in item.get("answers", []):
            names.setdefault(address, set()).add(item["name"])

    def phase_of(stamp):
        return next((p["name"] for p in phases if p["start"] - 1 <= stamp <= p["end"] + 1), "between-phases")

    app_flows, app_dns, bun_report, dns_google, by_phase, lookups = Counter(), Counter(), Counter(), Counter(), {}, Counter()
    for flow in flows:
        stamp, process, proto, remote, port = flow
        where = phase_of(stamp)
        host = ",".join(sorted(names.get(remote, ())))
        if APP.search(process):
            app_flows[(where, process, proto, remote, port, host)] += 1
        if "bun.report" in host:
            bun_report[(where, process, "connect", f"{remote}:{port}")] += 1
        if remote in GOOGLE_DNS and port in (443, 853):
            dns_google[(where, process, "connect", f"{proto} {remote}:{port}")] += 1
    for item in dns:
        where = phase_of(item["time"])
        by_phase.setdefault(where, set()).add(item["name"])
        lookups[(where, item["process"], item["name"])] += 1
        if APP.search(item["process"]):
            app_dns[(where, item["process"], item["name"])] += 1
        if "bun.report" in item["name"]:
            bun_report[(where, item["process"], "dns", item["name"])] += 1
        if item["name"].rstrip(".") == "dns.google":
            dns_google[(where, item["process"], "dns", item["name"])] += 1

    def rows(counter, keys):
        return [dict(zip(keys, key), count=count) for key, count in sorted(counter.items())]

    summary = {
        "platform": sys.platform, "phases": phases,
        "app_remote_flows": rows(app_flows, ("phase", "process", "proto", "remote", "port", "dns_names")),
        "app_dns_queries": rows(app_dns, ("phase", "process", "name")),
        "bun_report": rows(bun_report, ("phase", "process", "kind", "detail")),
        "dns_google": rows(dns_google, ("phase", "process", "kind", "detail")),
        "dns_names_by_phase": {key: sorted(value) for key, value in sorted(by_phase.items())},
        "dns_lookups_by_process": rows(lookups, ("phase", "process", "name")),
        "app_local_events": dict(sorted(local.items())),
        "counts": {"flows": len(flows), "dns": len(dns)},
    }
    (d / "summary.json").write_text(json.dumps(summary, indent=2))
    print(json.dumps({key: summary[key] for key in ("app_remote_flows", "app_dns_queries", "bun_report", "dns_google",
                                                    "app_local_events", "counts")}, indent=2))
    return 0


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
    flows, dns, queries, samples, local = [], [], {}, [], Counter()
    capture = d / "pktap.txt"
    for line in (capture.read_text(errors="replace").splitlines() if capture.exists() else []):
        match = line_re.match(line)
        if not match:
            if len(samples) < 10 and line[:1].isdigit():
                samples.append(line[:160])
            continue
        stamp, meta, src, dst, rest = match.groups()
        stamp = float(stamp)
        parts = [part.strip() for part in meta.split(",")]
        proc = next((re.sub(r":\d+(:.*)?$", "", part[5:]) for part in parts if part.startswith("proc ")), "?")
        if parts[0] == "lo0":
            if APP.search(proc):
                local[proc] += 1
            continue
        eproc = next((re.sub(r":\d+(:.*)?$", "", part[6:]) for part in parts if part.startswith("eproc ")), "")
        if proc == "?" and len(samples) < 20:
            samples.append("meta: " + meta[:160])
        process = f"{proc} (for {eproc})" if eproc and eproc != proc else proc
        outbound = "in" not in parts
        remote = dst if outbound else src
        host, _, port = remote.rpartition(".")
        address = remote_address(host)
        if address is None or not port.isdigit():
            continue
        flows.append((stamp, process, "tcp" if "Flags [" in rest else "udp", address, int(port)))
        if port != "53":
            continue
        query = re.search(r"^(\d+)[+%*-]* (?:\[\S+\] )?(?:A|AAAA|HTTPS|SVCB|CNAME|TXT|SRV|PTR)\? (\S+?)\.? ", rest)
        if outbound and query:
            queries[query.group(1)] = query.group(2)
            dns.append({"time": stamp, "process": process, "name": query.group(2), "answers": []})
            continue
        reply = re.search(r"^(\d+)\S* \S+/\S+/\S+ (.*)", rest)
        if not outbound and reply and reply.group(1) in queries:
            answers = re.findall(r"\bA{1,4} ([0-9a-fA-F:.]*[0-9a-fA-F])", reply.group(2))
            dns.append({"time": stamp, "process": process, "name": queries[reply.group(1)],
                        "answers": [remote_address(item) or item for item in answers]})
    (d / "parser-samples.txt").write_text("\n".join(samples))
    return flows, dns, local


def windows_events(began):
    since = datetime.fromtimestamp(began - 5, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    images, flows, dns, local = {}, [], [], Counter()
    query = f"*[System[(EventID=5156 or EventID=5157 or EventID=4688) and TimeCreated[@SystemTime>='{since}']]]"
    for event in wevtutil("Security", query):
        data, stamp = event_data(event), event_time(event)
        if event_id(event) == 4688:
            images[int(data.get("NewProcessId", "0"), 16)] = Path(data.get("NewProcessName", "?").replace("\\", "/")).name
            continue
        app = Path(data.get("Application", "?").replace("\\", "/")).name
        address = remote_address(data.get("DestAddress", ""))
        if address is None:
            if APP.search(app):
                local[app] += 1
            continue
        proto = {"6": "tcp", "17": "udp"}.get(data.get("Protocol"), data.get("Protocol", "?"))
        flows.append((stamp, app, proto, address, int(data.get("DestPort", "0") or 0)))
    query = f"*[System[(EventID=3008) and TimeCreated[@SystemTime>='{since}']]]"
    for event in wevtutil("Microsoft-Windows-DNS-Client/Operational", query):
        data = event_data(event)
        execution = event.find("{*}System/{*}Execution")
        pid = int(execution.get("ProcessID", "0")) if execution is not None else 0
        answers = [remote_address(item.strip()) or item.strip()
                   for item in data.get("QueryResults", "").split(";") if re.match(r"^[0-9a-fA-F:.]+$", item.strip())]
        dns.append({"time": event_time(event), "process": images.get(pid, f"pid {pid}"),
                    "name": data.get("QueryName", "?"), "answers": answers})
    return flows, dns, local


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
