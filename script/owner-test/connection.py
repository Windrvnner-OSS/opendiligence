#!/usr/bin/env python3
"""Check installed North chat and Analyze workbook saves in a disposable OS session.

Requires Bun, OpenSSL, a fresh native credential store, and an isolated
runner where runtime network traffic is confined to loopback.
"""
import base64
from email import policy
from email.parser import BytesParser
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

from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

import modeling
from verify import (ANSWER, CALCULATED_NOTE, EXPECTED_CELLS, QUESTION, SHEET, create_workbook, extract_cells,
                    redact)


MODEL = "fixture-manual"
PREFIX = "/synthetic/api"
NORTH_TOOLS = [{"type": "north_tool", "north_tool": {"name": name}}
               for name in ("my_drive", "python_interpreter", "fixture.prices")]
INSTALLATION_SERVICE = "app.opendiligence.desktop"
WORKBOOK = "synthetic-qa.xlsx"
NOTES = "synthetic-notes.txt"
WORKBOOK_PROMPT = "Read the approved workbook and cite the answer cell."
NOTES_PROMPT = "Read the newly approved notes and cite the first line and final reference."
REVOKED_PROMPT = "Read the remaining workbook again and cite its answer."
EDITED_QUESTION = "Is the blue widget included in the base kit?"
EDIT_PROMPT = f'Change {SHEET}!B2 to "{EDITED_QUESTION}" and save the workbook.'
EDIT_RESULT = "The approved question was saved."
# Blanked in any error this prints. Add an API key here before using it.
SECRETS = []


def tool_call(body, name, call, arguments):
    if not any(item.get("function", {}).get("name") == name for item in body.get("tools", [])):
        return None
    return {
        "conversation_id": call, "finish_reason": "TOOL_CALL",
        "messages": [{"role": "assistant", "tool_calls": [{
            "type": "function", "tool_call_id": call,
            "function": {"name": name, "arguments": json.dumps(arguments)},
        }]}],
    }


def message_text(message):
    content = message["content"]
    if isinstance(content, list):
        return "\n".join(part["text"] for part in content if part["type"] == "text")
    return content


def edit_reply(body, last):
    if last["role"] == "user":
        return tool_call(body, "qa_inspect", "fixture-inspect", {})
    if last["role"] != "tool":
        return None
    try:
        result = json.loads(message_text(last))
    except json.JSONDecodeError:
        return None
    call = last.get("tool_call_id")
    if call == "fixture-inspect" and result.get("inspection"):
        working = result["working"]
        expected_row = [2, "1", QUESTION, "", ANSWER]
        if working["file"] == WORKBOOK and working["sheet"] == SHEET and working["rows"][0][:5] == expected_row:
            return tool_call(body, "qa_propose", "fixture-propose", {
                "inspection": result["inspection"], "edits": [{"cell": "B2", "value": EDITED_QUESTION}],
            })
    if call == "fixture-propose" and result.get("proposal") and result.get("changes") == [
        {"cell": "B2", "before": QUESTION, "value": EDITED_QUESTION},
    ]:
        return tool_call(body, "qa_write", "fixture-write", {"proposal": result["proposal"]})
    if call == "fixture-write" and result.get("file") == WORKBOOK and result.get("recovery"):
        return {
            "conversation_id": call, "finish_reason": "COMPLETE",
            "messages": [{"role": "assistant", "content": EDIT_RESULT}],
        }
    return None


