"""Exercise only a fixed two-page document in the installed private PDF renderer."""
import base64
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def fixture(url):
    def page(contents, link):
        return f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 540 720] /Contents {contents} 0 R /Annots [{link} 0 R] >>"

    def draw(color):
        data = f"{color} rg 160 490 220 95 re f\n"
        return f"<< /Length {len(data)} >>\nstream\n{data}endstream"

    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        page(5, 7), page(6, 8), draw("1 0 0"), draw("0 1 0"),
        "<< /Type /Annot /Subtype /Link /Rect [160 490 380 585] /Border [0 0 0] /Dest [4 0 R /Fit] >>",
        f"<< /Type /Annot /Subtype /Link /Rect [160 490 380 585] /Border [0 0 0] /A << /S /URI /URI ({url}) >> >>",
    ]
    pdf = "%PDF-1.7\n"
    offsets = []
    for n, body in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf += f"{n} 0 obj\n{body}\nendobj\n"
    start = len(pdf)
    pdf += "xref\n0 9\n0000000000 65535 f \n"
    pdf += "".join(f"{offset:010d} 00000 n \n" for offset in offsets)
    return (pdf + f"trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n").encode("ascii")


def check(engine, directory, seconds=45, trace=False):
    # No captures, live deal files, external links or provider calls.
    state = {"ready": False, "pdf": False, "first": False, "internal": False, "link": False}
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path == "/link":
                state["link"] = True
                self.send_response(204)
                self.end_headers()
                return
            if self.path != "/fixture.pdf":
                self.send_error(404)
                return
            state["pdf"] = True
            self.send_response(200)
            self.send_header("Content-Type", "application/pdf")
            self.send_header("Content-Length", str(len(pdf)))
            self.end_headers()
            self.wfile.write(pdf)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, tempfile.TemporaryDirectory(dir="/tmp") as tmp:
        root = f"http://127.0.0.1:{server.server_port}"
        pdf = fixture(root + "/link")
        threading.Thread(target=server.serve_forever, daemon=True).start()
        sock = tmp + "/probe.sock"
        env = dict(os.environ, OPENCODE_BROWSER_PROFILE=str(directory), TMPDIR=tmp, TMP=tmp, TEMP=tmp,
                   OPENCODE_BROWSER_ENGINE_TRACE="1")
        deadline = time.monotonic() + seconds
        cmd = ["xcrun", "lldb", "--batch", "-o", "run", "-k", "bt 32", "--"] if trace else []
        child = subprocess.Popen(cmd + [engine, "--socket", sock, "--lang", "en-US", "--cpu-frames"],
                                 start_new_session=True, env=env, stdin=subprocess.DEVNULL,
                                 stdout=None, stderr=None)
        try:
            while not Path(sock).exists() and time.monotonic() < deadline and child.poll() is None:
                time.sleep(0.1)
            if child.poll() is not None:
                state["exit"] = child.returncode
                return state
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(45)
                client.connect(sock)
                def send(kind, **fields):
                    client.sendall((json.dumps(dict(type=kind, **fields))+"\n").encode())

                send("hello", mach_service=None, pid=os.getpid(), software_frames=True, tab_lifecycle=True)
                stage = 0
                with client.makefile("rb") as stream:
                    while time.monotonic() < deadline and not state["link"]:
                        raw = stream.readline(16_000_000)
                        if not raw:
                            time.sleep(.3)
                            state["eof"] = child.poll()
                            break
                        event = json.loads(raw)
                        kind = event["type"]
                        if kind not in ("cpu_frame", "tab_update"):
                            print("Renderer message", kind)
                        if kind == "ready" and not state["ready"]:
                            state["ready"] = True
                            send("open_tab", tab_id=1, url=root + "/fixture.pdf", width_pt=880, height_pt=740,
                                 scale=1.0, focused=True, context={"kind": "private"})
                            send("set_visible_tabs", tab_ids=[1])
                        elif kind == "cpu_frame" and stage < 2:
                            data = base64.b64decode(event["bgra_b64"])
                            width = event["width"]
                            send("frame_read", tab_id=1, pool=0, frame_id=event["frame_id"], accepted=True)
                            color = b"\x00\x00\xff\xff" if stage == 0 else b"\x00\xff\x00\xff"
                            if data.count(color) < 5000:
                                continue
                            state["first" if stage == 0 else "internal"] = True
                            # Ignore the small page thumbnails in the left gutter.
                            pixels = [i for i in range(0, len(data)//4, 13)
                                      if i % width > width // 3 and data[i*4:i*4+4] == color]
                            if len(pixels) < 250:
                                continue
                            x = sum(i % width for i in pixels)/len(pixels)
                            y = sum(i // width for i in pixels)/len(pixels)
                            time.sleep(.4)
                            send("mouse_move", tab_id=1, x=x, y=y, mods=0, leave=False)
                            for up in (False,True):
                                send("mouse_button", tab_id=1, x=x, y=y, button="primary", up=up, clicks=1, mods=0)
                            stage += 1
                        elif stage == 2 and root + "/link" in raw.decode() and kind in ("popup_open", "tab_state", "tab_update", "open_url"):
                            state["link"] = True
        except (OSError, ValueError, KeyError) as error:
            state["diagnostic"] = type(error).__name__
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
            server.shutdown()
            state["exit_status"] = child.returncode
    return state


# Compare the staged bundle signing sequence from PR 24 on this disposable installation.
MACHO = {b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe", b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"}


def adhoc_sign(bundle):
    # Without a bundle signature, a downloaded app reads as "damaged" to Gatekeeper. An ad-hoc one
    # lets users choose Open Anyway. Sign inside-out: Mach-O files, then nested bundles, then the bundle.
    walk = [(Path(top), dirs, files) for top, dirs, files in os.walk(bundle)]
    files = [top / name for top, _, names in walk for name in names if not (top / name).is_symlink()]
    nested = [top / name for top, dirs, _ in walk for name in dirs
              if name.endswith((".app", ".framework")) and not (top / name).is_symlink()]
    for path in [*filter(is_macho, files), *sorted(nested, key=lambda path: len(path.parts), reverse=True), bundle]:
        subprocess.check_call(["codesign", "--force", "--sign", "-", path])
    subprocess.check_call(["codesign", "--verify", "--deep", "--strict", bundle])


def is_macho(path):
    with path.open("rb") as stream:
        return stream.read(4) in MACHO


def installed(resources, work):
    folder = resources / "engines" / "browser"
    contents = folder / "OpenCode Browser Engine.app" / "Contents"
    binary = contents / "MacOS" / "opencode-browser-engine"
    framework = contents / "Frameworks" / "Chromium Embedded Framework.framework"
    paths = [
        folder / "version", binary, framework / "Chromium Embedded Framework",
        framework / "Libraries" / "libcef_sandbox.dylib", framework / "Resources" / "resources.pak",
        framework / "Resources" / "v8_context_snapshot.arm64.bin",
    ]
    types = {p.name: "link" if p.is_symlink() else "file" if p.is_file() else "missing" for p in paths}
    result = {"files": types, "version": (folder / "version").read_text().strip()}
    print("Codesign results")
    for file in (binary, framework / "Chromium Embedded Framework", contents.parent):
        print(file.name, subprocess.run(["/usr/bin/codesign", "--verify", file]).returncode)
    result.update(check(binary, work / "pdf-profile"))
    return result


if __name__ == "__main__":
    import verify

    package, data = verify.artifact(Path(os.environ["OD_OUTPUT"]), "darwin")
    print(json.dumps(data))
    with tempfile.TemporaryDirectory(prefix="od-pdf-") as name:
        work = Path(name).resolve()
        desktop, resources, method = verify.install(package, "darwin", work, data)
        verify.check_arch(desktop, "darwin")
        result = installed(resources, work)
        print(json.dumps(result))
        if not result["first"]:
            with tempfile.TemporaryDirectory(dir="/tmp") as scratch:
                short = Path(scratch).resolve()
                app = resources / "engines" / "browser" / "OpenCode Browser Engine.app"
                print("Identical original engine with short profile")
                result = check(app / "Contents/MacOS/opencode-browser-engine", short / "profile")
                print(json.dumps(result))
                print("Same engine outside container app")
                independent = short / app.name
                subprocess.check_call(["ditto",app,independent])
                print(json.dumps(check(independent / "Contents/MacOS/opencode-browser-engine", short/"another")))
                print("Collecting crash trace")
                print(json.dumps(check(app / "Contents/MacOS/opencode-browser-engine", work / "trace", trace=True)))
                for folder in (work, short):
                    for log in folder.rglob("debug.log"):
                        print("Debug log", log.read_text(errors="ignore")[-1500:])
        if not all(result[key] for key in ["first", "internal", "link"]):
            raise SystemExit("Preview or link handling unavailable on the installed Mac")
