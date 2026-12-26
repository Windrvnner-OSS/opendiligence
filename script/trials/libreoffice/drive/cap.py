import sys; sys.argv=['x','capstru.xlsx']
s=open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/strong.py').read().replace("exec(s)","")
exec(s); s=s.split("print(f'{n}:")[0]
exec(s)
r=subprocess.run([OURS,'--recalculate','xlsx','46382'],input=json.dumps([[],['Inputs!B14']]).encode()+b'\n'+data,capture_output=True); print('circular cells that ours opens:',json.loads(r.stdout)['circular'])
import collections
print('inputs:',collections.Counter((c[0]+'!'+c[1]) for c,*_ in off))
print('sheets:',collections.Counter(o[1] for o in off))
first=off[0][0]; d={(o[1],o[2]):(o[4],o[5],o[3]) for o in off if o[0]==first}; print(first,len(d),'cells differ')
from openpyxl.formula import Tokenizer
def refs(sh,fx):
    out=set()
    for t in Tokenizer(fx).items:
        if t.subtype=='RANGE':
            v=t.value.replace('$',''); sh2,a=(v.rsplit('!',1)+[None])[:2] if '!' in v else (sh,v); sh2=sh2.strip("'").replace("''","'")
            try: cs=openpyxl.utils.cell.range_boundaries(a)
            except Exception: continue
            for r in range(cs[1],min(cs[3],cs[1]+400)+1):
                for c in range(cs[0],cs[2]+1): out.add((sh2,openpyxl.utils.get_column_letter(c)+str(r)))
    return out
roots=[(k,x) for k,x in d.items() if not any(p in d for p in refs(k[0],str(getattr(f[k[0]][k[1]].value,'text',f[k[0]][k[1]].value))))]
print('differ although everything they read is the same:',roots[:6])
# smallest set to look at: one column, in sheet order
for k in list(d)[:0]: pass
col=[(k,x) for k,x in d.items() if k[0]=='Optimal CS Worksheet' and k[1].startswith('D')]; col.sort(key=lambda z:int(re.sub(r'\D','',z[0][1])))
for k,x in col[:26]: print(k[1],f[k[0]][k[1]].value if not hasattr(f[k[0]][k[1]].value,'text') else f[k[0]][k[1]].value.text,'| saved',v[k[0]][k[1]].value,'| ours',x[0],'| LibreOffice',x[1])
