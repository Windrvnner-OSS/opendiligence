#!/usr/bin/env python3
"""Checks for keeping a deal's files in Cohere North, and for its truncation setting. Needs only Python 3.8+.

Run:  python3 north_file_check.py

It asks for the North address and an API token. The token isn't shown, printed or saved.
It uploads one made-up PDF to your My Files, asks five short questions (four about it), then
deletes the PDF and the hidden conversations the questions created. The questions count
towards your North usage. If this is your first upload to My Files, North may add
My Files to your default agent (an administrator setting).
"""
import getpass
import json
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

CODE, PAGE, PAGES = "KESTREL-4417", 27, 40
FILLER = "This made-up page describes the storage of blue paper lanterns in an imaginary warehouse. "
QUESTION = "What is the approval code of the Larkfield contract, and on which page is it? Use only the document."
TOOL = {"type": "function", "function": {
    "name": "record_code", "description": "Records an approval code found in a document.",
    "parameters": {"type": "object", "required": ["code"], "properties": {"code": {"type": "string"}}}}}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None  # the token must not follow a redirect to another address


OPENER = urllib.request.build_opener(NoRedirect)


def page_lines(number):
    lines = [f"Page {number} of a made-up test document."] + [FILLER] * 25
    if number == PAGE:
        lines.insert(12, f"The approval code of the Larkfield contract is {CODE}.")
    return lines