class Files:
    """Observe one selected read at a time on the loopback server."""

    def __init__(self, notes):
        self.notes = notes
        self.events = []
        self.uploads = {}
        self.expected = None

    def expect(self, data, reuse=None, status="processed"):
        require(not self.events, f"Unexpected file requests between reads: {self.events}")
        self.expected = data
        self.key = reuse or secrets.token_hex(12)
        self.status = status
        self.sequence = ["read"] + ([] if reuse else ["POST"]) + [("GET", self.key)]
        return self.key

    def upload(self, content_type, data):
        self.events.append("POST")
        message = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: " + content_type.encode() + b"\r\n\r\n" + data)
        parts = list(message.iter_parts())
        if message.get_content_type() != "multipart/form-data" or message.defects or len(parts) != 1:
            return 400, {}
        part = parts[0]
        if (part.get_content_disposition() != "form-data" or not part.get_filename()
                or part.get_param("name", header="content-disposition") != "file"):
            return 400, {}
        raw = part.get_payload(decode=True)
        if raw is None or raw != self.expected or self.key in self.uploads:
            return 400, {}
        file = {"id": self.key, "filename": part.get_filename(), "bytes": len(raw),
                "created_at": int(time.time()), "status": "uploaded"}
        self.uploads[file["id"]] = (file, raw)
        return 200, file

    def get(self, key):
        self.events.append(("GET", key))
        if key not in self.uploads or key != self.key:
            return 404, {}
        file, _ = self.uploads[key]
        file["status"] = self.status
        return 200, file

    def check(self, body, content):
        if self.events != self.sequence or self.key not in self.uploads:
            return None
        file, raw = self.uploads[self.key]
        if raw != self.expected or file["status"] != self.status:
            return None
        if self.status == "processed":
            if (body.get("file_ids") != [self.key] or not content.startswith(f"[My Files ID {self.key}.")
                    or "[Original unavailable:" in content):
                return None
        else:
            reason = "is still processing" if self.status == "uploaded" else "could not"
            if body.get("file_ids") or not content.startswith(f"[Original unavailable: North {reason}"):
                return None
        self.events.clear()
        return raw


def conversation_reply(body, files):
    messages = body.get("messages", [])
    user = next((item for item in reversed(messages) if item["role"] == "user"), None)
    if user is None:
        return None
    if modeling.PROMPT in message_text(user):
        return modeling.reply(body, messages[-1], tool_call, message_text)
    if EDIT_PROMPT in message_text(user):
        return edit_reply(body, messages[-1])
    prompt = json.dumps(user["content"])
    if REVOKED_PROMPT in prompt:
        source, call, marker = WORKBOOK, "fixture-remaining", f"Q&A!C2: {ANSWER}"
        pattern = r"Q&A!C2: ([^\r\n<]+)"
        citation = f"{WORKBOOK} Q&A!C2 after narrowing"
    elif WORKBOOK_PROMPT in prompt:
        source, call, marker = WORKBOOK, "fixture-workbook", f"Q&A!C2: {ANSWER}"
        pattern = r"Q&A!C2: ([^\r\n<]+)"
        citation = f"{WORKBOOK} Q&A!C2"
    elif NOTES_PROMPT in prompt:
        source, call, marker = NOTES, "fixture-notes", files.notes
        pattern = re.escape(marker)
        citation = f"{NOTES} line 1"
    else:
        return None
    tool = messages[-1]
    if tool["role"] == "user":
        if body.get("file_ids"):
            return None
        reply = tool_call(body, "read", call, {"path": source})
        if reply:
            files.events.append("read")
        return reply
    if tool["role"] != "tool" or tool.get("tool_call_id") != call:
        return None
    content = message_text(tool)
    match = re.search(pattern, content)
    if not match or marker not in content:
        return None
    answer = match[1].strip() if match.lastindex else match[0]
    raw = files.check(body, content)
    if raw is None:
        return None
    if files.status != "processed":
        answer += " (local evidence only)"
    elif source == NOTES:
        # The last line is beyond the sample in the local read result.
        reference = raw.decode().splitlines()[-1]
        if reference in json.dumps(messages):
            return None
        answer += " " + reference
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


