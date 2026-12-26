#!/usr/bin/python3 -I
# Stands in for the Office program: reading stays with the real one, calculating goes to LibreOffice.
import sys,os,json,re,subprocess,tempfile,shutil,io,zipfile,warnings
from xml.sax.saxutils import escape,unescape
warnings.simplefilter('ignore'); A='/tmp/claude-0/s/702174507038/scratchpad/'; OURS=A+'bin/engine-dev'; SO=A+'lo/new/opt/libreoffice26.8/program/soffice'
mode,ext,serial=(sys.argv[1:]+['','',''])[:3]; data=sys.stdin.buffer.read()
def ours(d): return subprocess.run([OURS]+sys.argv[1:],input=d,capture_output=True)
def give(r): sys.stdout.buffer.write(r.stdout); sys.stderr.buffer.write(r.stderr); sys.exit(r.returncode)
def drive(book,lines):
    T=tempfile.mkdtemp(prefix='od-calc-',dir=A+'lo/standin'); 
    try:
        shutil.copytree(A+'lo/standin/template-array',T+'/profile'); open(T+'/model.xlsx','wb').write(book); open(T+'/request.txt','w').write('\n'.join(lines)+'\n')
        subprocess.run([SO,'--headless','--norestore','--nologo','--nodefault',f'-env:UserInstallation=file://{T}/profile',f'macro:///Standard.Scenarios.Run("{T}")'],capture_output=True,timeout=60,env={'PATH':'/usr/bin:/bin','HOME':T,'TMPDIR':T})
        return [l.split('\t') for l in open(T+'/answer.txt',encoding='utf-8',errors='replace').read().split('\n') if l]
    finally: shutil.rmtree(T,ignore_errors=True)
def args(t):
    out,d,q,s=[],0,None,''
    for c in t:
        if q: s+=c; q=None if c==q else q; continue
        if c in '"\'': q=c
        if c in '({': d+=1
        if c in ')}': d-=1
        if c==',' and d==0: out.append(s); s=''; continue
        s+=c
    return out+[s]
NEW=re.compile(r'(?<![\w.])(XLOOKUP|XMATCH|XOR|SWITCH|DAYS|AGGREGATE|TEXTJOIN|BITAND|BITOR|IFS|MAXIFS|MINIFS|CONCAT|LET|SORT|FILTER|UNIQUE|SEQUENCE|IFNA|NUMBERVALUE|ISOWEEKNUM|TAKE|DROP|TOROW|TOCOL|CHOOSECOLS|CHOOSEROWS|HSTACK|VSTACK|TEXTBEFORE|TEXTAFTER|TEXTSPLIT|SORTBY|RANDARRAY|EXPAND|WRAPROWS|WRAPCOLS)\(')
def named(f): return '"'.join(NEW.sub(r'_xlfn.\1(',p) if i%2==0 else p for i,p in enumerate(f.split('"')))
def repaired(f): return repaired1(named(f))
def repaired1(f):
    # next smaller or larger in a list with empty cells: https://bugs.documentfoundation.org/show_bug.cgi?id=167355
    out='';i=0
    while (m:=re.compile(r'(?:_xlfn\.)?X(LOOKUP|MATCH)\(').search(f,i)):
        j,d,q=m.end(),1,None
        while d:
            c=f[j]
            if q: q=None if c==q else q
            elif c in '"\'': q=c
            elif c=='(': d+=1
            elif c==')': d-=1
            j+=1
        a=[repaired1(x) for x in args(f[m.end():j-1])]; k=4 if m[1]=='LOOKUP' else 2
        if len(a)>k and a[k].strip() not in('','0','2') and (len(a)<=k+1 or a[k+1].strip() in('','1','-1')): a[1]=f'IF(ISBLANK({a[1]}),"",{a[1]})'
        out+=f[i:m.end()]+','.join(a)+')'; i=j
    return out+f[i:]
