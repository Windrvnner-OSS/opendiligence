#!/usr/bin/env python3
"""Check the installed service's manual North connection in a disposable OS session.

Requires Bun, OpenSSL, a fresh native credential store, and an isolated
runner where runtime network traffic is confined to loopback.
"""
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
from pathlib import Path
import secrets
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from uuid import UUID

from verify import ANSWER, create_workbook
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


MODEL = "fixture-manual"
PREFIX = "/synthetic/api"
INSTALLATION_SERVICE = "app.opendiligence.desktop"
WORKBOOK = "synthetic-qa.xlsx"
NOTES = "synthetic-notes.txt"
WORKBOOK_PROMPT = "Read the approved workbook and cite the answer cell."
NOTES_PROMPT = "Read the newly approved notes and cite the first line."
REVOKED_PROMPT = "Continue after the source was revoked."


def conversation_reply(body, notes):
    messages = body.get("messages", [])
    user = next((item for item in reversed(messages) if item["role"] == "user"), None)
    if user is None:
        return None
    prompt = json.dumps(user["content"])
    if WORKBOOK_PROMPT in prompt:
        source, call, marker = WORKBOOK, "fixture-workbook", f"Q&A!C2: {ANSWER}"
        pattern = r"Q&A!C2: ([^\r\n<]+)"
        citation = f"{WORKBOOK} Q&A!C2"
    elif NOTES_PROMPT in prompt:
        source, call, marker = NOTES, "fixture-notes", notes
        pattern = re.escape(notes)
        citation = f"{NOTES} line 1"
    else:
        return None
    index = messages.index(user)
    tool = next((item for item in messages[index + 1:]
                 if item["role"] == "tool" and item.get("tool_call_id") == call), None)
    if tool is None:
        if not any(item.get("function", {}).get("name") == "read" for item in body.get("tools", [])):
            return None
        return {
            "conversation_id": call, "finish_reason": "TOOL_CALL",
            "messages": [{"role": "assistant", "tool_calls": [{
                "type": "function", "tool_call_id": call,
                "function": {"name": "read", "arguments": json.dumps({"path": source})},
            }]}],
        }
    content = tool["content"]
    if isinstance(content, list):
        content = "\n".join(part["text"] for part in content if part["type"] == "text")
    match = re.search(pattern, content)
    if not match or marker not in content:
        return None
    answer = match[1].strip() if match.lastindex else match[0]
    return {
        "conversation_id": call, "finish_reason": "COMPLETE",
        "messages": [{"role": "assistant", "content": f"{answer} [{citation}]"}],
    }


def require(condition, message):
    if not condition:
        raise ValueError(message)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, url):
        return None


def provider(token, requests, notes):
    class North(BaseHTTPRequestHandler):
        def respond(self, status, data):
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def authorized(self):
            if self.headers.get("Authorization") == "Bearer " + token:
                return True
            self.respond(401, {})
            return False

        def do_GET(self):
            if not self.authorized():
                return
            if self.path == PREFIX + "/v1/users/me":
                requests.append("identity")
                self.respond(200, {"id": "fixture-user"})
            elif self.path == PREFIX + "/v2/models":
                requests.append("empty inventory")
                self.respond(200, {"data": []})
            else:
                self.respond(404, {})

        def do_POST(self):
            if not self.authorized():
                return
            size = int(self.headers.get("Content-Length", "0"))
            if self.path != PREFIX + "/v1/chat" or not 0 < size <= 1_000_000:
                self.respond(404, {})
                return
            body = json.loads(self.rfile.read(size))
            if body == {
                "model": MODEL, "messages": [{"role": "user", "content": "Reply OK"}],
                "tools": [], "stream": False, "visibility": "hidden", "max_tokens": 1024,
            }:
                requests.append("manual probe")
                self.respond(200, {
                    "conversation_id": "fixture-probe",
                    "finish_reason": "COMPLETE",
                    "messages": [{"role": "assistant", "content": "OK"}],
                })
                return
            requests.append("chat")
            reply = conversation_reply(body, notes) if body.get("model") == MODEL else None
            self.respond(200 if reply else 422, reply or {})

        def log_message(self, *args):
            pass

    return North


def certificate(root):
    config = root / "openssl.cnf"
    config.write_text("""[req]
distinguished_name=subject
x509_extensions=extensions
prompt=no
[subject]
CN=synthetic loopback
[extensions]
subjectAltName=IP:127.0.0.1
basicConstraints=critical,CA:true
""", encoding="ascii")
    cert, key = root / "loopback.pem", root / "loopback.key"
    result = subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
         "-config", config, "-out", cert, "-keyout", key],
        capture_output=True, timeout=15,
    )
    require(result.returncode == 0, "Could not create the disposable loopback certificate")
    return cert, key


