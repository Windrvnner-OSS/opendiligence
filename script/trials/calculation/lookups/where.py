import sys,os,re,subprocess,time,json,io,zipfile
sys.argv=['x',sys.argv[1]]; src=open('many.py').read(); exec(src[:src.index("for rows,cols in ((10,1)")].replace("def run(","def _run("))
def made(rows,cols,rate,saved=True):
    def chain(v):
        for _ in range(cols): v=v*rate+1; yield v
    m={}; tot=0
    for r in range(rows):
        m[(r+1,1)]=1000+r
        for c,v in enumerate(chain(1000+r),2): m[(r+1,c)]=V(f'{name(c-1)}{r+1}*Inputs!$A$1+1',v); tot+=v
    b=book({'Inputs':{(1,1):rate,(1,2):1},'Model':m,'Out':{(1,1):V(f'SUM(Model!B1:{name(cols+1)}{rows})',tot)}})
    if not saved:
        zi=zipfile.ZipFile(io.BytesIO(b)); o=io.BytesIO(); zo=zipfile.ZipFile(o,'w',zipfile.ZIP_DEFLATED)
        for i in zi.namelist(): zo.writestr(i,re.sub(r'(</f>)<v>[^<]*</v>',r'\1',zi.read(i).decode()))
        zo.close(); b=o.getvalue()
    return b,tot
def engine(b,args,req=b''):
    t=time.time(); r=subprocess.run([E,*args],input=req+b,capture_output=True,timeout=55); return time.time()-t,r
SO=S=[f'/tmp/claude-0/s/702174507038/scratchpad/lo/new/opt/libreoffice26.8/program/soffice'][0]; H='/tmp/claude-0/s/702174507038/scratchpad/lo/run'
def libre(b,tag):
    p=f'{H}/{tag}.xlsx'; open(p,'wb').write(b); os.makedirs(f'{H}/{tag}-out',exist_ok=True)
    t=time.time(); subprocess.run([SO,'--headless','--norestore',f'-env:UserInstallation=file://{H}/profile-w','--convert-to','xlsx','--outdir',f'{H}/{tag}-out',p],capture_output=True,timeout=55); s=time.time()-t
    x=zipfile.ZipFile(f'{H}/{tag}-out/{tag}.xlsx').read('xl/worksheets/sheet3.xml').decode(); return s,float(re.search(r'<c r="A1"[^>]*>.*?<v>([^<]*)</v>',x).group(1))
rows,cols=10000,10
b,tot=made(rows,cols,1.05); b0,_=made(rows,cols,1.05,False)
print('100,000 ordinary formulas, all hanging on one input')
s,r=engine(b,['--extract-values','xlsx','46382']); print(f'  ours: only read the file and its saved results {s:4.1f} s')
q=lambda c:json.dumps([[[[c,1.2]]],['Out!A1']]).encode()+b'\n'
s1,r1=engine(b,['--recalculate','xlsx','46382'],q('Inputs!B1')); print(f'  ours: calculate all once, as the check          {s1:4.1f} s')
s2,r2=engine(b,['--recalculate','xlsx','46382'],q('Inputs!A1')); print(f'  ours: the same, then all again for a change      {s2:4.1f} s   so the change itself takes {s2-s1:4.1f} s')
libre(made(5,2,1.05,False)[0],'w0'); s,got=libre(b0,'w1'); print(f'  LibreOffice: start, open, calculate all, save    {s:4.1f} s   {"right" if abs(got/tot-1)<1e-9 else got}')
s,got=libre(b,'w2'); print(f'  LibreOffice: start, open, save, no calculation   {s:4.1f} s')
open('/tmp/claude-0/s/702174507038/scratchpad/lookups/many100k.bin','wb').write(q('Inputs!A1')+b)
