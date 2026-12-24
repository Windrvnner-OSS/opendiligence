import sys,os,subprocess,json,urllib.parse
n=sys.argv[1];d=os.path.expanduser("~/Deals/"+n)
subprocess.check_call(["python3","/srv/od/mkdeal.py",d])
def api(m,p,b=None):
    o=subprocess.check_output(["python3","/srv/od/api.py",m,p]+([json.dumps(b)] if b is not None else []),text=True);print(m,p,o[:600]);return json.loads(o.split(" ",1)[1] or "null")
api("POST","/api/experimental/project/open",{"directory":d})
i=api("GET","/api/location?"+urllib.parse.urlencode({"location[directory]":d}))["project"]["id"]
f="Widget Q&A log.xlsx"
sel={"files":["notes.txt",f],"folders":["Contracts"]}
api("PATCH","/api/project/"+i,{"selection":sel})
api("GET",f"/api/experimental/project/{i}/workbook/sheets?"+urllib.parse.urlencode({"file":f}))
api("PATCH","/api/project/"+i,{"selection":{"files":["notes.txt",f],"folders":["Contracts"],"experimental":{"qa":{"file":f,"sheet":"Q&A","create":False}}}})