def request(opener, base, authorization, path, payload=None, method=None):
    headers = {"Authorization": authorization}
    data = None
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    try:
        with opener.open(Request(base + path, data=data, headers=headers, method=method), timeout=25) as response:
            return response.status, json.loads(response.read() or b"null")
    except HTTPError as error:
        return error.code, json.loads(error.read() or b"null")


def check_chat(api, project, requests, notes):
    def expected(path, code, payload=None, method=None):
        actual, body = api(path, payload, method)
        operation = method or ("POST" if payload is not None else "GET")
        require(actual == code, f"{operation} {path.split('?')[0]} returned HTTP {actual}, expected {code}")
        return body

    location_path = "/api/location?" + urlencode({"location[directory]": str(project)})
    location = expected(location_path, 200)
    require(Path(location["directory"]).resolve() == project, "Service resolved a different project directory")
    project_path = "/api/project/" + location["project"]["id"]

    def selection(*files):
        result = expected(project_path, 200, {"selection": {"folders": [], "files": list(files)}}, "PATCH")
        require(set(result["selection"]["files"]) == set(files), "Project API did not save the expected grants")
        return result["selection"]["revision"]

    initial = selection(WORKBOOK)
    created = expected("/api/session", 200, {
        "title": "Synthetic review",
        "location": {"directory": str(project)},
        "model": {"providerID": "cohere-north", "id": MODEL},
    })
    chat = created["data"]["id"]
    path = "/api/session/" + chat

    def ask(prompt):
        expected(path + "/prompt", 200, {"text": prompt})
        expected(f"/api/experimental/session/{chat}/wait", 204, method="POST")
        return expected(path + "/message", 200)["data"]

    def require_reply(history, text):
        replies = (part["text"] for item in history
                   if item["type"] == "assistant"
                   and item["model"]["providerID"] == "cohere-north" and item["model"]["id"] == MODEL
                   for part in item["content"] if part["type"] == "text")
        require(text in replies, "Expected cited assistant reply was missing from the transcript")

    first = ask(WORKBOOK_PROMPT)
    workbook_reply = f"{ANSWER} [{WORKBOOK} Q&A!C2]"
    require_reply(first, workbook_reply)
    require(selection(WORKBOOK, NOTES) == initial, "Adding a source retired the active chat binding")
    second = ask(NOTES_PROMPT)
    require_reply(second, workbook_reply)
    require_reply(second, f"{notes} [{NOTES} line 1]")
    require(selection(WORKBOOK) != initial, "Revoking the added source did not retire the old chat binding")
    before = requests.count("chat")
    code, refusal = api(path + "/prompt", {"text": REVOKED_PROMPT})
    require(code == 400 and "Project access changed" in json.dumps(refusal),
            "Continuing the chat after revocation was not refused")
    retained = expected(path + "/message", 200)["data"]
    require(retained == second and requests.count("chat") == before,
            "Revocation changed existing history or sent another provider request")

def wait_for(action, message, process):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        require(process.poll() is None, "Installed service exited during the connection check")
        result = action()
        if result:
            return result
        time.sleep(0.2)
    raise ValueError(message)