def provider(token, requests, files):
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
            if self.path.startswith(PREFIX + "/v1/files/"):
                self.respond(*files.get(self.path.removeprefix(PREFIX + "/v1/files/")))
            elif self.path == PREFIX + "/v1/users/me":
                requests.append("identity")
                self.respond(200, {"id": "fixture-user"})
            elif self.path == PREFIX + "/v2/models":
                requests.append("empty inventory")
                self.respond(200, {"data": []})
            elif self.path == PREFIX + "/v1/conversations/fixture-default":
                self.respond(200, {"id": "fixture-default", "agent_id": "fixture-agent", "messages": []})
            elif self.path == PREFIX + "/v1/agents/fixture-agent":
                self.respond(200, {"id": "fixture-agent", "tools": NORTH_TOOLS})
            else:
                self.respond(404, {})

        def do_POST(self):
            if not self.authorized():
                return
            size = int(self.headers.get("Content-Length", "0"))
            if self.path == PREFIX + "/v1/files" and 0 < size <= 1_000_000:
                self.respond(*files.upload(self.headers.get("Content-Type", ""), self.rfile.read(size)))
                return
            if self.path != PREFIX + "/v1/chat" or not 0 < size <= 1_000_000:
                self.respond(404, {})
                return
            body = json.loads(self.rfile.read(size))
            if body == {
                "model": MODEL, "messages": [{"role": "user", "content": "Reply OK"}],
                "tools": [], "stream": False, "visibility": "hidden",
            }:
                requests.append("manual probe")
                self.respond(200, {
                    "conversation_id": "fixture-probe",
                    "finish_reason": "COMPLETE",
                    "messages": [{"role": "assistant", "content": "OK"}],
                })
                return
            if body == {
                "messages": [{"role": "user", "content": "Reply OK"}],
                "tools": [], "stream": False, "visibility": "hidden",
            }:
                requests.append("agent lookup")
                self.respond(200, {
                    "conversation_id": "fixture-default",
                    "finish_reason": "COMPLETE",
                    "messages": [{"role": "assistant", "content": "OK"}],
                })
                return
            requests.append("chat")
            reply = conversation_reply(body, files) if body.get("model") == MODEL else None
            hosted = {tool["north_tool"]["name"] for tool in body.get("tools", []) if tool.get("type") == "north_tool"}
            if reply and {"my_drive", "python_interpreter"} <= hosted:
                requests.append("North defaults")
            if "fixture.prices" in hosted:
                requests.append("fixture.prices")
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


