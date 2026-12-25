import json,openpyxl
from openpyxl.utils.datetime import to_excel
A=openpyxl.load_workbook("lo/base.xlsx",data_only=True); C=openpyxl.load_workbook("lo/chg.xlsx",data_only=True)
def v(b,c):
    s,r=c.split("!"); x=b[s][r].value; return to_excel(x) if hasattr(x,"year") else x
def same(a,b):
    if isinstance(a,bool) or isinstance(b,bool): return a==b
    if isinstance(a,(int,float)) and isinstance(b,(int,float)): return abs(a-b)<=1e-7*max(1,abs(a),abs(b))
    return a==b or (a in(None,"") and b in(None,""))
for l in open("out.txt"):
    if not l.startswith('{"'): continue
    d=json.loads(l,strict=False)
    if "outputs" not in d: print(str(d)[:300]); continue
    print("##",d["source"],d["formulas"],"matching",d["matching"],"diff",d["different"]["count"],"notcalc",d["notCalculated"])
    r=d["scenarios"][0]["results"]; f=lambda c:A["C"]["A"+c[3:]].value if c[0]=="C" else c
    for o in d["outputs"]:
        c=o["cell"]; b=o.get("calculated",o["saved"])
        if "base" in d["source"] and not same(b,v(A,c)): print("  BASE",c,f(c),"| app",b,"| LO",v(A,c))
        if c in r and not same(r[c],v(C,c)): print("  WHATIF",c,f(c),"| app",r[c],"| LO",v(C,c),"| base",b)
