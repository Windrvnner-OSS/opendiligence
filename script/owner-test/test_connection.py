"""Exercise the installer stand-in over loopback without an installation or credential store."""
from http.server import ThreadingHTTPServer
import json
import threading
from unittest import TestCase
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import connection


NOTES = b"First line\r\nMore detail\r\nRemote reference\r\n"
FILES = "/v1/files"


class NorthUploads(TestCase):
    def setUp(self):
        self.files = connection.Files("First line")
        server = ThreadingHTTPServer(("127.0.0.1", 0), connection.provider("token", [], self.files))
        self.addCleanup(server.server_close)
        worker = threading.Thread(target=server.serve_forever, args=(0.01,))
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}" + connection.PREFIX
        self.opener = build_opener(ProxyHandler({}))

    def send(self, path, data=None, content_type="application/json", status=200):
        headers = {"Authorization": "Bearer token", "Content-Type": content_type}
        try:
            response = self.opener.open(Request(self.base + path, data, headers), timeout=3)
        except HTTPError as error:
            response = error
        with response:
            self.assertEqual(response.status, status)
            return json.load(response)

    def read(self, data=NOTES, **options):
        self.files.expect(data, **options)
        self.chat = {
            "model": connection.MODEL, "tools": [{"type": "function", "function": {"name": "read"}}],
            "messages": [{"role": "user", "content": connection.NOTES_PROMPT}],
        }
        result = self.send("/v1/chat", json.dumps(self.chat).encode())
        self.assertEqual(result["finish_reason"], "TOOL_CALL")
        self.chat["messages"].extend(result["messages"])

    def upload(self, data=NOTES, field=b"file", status=200):
        body = (b'--fixture\r\nContent-Disposition: form-data; name="' + field + b'"; filename="test.txt"\r\n'
                b'Content-Type: application/octet-stream\r\n\r\n' + data + b'\r\n--fixture--\r\n')
        return self.send(FILES, body, 'multipart/form-data; boundary="fixture"', status)

    def reply(self, content, ids=None, status=200):
        body = {**self.chat, "messages": [*self.chat["messages"], {
            "role": "tool", "tool_call_id": "fixture-notes", "content": content + "\nFirst line",
        }]}
        if ids is not None:
            body["file_ids"] = ids
        result = self.send("/v1/chat", json.dumps(body).encode(), status=status)
        if status == 200:
            return result["messages"][0]["content"]

    def test_no_upload_or_rejected_upload_cannot_pass_on_a_local_citation(self):
        self.read()
        self.reply("First line", status=422)
        self.upload(NOTES[:-1], status=400)
        self.upload(NOTES.replace(b"detail", b"DETAIL"), status=400)
        self.upload(field=b"other", status=400)
        self.reply("[Original unavailable: upload failed]", status=422)
        self.assertFalse(self.files.uploads)

    def test_only_the_processed_id_with_no_fallback_can_answer(self):
        self.read()
        file = self.upload()
        key = file["id"]
        self.assertEqual(file["status"], "uploaded")
        marker = f"[My Files ID {key}. Cite the local file and location.]"
        self.reply(marker, [key], 422)
        self.assertEqual(self.send(FILES + "/" + key)["status"], "processed")
        self.reply(marker, status=422)
        self.reply(marker, ["wrong"], 422)
        self.reply(marker, [key, "other"], 422)
        self.reply("[Original unavailable: upload failed]", [key], 422)
        self.assertIn("Remote reference", self.reply(marker, [key]))

        self.read(reuse=key)
        self.send(FILES + "/" + key)
        self.assertIn("Remote reference", self.reply(marker, [key]))

        changed = NOTES.replace(b"Remote", b"Second")
        self.read(changed)
        new = self.upload(changed)["id"]
        self.assertNotEqual(new, key)
        self.send(FILES + "/" + new)
        self.reply(marker, [key], 422)
        self.assertIn("Second reference", self.reply(f"[My Files ID {new}.]", [new]))

    def test_the_reference_must_be_absent_from_the_local_excerpt(self):
        self.read()
        key = self.upload()["id"]
        self.send(FILES + "/" + key)
        self.reply(f"[My Files ID {key}.] Remote reference", [key], 422)

    def test_repeated_upload_is_not_cache_reuse(self):
        self.read()
        key = self.upload()["id"]
        self.send(FILES + "/" + key)
        self.reply(f"[My Files ID {key}.]", [key])
        self.read(reuse=key)
        self.upload(status=400)
        self.send(FILES + "/" + key)
        self.reply(f"[My Files ID {key}.]", [key], 422)

    def test_pending_and_failed_files_only_allow_explicit_local_evidence(self):
        for status, reason in (("uploaded", "is still processing"), ("error", "could not process")):
            with self.subTest(status=status):
                self.read(status=status)
                key = self.upload()["id"]
                self.assertEqual(self.send(FILES + "/" + key)["status"], status)
                self.reply(f"[My Files ID {key}.]", [key], 422)
                self.reply("First line", status=422)
                wrong = "could not process" if status == "uploaded" else "is still processing"
                self.reply(f"[Original unavailable: North {wrong} this file.]", status=422)
                self.assertIn("local evidence only", self.reply(f"[Original unavailable: North {reason} this file.]"))
