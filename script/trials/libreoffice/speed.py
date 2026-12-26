import sys,io,json,re,subprocess,time,zipfile,os
sys.argv=['x','60','[]','none','INDEX/MATCH']+[]
src=open('/tmp/claude-0/s/702174507038/scratchpad/lookups/run-with.py').read()
exec(src[:src.index('def one(a):')])
SO=os.environ.get('SO','/usr/bin/soffice'); HERE='/tmp/claude-0/s/702174507038/scratchpad/lo/run'
def convert(data,tag):
    p=f'{HERE}/{tag}.xlsx'; open(p,'wb').write(data); out=f'{HERE}/{tag}-out'; os.makedirs(out,exist_ok=True)
    t=time.time(); r=subprocess.run([SO,'--headless','--norestore',f'-env:UserInstallation=file://{HERE}/profile-{tag}','--convert-to','xlsx','--outdir',out,p],capture_output=True,text=True,timeout=150); s=time.time()-t
    z=zipfile.ZipFile(f'{out}/{tag}.xlsx'); x=z.read('xl/worksheets/sheet3.xml').decode()
    m=re.search(r'<c r="A1"[^>]*>.*?<v>([^<]*)</v>',x); return s,m and float(m.group(1))
K='Data!$A$1:$A$ROWS'; V='Data!$B$1:$B$ROWS'
F2={'INDEX/MATCH':f'INDEX({V},MATCH(KEY,{K},0))','VLOOKUP':'VLOOKUP(KEY,Data!$A$1:$B$ROWS,2,FALSE)','SUMIFS':f'SUMIFS({V},{K},KEY)','XLOOKUP':f'_xlfn.XLOOKUP(KEY,{K},{V})'}
want=os.environ.get('FORMS','INDEX/MATCH|VLOOKUP|SUMIFS').split('|')
def made(rows,n,form):
    b,key,after=book(rows,n,F2[form]); hit=((after-0)); 
    # without saved results, so that everything has to be calculated
    zi=zipfile.ZipFile(io.BytesIO(b)); o=io.BytesIO(); zo=zipfile.ZipFile(o,'w',zipfile.ZIP_DEFLATED)
    for i in zi.namelist():
        d=zi.read(i).decode()
        zo.writestr(i,re.sub(r'(</f>)<v>[^<]*</v>',r'\1',d))
    zo.close(); keys=[(i*7919)%rows+1 for i in range(n)]
    return o.getvalue(),sum(2*k for k in keys)
convert(made(10,5,'VLOOKUP')[0],'warm')
s,_=convert(made(10,5,'VLOOKUP')[0],'warm'); print(f'start, open and save a tiny workbook: {s:.1f} s')
for f in want:
    for rows,n in ((10000,5000),(50000,20000)):
        d,exp=made(rows,n,f); s,got=convert(d,f'{re.sub("[^A-Z]","",f)}{n}')
        print(f'{f:12} {n:>6} formulas, {rows:>6} rows: {s:5.1f} s in all  {"right" if got==exp else f"WRONG {got} instead of {exp}"}',flush=True)
