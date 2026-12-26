# change real inputs of the four real models and compare every formula in both programs
import sys; NAME=sys.argv[1]
exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try2.py').read().split("\nif __name__=='__main__':")[0])
import openpyxl,json,random,warnings,sys,concurrent.futures as cf; warnings.simplefilter('ignore')
OURS='/tmp/claude-0/s/702174507038/scratchpad/bin/engine-dev'; F='/tmp/claude-0/s/702174507038/scratchpad/real/files/'
n=NAME; W=D+'both-'+n; data=open(F+n,'rb').read(); f=openpyxl.load_workbook(F+n); v=openpyxl.load_workbook(F+n,data_only=True); q=lambda s:"'"+s.replace("'","''")+"'"
cells=[(ws.title,c.coordinate) for ws in f for r in ws.iter_rows() for c in r if c.data_type=='f']
used=' '.join(str(c.value) for ws in f for r in ws.iter_rows() for c in r if c.data_type=='f')
# typed numbers that some formula names, so that a change does something
ins=[(ws.title,c.coordinate,c.value) for ws in f for r in ws.iter_rows() for c in r if c.data_type=='n' and isinstance(c.value,(int,float)) and not isinstance(c.value,bool) and c.value not in (0,1) and re.search(r'(?<![A-Z$])\$?'+c.column_letter+r'\$?'+str(c.row)+r'(?!\d)',used)]
random.seed(7); ch=[(s,a,x*k) for s,a,x in random.sample(ins,min(12,len(ins))) for k in (1.1,.7)][:24]
lines=[]
for s,a,x in ch: lines+=[f'set\t{s}\t{a}\tn\t{x!r}','calc']+[f'get\t{t}\t{c}' for t,c in cells]+['back']
s,a,_=drive(data,lines,limit=100); it=iter(a); L=[[next(it).split('\t') for _ in cells] for _ in ch]
def ask(k):
    r=subprocess.run([OURS,'--recalculate','xlsx','46382'],input=json.dumps([[[[q(s)+'!'+a,x]] for s,a,x in ch],[q(t)+'!'+c for t,c in cells[k:k+200]]]).encode()+b'\n'+data,capture_output=True,timeout=100); return json.loads(r.stdout)
with cf.ThreadPoolExecutor(2) as p: got=list(p.map(ask,range(0,len(cells),200)))
tot=moved=0; off=[]; none=0
for i,c in enumerate(ch):
    for j,(t,x) in enumerate(cells):
        d=got[j//200]
        if d.get('refused'): print('ours refuses:',d['refused']); raise SystemExit
        sc=d['scenarios'][i]
        if 'results' not in sc: none+=1; continue
        o=sc['results'].get(f'{t}!{x}','missing'); l=L[i][j]; g=float(l[1]) if l[0]=='number' else l[1]; tot+=1; sv=v[t][x].value
        if isinstance(o,(int,float)) and isinstance(sv,(int,float)) and abs(o-sv)>1e-9*max(1,abs(sv)): moved+=1
        if isinstance(o,bool): o=float(o)
        if not(g==o or (o in (None,'') and g in ('',0.0)) or isinstance(o,(int,float)) and isinstance(g,float) and abs(o-g)<=1e-6*max(1e-3,abs(o),abs(g))): off.append((c,t,x,str(getattr(f[t][x].value,'text',f[t][x].value))[:60],o,g))
print(f'{n}: {len(ch)} changes, {tot} results compared ({moved} moved), {len(off)} differ, {none} not given by ours, LibreOffice {s:.1f} s'); [print('    ',o) for o in off[:5]]