def number(l): return {'number':lambda:float(l[1]),'bool':lambda:l[1]=='TRUE','text':lambda:l[1] if len(l)>1 else ''}.get(l[0],lambda:{'#N/A':'#N/A','#VALUE!':'#VALUE!','#DIV/0!':'#DIV/0!','#REF!':'#REF!','#NUM!':'#NUM!','#NAME?':'#NAME?','#NULL!':'#NULL!'}.get(l[1],l[1]))()
def shown(x): return int(x) if isinstance(x,float) and x.is_integer() and abs(x)<1e15 else x
NAMES={}
def sheets(book):
    z=zipfile.ZipFile(io.BytesIO(book)); rel={}
    for m in re.findall(r'<Relationship [^>]*>',z.read('xl/_rels/workbook.xml.rels').decode()): rel[re.search(r'\bId="([^"]+)"',m)[1]]=re.search(r'Target="([^"]+)"',m)[1]
    return z,[(unescape(re.search(r'\bname="([^"]+)"',m)[1],{'&quot;':'"'}),'xl/'+rel[re.search(r'r:id="([^"]+)"',m)[1]].removeprefix('/xl/')) for m in re.findall(r'<sheet [^>]*>',z.read('xl/workbook.xml').decode())]
CELL=re.compile(r'<c r="([A-Z]+\d+)"([^>]*?)(?:/>|>(.*?)</c>)',re.S); FX=re.compile(r'<f([^>]*)>([^<]*)</f>'); V=re.compile(r'<v>([^<]*)</v>')
def formulas(book):
    z,ss=sheets(book); out=[]
    for n,p in ss:
        for at,attr,body in CELL.findall(z.read(p).decode()):
            m=FX.search(body or '')
            if m: v=V.search(body); t=(re.search(r'\bt="(\w+)"',attr) or [0,'n'])[1]; out.append((n,at,unescape(m[2]),m[1],None if v is None else v[1] if t in('str','e') else v[1]=='1' if t=='b' else float(v[1]),p))
    return z,out
if mode=='--recalculate':
    req,book=data.split(b'\n',1); d=json.loads(ours(data).stdout)
    if 'refused' in d and 'too large' not in d['refused']: give(ours(data))
    scen,outs=json.loads(req); z,fs=formulas(book)
    if 'refused' in d: d={'formulas':len(fs),'circular':[],'outputs':[{'cell':o.replace('$',''),'saved':next((f[4] for f in fs if f'{f[0]}!{f[1]}'==o.replace('$','')),None)} for o in outs],'scenarios':[{'changes':[{'cell':c.replace('$',''),'from':None,'to':v} for c,v in s],'results':{o:None for o in outs}} for s in scen],'notCalculated':{'count':0,'cells':[]}}
    split=lambda c:(c.rsplit('!',1)[0].strip("'").replace("''","'"),c.rsplit('!',1)[1].replace('$','').upper())
    sv={(f[0],f[1]):f[4] for f in fs}; lines=[f'fix\t{f[0]}\t{f[1]}\t{repaired(f[2])}' for f in fs if not f[3].strip().startswith(('t="array"','t="dataTable"','t="shared"')) and repaired(f[2])!=f[2]]
    hold=['hold\t%s\t%s\t%r'%(*split(c),sv[split(c)]) for c in d['circular']]; fixes=lines
    def eq(x,y):
        n=lambda v:isinstance(v,(int,float)) and not isinstance(v,bool)
        return abs(x-y)<=max(1e-9,1e-6*max(abs(x),abs(y))) if n(x) and n(y) else type(x)==type(y) and x==y
    get=[f'get\t{f[0]}\t{f[1]}' for f in fs]; clean=lambda a:[number(l) for l in a if l[0] not in('rounds','done','failed','unsettled')]
    one=clean(drive(book,fixes+hold+['calc']+get)); odd=[f for f,g in zip(fs,one) if f[4] is not None and not f[3].strip() and not eq(f[4],g)]
    two=dict(zip([f[:2] for f in fs],clean(drive(book,fixes+[f'array\t{f[0]}\t{f[1]}' for f in odd]+hold+['calc']+get)))) if odd else {}
    arr=[f for f in odd if eq(f[4],two[f[:2]])]; open(A+'lo/standin/log.txt','a').write(''.join(f'   still different: {f[2][:110]} | saved {f[4]} | ordinary {one[fs.index(f)]} | array {two[f[:2]]}\n' for f in odd if f not in arr)+f'   {len(arr)} right as array formulas\n')
    lines=fixes+[f'array\t{f[0]}\t{f[1]}' for f in arr]+hold+['calc']+get
    outcells=[split(o['cell']) for o in d['outputs']]
    for s in scen: lines+=['set\t%s\t%s\t%s\t%s'%(*split(c),*(('n',repr(float(v))) if isinstance(v,(int,float)) and not isinstance(v,bool) else ('t',v))) for c,v in s]+['calc']+[f'get\t{a}\t{b}' for a,b in outcells]+['back']
    a=drive(book,lines); log=[l for l in a if l[0] in('failed','unsettled','rounds')]; open(A+'lo/standin/log.txt','a').write(json.dumps([outs[:3],log])[:300]+'\n')
    a=iter(l for l in a if l[0] not in('rounds','done','failed')); base={}; unsettled=False
    def nxt():
        global unsettled
        l=next(a)
        while l[0]=='unsettled': unsettled=True; l=next(a)
        return l
    for f in fs: base[f[0],f[1]]=number(nxt())
    def eq(x,y):
        n=lambda v:isinstance(v,(int,float)) and not isinstance(v,bool)
        return abs(x-y)<=max(1e-9,1e-6*max(abs(x),abs(y))) if n(x) and n(y) else type(x)==type(y) and x==y
    table={(split(c['cell'] if isinstance(c,dict) else c)) for c in d['notCalculated']['cells']} ; gaps={}
    for f in fs:
        k=(f[0],f[1])
        if 't="dataTable"' in f[3]: gaps[k]='table'; continue
        if not eq(f[4],base[k]): gaps[k]='missing' if isinstance(base[k],str) and base[k].startswith(('#NAME','Err:')) else 'different'
    d['different']={'count':sum(v=='different' for v in gaps.values()),'cells':[{'cell':'!'.join(k),'saved':sv[k],'calculated':shown(base[k])} for k,v in gaps.items() if v=='different'][:20]}
    d['matching']=d['formulas']-sum(v!='table' for v in gaps.values())
    for o in d['outputs']:
        k=split(o['cell'])
        if k in gaps and gaps[k]=='different': o['calculated']=shown(base[k]); o['problem']='The recalculated result does not match the saved one, so no scenario results are given.' if sv[k] is not None else 'The file holds no saved result to check against. Open and save it in Excel first.'
        elif k in gaps and gaps[k]=='missing': o['problem']=o.get('problem') or 'The app cannot calculate this formula.'
        elif k in sv: o.pop('problem',None); o.pop('calculated',None)
    for i,s in enumerate(d['scenarios']):
        unsettled=False; got=[number(nxt()) for _ in outcells]
        try:
            l=next(a)
            if l[0]=='unsettled': unsettled=True
            else: import itertools; a=itertools.chain([l],a)
        except StopIteration: pass
        if unsettled: s.pop('results',None); s['problem']='The circular references did not settle in 200 rounds.'; continue
        s.pop('problem',None); s['results']={'!'.join(k):shown(g) for k,g in zip(outcells,got) if k not in gaps and k in sv}|{'!'.join(k):v for k,v in s.get('results',{}).items() for k in [split(k)] if k not in sv}
    print(json.dumps(d)); sys.exit()
