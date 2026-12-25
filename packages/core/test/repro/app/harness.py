"""Runs the packaged app with a local stand-in provider until the file `stop` exists. Started by up.sh."""
import sys, os, json, time, subprocess, threading, secrets, ssl, base64, shutil, urllib.parse
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[5] / "script/owner-test"))
import connection as c
from http.server import ThreadingHTTPServer
from urllib.request import ProxyHandler, build_opener
A = Path(os.environ["WORK"])
ROOT = Path(os.environ["APP_ROOT"])
# TOOLS: a JSON list of [tool, arguments], called one after the other before the answer.
STEPS = json.loads(os.environ.get("TOOLS", "[]"))
def reply(body, notes):
    msgs = body.get("messages", [])
    last = max((i for i, m in enumerate(msgs) if m["role"] == "user"), default=0)
    done = sum(m["role"] == "tool" for m in msgs[last:])
    names = {t.get("function", {}).get("name") for t in body.get("tools") or []}
    if done < len(STEPS) and STEPS[done][0] in names: return c.tool_call(body, STEPS[done][0], f"step-{last}-{done}", STEPS[done][1])
    return {"conversation_id": "x", "finish_reason": "COMPLETE", "messages": [{"role": "assistant", "content": (Path(__file__).parent/"reply.md").read_text()}]}
c.conversation_reply = reply
home = A / "home"; shutil.rmtree(home, ignore_errors=True); home.mkdir()
share = ROOT / "usr/share/opendiligence"; cli = share / "opencode-cli"
cert, key = c.certificate(home)
token = secrets.token_urlsafe(24); reqs = []
srv = ThreadingHTTPServer(("127.0.0.1", 0), c.provider(token, reqs, "x"))
t = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); t.load_cert_chain(cert, key); srv.socket = t.wrap_socket(srv.socket, server_side=True)
threading.Thread(target=srv.serve_forever, daemon=True).start()
env = dict(os.environ, HOME=str(home), NODE_EXTRA_CA_CERTS=str(cert))
def b(f):
    r = subprocess.run([cli, f], env=env, capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stderr
    return r.stdout.strip()
print("state", b("--installation"), flush=True)
inst = json.loads(b("--install")); prof = Path(inst["profile"])
p = subprocess.Popen([cli, "serve", "--service"], env=env, stdout=open(A/"service.txt","wb"), stderr=subprocess.STDOUT)
reg = prof/"opencode/service.json"
c.wait_for(lambda: reg.is_file(), "no service", p, 40)
d = json.loads(reg.read_text()); auth = "Basic " + base64.b64encode(("opencode:"+d["password"]).encode()).decode()
op = build_opener(ProxyHandler({}), c.NoRedirect())
api = lambda path, payload=None, method=None: c.request(op, d["url"].rstrip("/"), auth, path, payload, method)
c.wait_for(lambda: api("/api/integration")[0] == 200 and any(e["id"]=="cohere-north" for e in api("/api/integration")[1]["data"]), "no north", p, 40)
print(api("/api/integration/cohere-north/connect/key", {"key": token, "answer": {"baseURL": f"https://127.0.0.1:{srv.server_port}/synthetic", "authentication": "token"}, "experimental": {"model": c.MODEL}}), flush=True)
deal = A/"deal"
code, o = api("/api/experimental/project/open", {"directory": str(deal)}); print(code, o, flush=True)
q = "?" + urllib.parse.urlencode({"location[directory]": str(deal)})
pid = api("/api/location"+q)[1]["project"]["id"]
sel = {"folders": sorted(x.name for x in deal.iterdir() if x.is_dir() and not x.is_symlink()), "files": sorted(x.name for x in deal.iterdir() if x.is_file() and not x.is_symlink())}
print(api("/api/project/"+pid, {"selection": sel}, "PATCH"), flush=True)
print(api("/api/session", {"title": "Synthetic review", "location": {"directory": str(deal)}, "model": {"providerID": "cohere-north", "id": c.MODEL}})[0], flush=True)
(A/"conn.json").write_text(json.dumps({"url": d["url"], "auth": auth, "project": pid}))
gui = subprocess.Popen([ROOT/"usr/bin/opendiligence"], env=env, stdout=open(A/"gui.txt","wb"), stderr=subprocess.STDOUT)
print("up", flush=True)
sid = api("/api/session?limit=5")[1]["data"][0]["id"]
print(api(f"/api/session/{sid}/prompt", {"text": "Summarise the deal files with sources."})[0], flush=True)
while not (A/"stop").exists(): time.sleep(1)
for x in (gui, p):
    x.terminate()
