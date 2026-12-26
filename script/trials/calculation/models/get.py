import re,urllib.parse as u,concurrent.futures as c,subprocess,os,hashlib
D='/tmp/claude-0/s/702174507038/scratchpad/real/'; t=open(D+'list.html',errors='replace').read(); base='https://pages.stern.nyu.edu/~adamodar/New_Home_Page/spreadsh.htm'
ls=sorted({u.urljoin(base,h) for h in re.findall(r'href="([^"]+\.xls)"',t,re.I)})
def get(l):
    n=re.sub(r'[^\w.-]','_',l.rsplit('/',1)[1]); p=f'{D}xls/{n}'
    if not os.path.exists(p): subprocess.run(['curl','-sSL','-m','20','--max-filesize','6000000','-o',p,l],capture_output=True)
    ok=os.path.exists(p) and open(p,'rb').read(8)==b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'
    if not ok and os.path.exists(p): os.remove(p)
    return ok
with c.ThreadPoolExecutor(6) as p: r=list(p.map(get,ls))
print(sum(r),'of',len(ls),'models downloaded,',sum(os.path.getsize(D+'xls/'+f) for f in os.listdir(D+'xls'))//2**20,'MB')
