#!/usr/bin/env python3
"""As odN: api.py METHOD PATH [JSON]  - calls the running installed service with its own password"""
import sys,os,json,glob,base64,urllib.request,urllib.error
r=json.load(open(glob.glob(os.path.expanduser("~/.opendiligence/*/opencode/service.json"))[0]))
q=urllib.request.Request(r["url"].rstrip("/")+sys.argv[2],method=sys.argv[1],data=sys.argv[3].encode() if len(sys.argv)>3 else None,headers={"Authorization":"Basic "+base64.b64encode(("opencode:"+r["password"]).encode()).decode(),"Content-Type":"application/json"})
try:
    with urllib.request.urlopen(q,timeout=60) as x: print(x.status,x.read().decode())
except urllib.error.HTTPError as e: print(e.code,e.read().decode())