if mode.startswith('--extract') and ext in('.xlsx','.xlsm','.xltx','.xltm') and data[:2]==b'PK':
    try: z,fs=formulas(data)
    except Exception: give(ours(data))
    if fs and any(f[4] is None for f in fs) and len(fs)<2000:
        a=drive(data,[f'fix\t{f[0]}\t{f[1]}\t{repaired(f[2])}' for f in fs if not f[3].strip() and repaired(f[2])!=f[2]]+['calc']+[f'get\t{f[0]}\t{f[1]}' for f in fs]); a=[l for l in a if l[0] not in('rounds','done','failed','unsettled')]
        if len(a)==len(fs):
            val={(f[5],f[1]):number(l) for f,l in zip(fs,a)}; o=io.BytesIO(); w=zipfile.ZipFile(o,'w',zipfile.ZIP_DEFLATED)
            for i in z.namelist():
                b=z.read(i)
                if any(f[5]==i for f in fs):
                    def put(m):
                        k=(i,m[1])
                        if k not in val or not m[3]: return m[0]
                        v=val[k]; t,x=('b',str(int(v))) if isinstance(v,bool) else ('n',repr(v)) if isinstance(v,float) else ('e',v) if v.startswith('#') else ('str',escape(v))
                        return f'<c r="{m[1]}"{re.sub(chr(32)+"t=.[a-z]+.","",m[2])} t="{t}">{V.sub("",m[3])}<v>{x}</v></c>'
                    b=CELL.sub(put,b.decode()).encode()
                w.writestr(i,b)
            w.close(); r=ours(o.getvalue()); note=json.loads(ours(data).stdout or b'[[],[]]')
            if r.returncode==0:
                j=json.loads(r.stdout); j[1]=note[1]; print(json.dumps(j)); sys.exit()
give(ours(data))
