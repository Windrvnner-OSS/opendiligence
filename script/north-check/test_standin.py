import json,threading,sys,io,contextlib
from http.server import *
import north_file_check as n
log=[]; seen=[]; mode='ok'
class H(BaseHTTPRequestHandler):
  def log_message(s,*a):pass
  def r(s,c,b):
    d=json.dumps(b).encode(); s.send_response(c)
    if c==302: s.send_header('Location','/api/stolen')
    s.end_headers(); s.wfile.write(d)
  def do_GET(s): log.append(('GET',s.path)); s.r(200,{'id':'f/1','status':'processed'})
  def do_DELETE(s): log.append(('DELETE',s.path)); s.r(200,{'deleted':True})
  def do_POST(s):
    b=s.rfile.read(int(s.headers['Content-Length'])); log.append(('POST',s.path))
    if s.path.endswith('/files'):
      open('made.pdf','wb').write(b.split(b'\r\n\r\n',1)[1].rsplit(b'\r\n--',1)[0])
      return s.r(302 if mode=='redirect' else 200,{'id':'f/1','status':'uploaded'})
    q=json.loads(b)
    if q.get('truncation_strategy'): seen.append(q)
    if mode=='refuse' and q.get('truncation_strategy'): return s.r(422,{'error_code':'VALIDATION_ERROR','message':'bad SECRET'})
    if mode=='refuse' and q.get('tools') and q.get('file_ids'): return s.r(422,{'error_code':'VALIDATION_ERROR','message':'no SECRET'})
    m={'role':'assistant','content':[{'type':'text','text':'It is KESTREL-4417','citations':[{'text':'private','start':1,'sources':[{'type':'document','id':'x','document':{'page':27,'url':'http://private'}}]}]}]}
    if 'call record_code' in q['messages'][0]['content']: m={'role':'assistant','tool_calls':[{'tool_call_id':'1','function':{'name':'record_code','arguments':'{"code":"KESTREL-4417"}'}}]}
    s.r(200,{'conversation_id':'c%d'%len(log),'messages':[m],'usage':{'tokens':{'input_tokens':len(b)//4,'output_tokens':5}}})
v=ThreadingHTTPServer(('127.0.0.1',0),H); threading.Thread(target=v.serve_forever,daemon=True).start()
for mode in ['ok','refuse','redirect']:
  log.clear(); o=io.StringIO()
  with contextlib.redirect_stdout(o):
    try: n.check(n.North(f'http://127.0.0.1:{v.server_port}/api','SECRET',''))
    except RuntimeError as e: print('Stopped:',e)
  t=o.getvalue(); print('########',mode); print(t); assert 'SECRET' not in t and 'private' not in t; print(log)
print(n.address('https://x.example/pre/api/'),n.address('https://x.example'))
print(len(seen),seen[0])
