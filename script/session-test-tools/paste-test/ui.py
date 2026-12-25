import sys, os, json, base64, subprocess, threading, time, ssl, secrets
from pathlib import Path
S=Path('/tmp/claude-0/s/065554040660/scratchpad'); sys.path.insert(0,str(S/'ctl/script/owner-test'))
import connection as c
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import ProxyHandler, build_opener
from urllib.parse import urlencode
root=Path(os.environ['HOME']); A=S/'pasteapp/usr'; cli=str(A/'share/opendiligence/opencode-cli')
cert,key=c.certificate(root); token=secrets.token_urlsafe(24); log=open(root/'chats.jsonl','a')
class North(BaseHTTPRequestHandler):
    def out(self,s,d):
        b=json.dumps(d).encode(); self.send_response(s); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        p=self.path.removeprefix(c.PREFIX)
        self.out(200,{'/v1/users/me':{'id':'u'},'/v2/models':{'data':[{'id':'vis','name':'vision-model','display_name':'Vision','provider':{'name':'fixture','instance':'','type':'x','id':'p'},'type':'x','object':'model','owned_by':'x','context_length':200000,'max_tokens':8000,'supported_parameters':['vision','tools']}]},'/v1/conversations/c1':{'id':'c1','agent_id':'a1','messages':[]},'/v1/agents/a1':{'id':'a1','tools':[]}}.get(p,{}))
    def do_POST(self):
        b=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        imgs=[len(x['image_url']['url']) for m in b['messages'] if isinstance(m.get('content'),list) for x in m['content'] if x.get('type')=='image_url']
        users=[m['content'] if isinstance(m['content'],str) else [x.get('text',x['type'])[:200] for x in m['content']] for m in b['messages'] if m['role']=='user']
        log.write(json.dumps({'images':imgs,'users':users})[:3000]+'\n'); log.flush()
        self.out(200,{'conversation_id':'c1','finish_reason':'COMPLETE','messages':[{'role':'assistant','content':f'I can see {len(imgs)} image(s).'}]})
    def log_message(self,*a): pass
srv=ThreadingHTTPServer(('127.0.0.1',0),North); t=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); t.load_cert_chain(cert,key); srv.socket=t.wrap_socket(srv.socket,server_side=True); threading.Thread(target=srv.serve_forever,daemon=True).start()
os.environ['NODE_EXTRA_CA_CERTS']=str(cert)
inst=json.loads(subprocess.run([cli,'--install'],capture_output=True,check=True).stdout); prof=Path(inst['profile'])
p=subprocess.Popen([cli,'serve','--service'],stdout=open(root/'svc.txt','w'),stderr=subprocess.STDOUT)
reg=prof/'opencode/service.json'
d=json.loads(c.wait_for(lambda: reg.read_bytes() if reg.is_file() else None,'reg',p))
op=build_opener(ProxyHandler({})); auth='Basic '+base64.b64encode(('opencode:'+d['password']).encode()).decode()
api=lambda path,pl=None,m=None: c.request(op,d['url'].rstrip('/'),auth,path,pl,m)
c.wait_for(lambda: any(e['id']=='cohere-north' for e in (api('/api/integration')[1] or {}).get('data',[])),'int',p)
print('connect',api('/api/integration/cohere-north/connect/key',{'key':token,'answer':{'baseURL':f'https://127.0.0.1:{srv.server_port}/synthetic','authentication':'token'}}))
deal=root/'Project Falcon'; (deal/'VDR').mkdir(parents=True); (deal/'VDR/notes.txt').write_text('hello\n'); 
print('open',api('/api/experimental/project/open',{'directory':str(deal)})[0])
pid=api('/api/location?'+urlencode({'location[directory]':str(deal)}))[1]['project']['id']
print('sel',api('/api/project/'+pid,{'selection':{'folders':['VDR'],'files':[]}},'PATCH')[0])
print('models',[m['id'] for m in api('/api/model')[1]['data']])
sid=api('/api/session',{'title':'Paste check','location':{'directory':str(deal)},'model':{'providerID':'cohere-north','id':'vis'}})[1]
print('session',json.dumps(sid)[:200]); p.terminate(); p.wait()
(root/'ready').write_text('ok'); print('READY',flush=True)
while not (root/'stop').exists(): time.sleep(.5)