def check_chat(api, project, requests, files, original, office, process):
    def expected(path, code, payload=None, method=None):
        actual, body = api(path, payload, method)
        operation = method or ("POST" if payload is not None else "GET")
        require(actual == code, f"{operation} {path.split('?')[0]} returned HTTP {actual}, expected {code}: "
                                f"{json.dumps(body)[:1000]}")
        return body

    # The desktop adds a deal folder with this request first.
    opened = expected("/api/experimental/project/open", 200, {"directory": str(project)})
    require(Path(opened["directory"]).resolve() == project, "Service opened a different project directory")
    query = "?" + urlencode({"location[directory]": str(project)})
    location = expected("/api/location" + query, 200)
    require(Path(location["directory"]).resolve() == project, "Service resolved a different project directory")
    project_id = location["project"]["id"]
    project_path = "/api/project/" + project_id

    def selection(*files):
        result = expected(project_path, 200, {"selection": {"folders": [], "files": list(files)}}, "PATCH")
        require(set(result["selection"]["files"]) == set(files), "Project API did not save the expected grants")
        return result["selection"]["revision"]

    def create_chat(title, **fields):
        return expected("/api/session", 200, {
            "title": title,
            "location": {"directory": str(project)},
            "model": {"providerID": "cohere-north", "id": MODEL},
            **fields,
        })["data"]["id"]

    initial = selection(WORKBOOK)
    chat = create_chat("Synthetic review")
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
        # Newest first.
        require(text in replies, "Expected cited assistant reply was missing from the transcript: "
                                 f"{json.dumps(history[:3])[:3000]}")

    workbook_id = files.expect(original)
    first = ask(WORKBOOK_PROMPT)
    workbook_reply = f"{ANSWER} [{WORKBOOK} Q&A!C2]"
    require_reply(first, workbook_reply)
    require(selection(WORKBOOK, NOTES) == initial, "Adding a source retired the active chat binding")
    notes = project / NOTES
    data = notes.read_bytes()
    notes_id = files.expect(data)
    second = ask(NOTES_PROMPT)
    notes_reply = f"{files.notes} {data.decode().splitlines()[-1]} [{NOTES} line 1]"
    require_reply(second, workbook_reply)
    require_reply(second, notes_reply)
    require(selection(WORKBOOK) != initial, "Revoking the added source did not retire the old chat binding")
    require(expected(path + "/message", 200)["data"] == second, "Revoking a source changed existing history")
    files.expect(original, reuse=workbook_id)
    continued = ask(REVOKED_PROMPT)
    require_reply(continued, workbook_reply)
    require_reply(continued, notes_reply)
    require_reply(continued, f"{ANSWER} [{WORKBOOK} Q&A!C2 after narrowing]")
    workbook = project / WORKBOOK
    require(workbook.read_bytes() == original, "Reading the workbook changed its bytes")

    sheets = expected(f"/api/experimental/project/{project_id}/workbook/sheets?" + urlencode({"file": WORKBOOK}), 200)
    require([(s["name"], s["usable"], s.get("reason")) for s in sheets["sheets"]] == [(SHEET, True, None)],
            "The fixture was not offered as a Q&A log")
    binding = {"file": WORKBOOK, "sheet": SHEET, "create": False}
    bound = expected(project_path, 200, {
        "selection": {"files": [WORKBOOK], "folders": [], "experimental": {"qa": [binding]}},
    }, "PATCH")["selection"]["experimental"]["qa"][0]
    require(all(bound[key] == value for key, value in binding.items()), "Project did not bind the expected Q&A log")
    agent = expected("/api/agent/build" + query, 200)["data"]
    require(agent["name"] == "Analyze", "The installed lead agent is not Analyze")

    chat = create_chat("Synthetic Q&A edit", agent=agent["id"])
    path = "/api/session/" + chat
    permission_path = path + "/permission"
    expected(path + "/prompt", 200, {"text": EDIT_PROMPT})
    pending = wait_for(lambda: expected(permission_path, 200)["data"],
                       "Analyze did not request permission to save the Q&A edit", process, timeout=45)
    require(len(pending) == 1 and pending[0]["action"] == "qa_write"
            and pending[0]["resources"][0] == WORKBOOK
            and f'{SHEET}!B2  "{QUESTION}" → "{EDITED_QUESTION}"' in pending[0]["resources"],
            "Analyze did not request one permission for the expected workbook edit")
    archive = project / "Archive"
    require(workbook.read_bytes() == original and not archive.exists(),
            "Analyze changed the log or created an archive before approval")
    expected(permission_path + "/" + pending[0]["id"] + "/reply", 204, {"decision": "once"})

    expected(f"/api/experimental/session/{chat}/wait", 204, method="POST")
    history = expected(path + "/message?order=asc", 200)["data"]
    require_reply(history, EDIT_RESULT)
    tools = [part for item in history if item["type"] == "assistant" and item["agent"] == agent["id"]
             for part in item["content"] if part["type"] == "tool"]
    require([(part["name"], part["state"]["status"]) for part in tools] == [
        ("qa_inspect", "completed"), ("qa_propose", "completed"), ("qa_write", "completed"),
    ], "Analyze did not complete one inspect, proposal and approved save")
    saved = tools[-1]["state"]["metadata"]["restore"]
    require(saved["file"] == WORKBOOK, "Saved workbook did not expose the expected Restore action")
    copies = list(archive.iterdir()) if archive.is_dir() else []
    require(len(copies) == 1 and copies[0].suffix == ".xlsx" and copies[0].read_bytes() == original,
            "The approved save did not archive the exact original workbook")
    changed = workbook.read_bytes()
    cells = extract_cells(office, changed, (CALCULATED_NOTE,))
    require(changed != original and cells == {**EXPECTED_CELLS, f"{SHEET}!B2": EDITED_QUESTION},
            "Installed Office did not reopen the saved edit with the other cells intact")

    before = requests.count("chat")
    selection(WORKBOOK, NOTES)
    selection(WORKBOOK)
    restore = f"/api/experimental/session/{chat}/workbook/restore"
    payload = {"saveID": saved["id"]}
    require(expected(restore, 200, payload) == {"status": "restored"} and workbook.read_bytes() == original,
            "Restore did not recover the original workbook bytes")
    require(expected(restore, 200, payload) == {"status": "stale"} and workbook.read_bytes() == original,
            "Repeated Restore did not leave the recovered workbook intact")
    require(copies[0].read_bytes() == original, "Restore changed the archive")
    require(expected(permission_path, 200)["data"] == [] and requests.count("chat") == before,
            "Restore left a permission request or contacted the provider")

    selection(NOTES)
    files.expect(data, reuse=notes_id)
    chat = create_chat("Synthetic repeat read")
    path = "/api/session/" + chat
    require_reply(ask(NOTES_PROMPT), notes_reply)

    reference = secrets.token_hex(12)
    changed = data.replace(data.splitlines()[-1], reference.encode())
    notes.write_bytes(changed)
    files.expect(changed)
    chat = create_chat("Synthetic changed file")
    path = "/api/session/" + chat
    require_reply(ask(NOTES_PROMPT), f"{files.notes} {reference} [{NOTES} line 1]")

    failed = changed + b"indexing failure\n"
    notes.write_bytes(failed)
    files.expect(failed, status="error")
    chat = create_chat("Synthetic processing failure")
    path = "/api/session/" + chat
    require_reply(ask(NOTES_PROMPT), f"{files.notes} (local evidence only) [{NOTES} line 1]")

    modeling.check(project, selection, create_chat, expected, require_reply)


