#!/usr/bin/env python3
"""Fake OpenAI-compatible provider on 127.0.0.1. Usage: provider.py PORT DIR
DIR/script.json: list of steps consumed one per chat request that carries tools:
  {"tool":"read","args":{...}}  |  {"text":"..."} | {"status":500,"body":"..."}
A string arg "$last.KEY" is replaced by KEY of the last tool result's JSON.
Exhausted script => text "Done.". Every request is appended to DIR/requests.jsonl."""
import json,sys,os,time
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
port,d=int(sys.argv[1]),sys.argv[2]
def last_json(body):
    for m in reversed(body.get("messages",[])):
        if m.get("role")=="tool":
            c=m["content"]
            if isinstance(c,list): c="\n".join(p.get("text","") for p in c)
            try: return json.loads(c)
            except Exception: return {}
    return {}
def sub(v,l):
    if isinstance(v,str) and v.startswith("$last."): return l.get(v[6:],v)
    if isinstance(v,dict): return {k:sub(x,l) for k,x in v.items()}
    if isinstance(v,list): return [sub(x,l) for x in v]
    return v
class H(BaseHTTPRequestHandler):
    protocol_version="HTTP/1.1"
    def log_message(s,*a): pass
    def j(s,c,b):
        b=b if isinstance(b,bytes) else json.dumps(b).encode()
        s.send_response(c);s.send_header("Content-Type","application/json");s.send_header("Content-Length",str(len(b)));s.end_headers();s.wfile.write(b)
    def do_GET(s):
        s.j(200,{"object":"list","data":[{"id":"fixture-model","object":"model","created":1,"owned_by":"fixture"}]})
    def do_POST(s):
        body=json.loads(s.rfile.read(int(s.headers.get("Content-Length",0))) or b"{}")
        with open(d+"/requests.jsonl","a") as f: f.write(json.dumps({"path":s.path,"body":body})+"\n")
        step={"text":"OK"}
        if body.get("tools"):
            p=d+"/script.json"
            try: q=json.load(open(p))
            except Exception: q=[]
            step=q.pop(0) if q else {"text":"Done."}
            json.dump(q,open(p,"w"))
        if "status" in step: return s.j(step["status"],step.get("body","{}").encode())
        if "redirect" in step:
            s.send_response(302);s.send_header("Location",step["redirect"]);s.send_header("Content-Length","0");s.end_headers();return
        if "html" in step:
            b=step["html"].encode();s.send_response(200);s.send_header("Content-Type","text/html");s.send_header("Content-Length",str(len(b)));s.end_headers();s.wfile.write(b);return
        if "sleep" in step: time.sleep(step["sleep"])
        if "tool" in step:
            msg={"role":"assistant","content":None,"tool_calls":[{"index":0,"id":"call_%d"%time.time_ns(),"type":"function","function":{"name":step["tool"],"arguments":json.dumps(sub(step.get("args",{}),last_json(body)))}}]};fin="tool_calls"
        else: msg={"role":"assistant","content":step.get("text","OK")};fin="stop"
        base={"id":"x%d"%time.time_ns(),"created":int(time.time()),"model":body.get("model","fixture-model")}
        u={"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}
        if not body.get("stream"):
            if msg.get("tool_calls"):
                for t in msg["tool_calls"]: t.pop("index")
            return s.j(200,{**base,"object":"chat.completion","choices":[{"index":0,"message":msg,"finish_reason":fin}],"usage":u})
        s.send_response(200);s.send_header("Content-Type","text/event-stream");s.send_header("Connection","close");s.end_headers()
        for c in ({"choices":[{"index":0,"delta":msg,"finish_reason":None}]},{"choices":[{"index":0,"delta":{},"finish_reason":fin}],"usage":u}):
            s.wfile.write(b"data: "+json.dumps({**base,"object":"chat.completion.chunk",**c}).encode()+b"\n\n")
        s.wfile.write(b"data: [DONE]\n\n");s.close_connection=True
import ssl
srv=ThreadingHTTPServer(("127.0.0.1",port),H);c=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);c.load_cert_chain(sys.argv[3]+".pem",sys.argv[3]+".key");srv.socket=c.wrap_socket(srv.socket,server_side=True);srv.serve_forever()