def mac_install(cli, env, root):
    # Diagnose only this test's blocked child. Neither a process sample nor
    # subprocess output belongs in a published log or artifact.
    child = subprocess.Popen([cli, "--install"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        stdout, _ = child.communicate(timeout=30)
    except subprocess.TimeoutExpired:
        trace = root / "install.sample"
        stage = "unresolved"
        try:
            subprocess.run(["/usr/bin/sample", str(child.pid), "1", "-file", str(trace)],
                           capture_output=True, timeout=10)
            if trace.is_file():
                stack = trace.read_text(errors="replace")
                for symbol in ("SecItemAdd", "SecItemUpdate", "SecItemCopyMatching", "SecKeychainAddGenericPassword",
                               "SecKeychainFindGenericPassword", "SecKeychainItemCopyContent"):
                    if symbol in stack:
                        stage = symbol
                        break
        except (OSError, subprocess.TimeoutExpired):
            pass
        finally:
            child.kill()
            child.wait()
            trace.unlink(missing_ok=True)
        marker = (Path(env["HOME"]) / ".opendiligence" / "installation.json").is_file()
        raise ValueError(f"Mac install timed out, marker={marker}, operation={stage}") from None
    require(child.returncode == 0, "Installed backend --install failed")
    return stdout.decode().strip()


def check_connection(cli, root, server, token, requests, cert, project, notes):
    # Use the fresh hosted Mac user's own home with its selected test Keychain.
    # Project data, TLS material and any diagnostics stay in the scratch directory.
    hosted_mac = sys.platform == "darwin" and os.environ.get("OD_TEST_RUNNER") == "github-hosted"
    home = Path.home().resolve() if hosted_mac else root
    env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
    # Only the installed service child receives the ephemeral CA. The OS,
    # verifier and other commands retain their existing trust stores.
    service_env = {**env, "NODE_EXTRA_CA_CERTS": str(cert)}

    def backend(flag):
        if flag == "--install" and hosted_mac:
            return mac_install(cli, env, root)
        result = subprocess.run([cli, flag], env=env, capture_output=True, timeout=15)
        require(result.returncode == 0, f"Installed backend {flag} failed")
        return result.stdout.decode().strip()

    require(backend("--installation") == "new", "Connection smoke requires a fresh credential store")
    receipt = None
    process = None
    try:
        installation = json.loads(backend("--install"))
        identity = str(UUID(installation["id"]))
        profile = home / ".opendiligence" / identity
        require(profile == Path(installation["profile"]).resolve(), "Installation escaped the isolated home")
        receipt = installation
        process = subprocess.Popen([cli, "serve", "--service"], env=service_env,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        registration = profile / "opencode" / "service.json"
        raw = wait_for(lambda: registration.read_bytes() if registration.is_file() else None,
                       "Installed service did not register", process)
        require(backend("--registration") == hashlib.sha256(raw).hexdigest(), "Registration seal mismatch")
        details = json.loads(raw)
        require(details["pid"] == process.pid, "Registration named an unexpected service process")
        address = urlsplit(details["url"])
        require(address.scheme == "http" and address.hostname == "127.0.0.1" and address.port
                and not (address.username or address.password or address.path or address.query or address.fragment),
                "Installed service did not register a loopback origin")
        origin = f"http://127.0.0.1:{address.port}"
        encoded = base64.b64encode(("opencode:" + details["password"]).encode()).decode()
        authorization = "Basic " + encoded
        opener = build_opener(ProxyHandler({}), NoRedirect())

        def listed(path, predicate):
            code, result = request(opener, origin, authorization, path)
            entries = result.get("data") if isinstance(result, dict) else None
            return code == 200 and isinstance(entries, list) and any(predicate(entry) for entry in entries)

        wait_for(lambda: listed("/api/integration", lambda entry: entry.get("id") == "cohere-north"),
                 "North integration did not become ready", process)
        code, _ = request(opener, origin, authorization, "/api/integration/cohere-north/connect/key", {
            "key": token,
            "answer": {"baseURL": f"https://127.0.0.1:{server.server_port}/synthetic", "authentication": "token"},
            "experimental": {"model": MODEL},
        })
        require(code == 204, f"Installed service did not connect to the synthetic TLS provider (HTTP {code})")
        require(requests[:3] == ["identity", "empty inventory", "manual probe"],
                "TLS provider did not observe authentication, empty discovery and the exact manual probe")
        wait_for(lambda: listed("/api/model", lambda entry: entry.get("id") == MODEL
                               and entry.get("providerID") == "cohere-north"),
                 "Installed service did not list the verified manual model", process)
        def api(path, payload=None, method=None):
            return request(opener, origin, authorization, path, payload, method)

        check_chat(api, project, requests, notes)
    finally:
        if process is not None and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
        if hosted_mac:
            # The verifier destroys this test's entire disposable Keychain.
            # A different executable cannot reliably remove the service's items.
            if receipt:
                profile.parent.rename(root / ".opendiligence")
        else:
            # The preflight proved there was no existing installation.
            names = ["installation"] + ([f"service-{receipt['id']}"] if receipt else [])
            cleanup = subprocess.run(
                ["bun", "-e", f"for (const name of {json.dumps(names)}) "
                 f"await Bun.secrets.delete({{service: {json.dumps(INSTALLATION_SERVICE)}, name}})"],
                env=env, capture_output=True, timeout=15,
            )
            require(cleanup.returncode == 0, "Could not clean disposable installation receipts")


def main():
    require(len(sys.argv) == 2, "Usage: connection.py /absolute/path/to/installed/opencode-cli")
    cli = Path(sys.argv[1])
    require(cli.is_absolute() and cli.is_file(), "Pass the installed backend's absolute path")
    with tempfile.TemporaryDirectory(prefix="od-connect-") as directory:
        root = Path(directory).resolve()
        cert, key = certificate(root)
        token = secrets.token_urlsafe(24)
        requests = []
        project = root / "synthetic-review"
        project.mkdir()
        original = create_workbook(project / WORKBOOK)
        notes = "Synthetic second source " + secrets.token_hex(5)
        (project / NOTES).write_text(notes + "\n", encoding="utf-8")
        with ThreadingHTTPServer(("127.0.0.1", 0), provider(token, requests, notes)) as server:
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            server.socket = tls.wrap_socket(server.socket, server_side=True)
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                check_connection(cli, root, server, token, requests, cert, project, notes)
                require((project / WORKBOOK).read_bytes() == original, "Reading the workbook changed its bytes")
            finally:
                server.shutdown()
                worker.join(timeout=5)
    print("Installed North chat cited both sources and retained history after refusing continuation on revocation")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        sys.exit(str(error))