def wait_for(action, message, process, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        require(process.poll() is None, "Installed service exited during the connection check")
        result = action()
        if result:
            return result
        time.sleep(0.2)
    raise ValueError(message)


def check_connection(cli, office, root, server, token, requests, cert, project, files, original):
    # Use the fresh hosted Mac user's own home with its selected test Keychain.
    # Project data, TLS material and any diagnostics stay in the scratch directory.
    hosted_mac = sys.platform == "darwin" and os.environ.get("OD_TEST_RUNNER") == "github-hosted"
    home = Path.home().resolve() if hosted_mac else root
    env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
    # Only the installed service child receives the ephemeral CA. The OS,
    # verifier and other commands retain their existing trust stores.
    service_env = {**env, "NODE_EXTRA_CA_CERTS": str(cert)}
    service_env.pop("OPENCODE_FLAGS", None)

    def backend(flag):
        # The first write to a Mac's Keychain is slow.
        result = subprocess.run([cli, flag], env=env, capture_output=True, timeout=30)
        require(result.returncode == 0, f"Installed backend {flag} failed: {result.stderr.decode(errors='replace')}")
        return result.stdout.decode().strip()

    require(backend("--installation") == "new", "Connection smoke requires a fresh credential store")
    receipt = None
    process = None
    output = root / "service.txt"
    try:
        installation = json.loads(backend("--install"))
        identity = str(UUID(installation["id"]))
        profile = home / ".opendiligence" / identity
        require(profile == Path(installation["profile"]).resolve(), "Installation escaped the isolated home")
        receipt = installation
        with output.open("wb") as stream:
            process = subprocess.Popen([cli, "serve", "--service"], env=service_env,
                                       stdout=stream, stderr=subprocess.STDOUT)
        registration = profile / "opencode" / "service.json"
        raw = wait_for(lambda: registration.read_bytes() if registration.is_file() else None,
                       "Installed service did not register", process)
        details = json.loads(raw)
        SECRETS.append(details["password"])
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
        code, catalog = request(opener, origin, authorization, "/api/integration")
        require(code == 200 and {"deepseek", "custom"} <= {item["id"] for item in catalog["data"]},
                "Expected the installed provider catalog and a custom provider")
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
        code, catalog = request(opener, origin, authorization, "/api/integration")
        require(code == 200 and {item["id"] for item in catalog["data"]} == {"cohere-north"},
                "Installed setup still listed providers outside the installation")
        def api(path, payload=None, method=None):
            return request(opener, origin, authorization, path, payload, method)

        check_chat(api, project, requests, files, original, office, process)
        require(not files.events, f"Unexpected file requests after the last read: {files.events}")
        require(requests.count("agent lookup") == 1, "Expected one lookup of the North agent")
        require("North defaults" in requests, "Expected My Files and Python together in a North chat")
        require("fixture.prices" not in requests, "The installed chat offered an extra North connector without opt-in")
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        logs = [output, *([profile / "data" / "opencode" / "log" / "opencode.log"] if receipt else [])]
        text = "".join(log.read_text(encoding="utf-8", errors="replace")[-2000:] for log in logs if log.is_file())
        raise ValueError(f"{error}\nService log:\n{text}") from None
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
            cleanup = subprocess.run(
                ["bun", "-e", f"await Bun.secrets.delete({{service: {json.dumps(INSTALLATION_SERVICE)}, "
                 "name: 'installation'})"],
                env=env, capture_output=True, timeout=15,
            )
            require(cleanup.returncode == 0, "Could not clean disposable installation receipts: "
                                             f"{cleanup.stderr.decode(errors='replace')}")


def main():
    # The installed backend writes app.opendiligence.desktop receipts to the OS credential store. On a personal
    # computer an interrupted run can leave one behind and block the real installation.
    require(os.environ.get("CI") in ("true", "1") or os.environ.get("OD_DISPOSABLE_CREDENTIAL_STORE") == "1",
            "Run the connection smoke in CI, or set OD_DISPOSABLE_CREDENTIAL_STORE=1 in a disposable credential store")
    require(len(sys.argv) == 3, "Usage: connection.py /absolute/path/to/installed/opencode-cli /absolute/path/to/office-engine")
    cli, office = map(Path, sys.argv[1:])
    require(all(executable.is_absolute() and executable.is_file() for executable in (cli, office)),
            "Pass the absolute paths to the installed backend and Office engine")
    with tempfile.TemporaryDirectory(prefix="od-connect-") as directory:
        root = Path(directory).resolve()
        cert, key = certificate(root)
        token = secrets.token_urlsafe(24)
        SECRETS.append(token)
        requests = []
        project = root / "synthetic-review"
        project.mkdir()
        original = create_workbook(project / WORKBOOK)
        files = Files("Synthetic second source " + secrets.token_hex(5))
        data = files.notes + "\n" + "Synthetic detail.\n" * 300 + secrets.token_hex(12) + "\n"
        (project / NOTES).write_bytes(data.encode())
        with ThreadingHTTPServer(("127.0.0.1", 0), provider(token, requests, files)) as server:
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            tls.load_cert_chain(cert, key)
            server.socket = tls.wrap_socket(server.socket, server_side=True)
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                check_connection(cli, office, root, server, token, requests, cert, project, files, original)
            finally:
                server.shutdown()
                worker.join(timeout=5)
    print("Installed North chat attached exact originals, reused IDs, refreshed changed bytes and handled indexing failure")
    print("Installed North chat cited both sources and continued in the same chat after narrowing access")
    print("Installed Analyze archived and saved an approved Q&A edit and Restore recovered the original bytes")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        sys.exit(redact(str(error), *SECRETS))
