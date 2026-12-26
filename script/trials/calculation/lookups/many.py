import sys,io,json,subprocess,time,zipfile
src=open('same.py').read(); sys.argv=['x',sys.argv[1]]
exec(src[:src.index("LIST=[")].replace("E=sys.argv[1]","E=sys.argv[1]"))
class V(F):
    def __new__(c,f,v): o=F.__new__(c,f); o.v=v; return o
old=cell
def cell(at,v): return f'<c r="{at}"><f>{escape(v)}</f><v>{v.v!r}</v></c>' if isinstance(v,V) else old(at,v)
def run(rows,cols,rate):
    # every formula hangs on one input cell, so a change recalculates all of them
    total=lambda q:sum(v for r in range(rows) for v in chain(1000+r,q))
    def chain(v,q):
        for _ in range(cols): v=v*q+1; yield v
    m={}
    for r in range(rows):
        m[(r+1,1)]=1000+r
        for c,v in enumerate(chain(1000+r,rate),2): m[(r+1,c)]=V(f'{name(c-1)}{r+1}*Inputs!$A$1+1',v)
    b=book({'Inputs':{(1,1):rate},'Model':m,'Out':{(1,1):V(f'SUM(Model!B1:{name(cols+1)}{rows})',total(rate))}})
    req=json.dumps([[[['Inputs!A1',1.2]]],['Out!A1']]).encode()+b'\n'
    t=time.time(); r=subprocess.run([E,'--recalculate','xlsx','46382'],input=req+b,capture_output=True,timeout=55); s=time.time()-t
    d=json.loads(r.stdout or b'{}'); got=(list(d['scenarios'][0]['results'].values()) or [None])[0] if 'scenarios' in d else d
    ok=isinstance(got,(int,float)) and abs(got/total(1.2)-1)<1e-9
    print(f'{rows*cols:>7} ordinary formulas: {s:4.1f} s  {"right" if ok else got} (differs {d.get("different",{}).get("count")})')
for rows,cols in ((10,1),(10000,1),(10000,10),(25000,10)): run(rows,cols,1.05)
