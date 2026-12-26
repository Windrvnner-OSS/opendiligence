exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try2.py').read().split("\nif __name__=='__main__':")[0])
import openpyxl,io,sys as _s; from xml.sax.saxutils import escape
def tpl(tag,bas):
    T=D+'template-'+tag; shutil.rmtree(T,ignore_errors=True); shutil.copytree(D+'template',T); p=T+'/user/basic/Standard/Scenarios.xba'; x=open(p).read(); open(p,'w').write(x[:x.index('script:language')]+'script:language="StarBasic">'+escape(bas)+'</script:module>'); return T
own=open(D+'Scenarios.bas').read(); opened=open(D+'Iterating.bas').read()
# interest depends on the rating, the rating on the interest cover: a circle that moves in steps
wb=openpyxl.Workbook(); w=wb.active; w.title='Debt'
for a,v in {'B1':1000,'B2':150,'B3':'=B1*B6','B4':'=B2-B3','B5':'=B2/B3','B6':'=VLOOKUP(B5,D1:E4,2,TRUE)','B7':'=B4*(1-0.25)','D1':0,'E1':.12,'D2':1.5,'E2':.09,'D3':2.5,'E3':.07,'D4':4,'E4':.05}.items(): w[a]=v
wb.calculation.iterate=True; o=io.BytesIO(); wb.save(o); b=o.getvalue()
def solve(debt,ebit,rate):
    for _ in range(300):
        i=debt*rate; c=ebit/i; n=.05 if c>=4 else .07 if c>=2.5 else .09 if c>=1.5 else .12
        if n==rate: break
        rate=n
    return i,ebit-i
cells=['B3','B4','B6','B7']
for tag,bas in (('own',own),('opened',opened)):
    W=D+'small-'+tag; T=tpl(tag,bas); start=.09; lines=(['hold\tDebt\tB6\t0.09'] if tag=='opened' else [])+['calc']+[f'get\tDebt\t{c}' for c in cells]
    ch=[(1000,300),(2000,300),(1000,90),(1200,480),(700,150),(3000,310)]
    for d,e in ch: lines+=[f'set\tDebt\tB1\tn\t{d}',f'set\tDebt\tB2\tn\t{e}','calc']+[f'get\tDebt\t{c}' for c in cells]+['back']
    s,a,_=drive(b,lines,tpl=T,limit=30); v=[float(x.split('\t')[1]) if x.startswith('number') else x for x in a if x and not x.startswith(('done','rounds'))]
    bad=[]
    for k in range(len(ch)+1):
        r=v[4*k:4*k+4]; d,e=([(1000,150)]+ch)[k]
        if len(r)==4 and all(isinstance(q,float) for q in r) and (abs(r[0]-d*r[2])>1e-6 or abs(r[1]-(e-r[0]))>1e-6 or abs(r[3]-.75*r[1])>1e-6): bad.append((d,e,r))
        elif not all(isinstance(q,float) for q in r): bad.append((d,e,r))
    print(f'{tag}: {len(bad)} of {len(ch)+1} with cells that do not fit together',bad[:3])