def make_pdf():
    objects = ["<< /Type /Catalog /Pages 2 0 R >>",
               f"<< /Type /Pages /Count {PAGES} /Kids [{' '.join(f'{4 + 2 * i} 0 R' for i in range(PAGES))}] >>",
               "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    for i in range(PAGES):
        text = "BT /F1 11 Tf 14 TL 50 780 Td " + " ".join(f"({line}) Tj T*" for line in page_lines(i + 1)) + " ET"
        objects.append("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "
                       f"/Resources << /Font << /F1 3 0 R >> >> /Contents {5 + 2 * i} 0 R >>")
        objects.append(f"<< /Length {len(text)} >>\nstream\n{text}\nendstream")
    out, offsets = b"%PDF-1.4\n", []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n{body}\nendobj\n".encode()
    table = "".join(f"{offset:010d} 00000 n \n" for offset in offsets)
    return out + (f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n{table}"
                  f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{len(out)}\n%%EOF\n").encode()


class North:
    def __init__(self, base, token, model):
        self.base, self.token, self.model, self.conversations = base, token, model, []

    def call(self, method, path, data=None, kind="application/json"):
        request = urllib.request.Request(self.base + path, data=data, method=method, headers={
            "Authorization": "Bearer " + self.token, "Accept": "application/json",
            **({"Content-Type": kind} if data is not None else {})})
        try:
            with OPENER.open(request, timeout=300) as response:
                return json.loads(response.read() or b"null")
        except urllib.error.HTTPError as error:
            try:
                body = json.loads(error.read())
                reason = f"{body.get('error_code')}: {body.get('message')}"
            except Exception:
                reason = "no readable reason"
            raise RuntimeError(f"HTTP {error.code}, {reason}".replace(self.token, "[token]")) from None

    def ask(self, text, **extra):
        body = {"stream": False, "visibility": "hidden", "messages": [{"role": "user", "content": text}], **extra}
        if self.model:
            body["model"] = self.model
        reply = self.call("POST", "/v1/chat", json.dumps(body).encode())
        if reply.get("conversation_id"):
            self.conversations.append(reply["conversation_id"])
        if reply.get("error"):
            raise RuntimeError("North reported an error in its answer.")
        return reply


def answer(reply):
    parts = []
    for message in reply.get("messages") or []:
        if message.get("role") == "assistant":
            content = message.get("content") or []
            parts += [content] if isinstance(content, str) else [p.get("text") or "" for p in content if p.get("type") == "text"]
    return " ".join(parts).strip()


def calls(reply):
    return [call for message in reply.get("messages") or [] for call in message.get("tool_calls") or []]


def names(value, path=""):
    """Field names only. Values are left out, except numbers and short text in fields about pages."""
    if isinstance(value, dict):
        return sorted({name for key, item in value.items() for name in names(item, f"{path}.{key}" if path else key)})
    if isinstance(value, list):
        return sorted({name for item in value for name in names(item, path + "[]")})
    show = "page" in path.lower() and (isinstance(value, int) or isinstance(value, str) and len(value) < 12)
    return [f"{path} = {value}" if show else path]


def citations(value):
    if isinstance(value, dict):
        return (value.get("citations") or []) + [c for k, v in value.items() if k != "citations" for c in citations(v)]
    return [c for item in value for c in citations(item)] if isinstance(value, list) else []


def usage(reply):
    used = reply.get("usage") or {}
    tokens, billed = used.get("tokens") or {}, used.get("billed_units") or {}
    return (f"input {tokens.get('input_tokens')}, output {tokens.get('output_tokens')}, cached {used.get('cached_tokens')}, "
            f"billed input {billed.get('input_tokens')}, billed output {billed.get('output_tokens')}")


def attempt(title, run):
    print(f"\n{title}")
    try:
        reply = run()
    except (RuntimeError, OSError, ValueError) as error:
        print(f"  FAILED: {error}")
        return None
    print(f"  Code found in the answer: {'yes' if CODE in answer(reply) else 'no'}")
    print(f"  Tools called: {', '.join(sorted({c.get('tool_id') or (c.get('function') or {}).get('name') or '?' for c in calls(reply)})) or 'none'}")
    print(f"  Tokens: {usage(reply)}")
    return reply


def check(north):
    name = f"north-file-check-{uuid.uuid4()}.pdf"
    mark = uuid.uuid4().hex
    form = (f'--{mark}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
            "Content-Type: application/pdf\r\n\r\n").encode() + make_pdf() + f"\r\n--{mark}--\r\n".encode()
    file, untrimmed = None, "ACCEPTED"
    try:
        print("\nAsking one short question with truncation_strategy NONE ...")
        try:
            north.ask("Reply OK", tools=[], truncation_strategy={"type": "NONE"})
        except (RuntimeError, OSError, ValueError) as error:
            untrimmed = f"NOT ACCEPTED, or failed for another reason: {error}"
        print(f"(d) truncation_strategy NONE: {untrimmed}")

        print(f"\nUploading the made-up document {name} ...")
        file = north.call("POST", "/v1/files", form, f"multipart/form-data; boundary={mark}")
        path = "/v1/files/" + urllib.parse.quote(file["id"], safe="")
        status, end = file.get("status"), time.time() + 180
        while status not in ("processed", "error") and time.time() < end:
            time.sleep(2)
            status = north.call("GET", path).get("status")
        print(f"File status: {status}")
        if status == "error":
            raise RuntimeError("North couldn't process the file.")

        ids = {"file_ids": [file["id"]]}
        plain = attempt("1. File, no tool list (what the app does today)", lambda: north.ask(QUESTION, **ids))
        used = attempt("2. File together with our own tool", lambda: north.ask(
            "Find the approval code of the Larkfield contract in the document, then call record_code with it.", **ids, tools=[TOOL]))
        both = attempt("3. Same question as 1, file and our tool", lambda: north.ask(QUESTION, **ids, tools=[TOOL]))
        text = "\n\n".join("\n".join(page_lines(n + 1)) for n in range(PAGES))
        pasted = attempt("4. Same question, text pasted in, and our tool", lambda: north.ask(f"{QUESTION}\n\nDocument:\n{text}", tools=[TOOL]))

        print("\n=== Results ===")
        worked = used and any((c.get("function") or {}).get("name") == "record_code"
                              and CODE in ((c.get("function") or {}).get("arguments") or "") for c in calls(used))
        print(f"(a) File and our tool in one request: {'WORKS' if worked else 'NOT SHOWN: our tool was not called with the code'}")
        print("(b) Tokens for the same question:")
        for label, reply in (("file, no tool list", plain), ("file and our tool", both), ("pasted text and our tool", pasted)):
            right = "" if reply is None or CODE in answer(reply) else "  (code missing from the answer: don't compare)"
            print(f"    {label}: {usage(reply) if reply else 'failed'}{right}")
        found = citations([reply.get("messages") for reply in (plain, both) if reply])
        print(f"(c) Citations: {len(found)}")
        for field in names(found):
            print(f"    {field}")
        print(f"(d) truncation_strategy NONE: {untrimmed}")
    finally:
        print("\nCleaning up ...")
        if file and file.get("id"):
            remove(north, "/v1/files/" + urllib.parse.quote(file["id"], safe=""), f"the uploaded file. Delete {name} in North under Resources > My files")
        else:
            print(f"  No upload was confirmed. If {name} is in North under Resources > My files, delete it there.")
        for conversation in north.conversations:
            remove(north, "/v1/conversations/" + urllib.parse.quote(conversation, safe=""), "a hidden test conversation")


def remove(north, path, what):
    try:
        north.call("DELETE", path)
        print("  Deleted " + what.split(".")[0] + ".")
    except (RuntimeError, OSError, ValueError) as error:
        print(f"  COULD NOT DELETE {what}. ({error})")


def address(text):
    url = urllib.parse.urlsplit(text.strip())
    if url.scheme != "https" or not url.hostname or url.username or url.query or url.fragment:
        raise SystemExit("Enter the address like https://north.example.com")
    path = url.path.rstrip("/")
    return f"https://{url.netloc}{path[:-4] if path.lower().endswith('/api') else path}/api"


def main():
    base = address(input("North address (https://...): "))
    token = getpass.getpass("API token (stays invisible): ").strip()
    if not token:
        raise SystemExit("No token entered.")
    model = input("Model name (Enter for North's default): ").strip()
    try:
        check(North(base, token, model))
    except (RuntimeError, OSError, ValueError, KeyError) as error:
        print(f"\nStopped: {str(error).replace(token, '[token]')}")
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
