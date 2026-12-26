s=open('model.py').read()
def variant(label,swap):
    g={}; t=s
    for a,b in swap: assert a in t,a; t=t.replace(a,b)
    exec(t,g); b,n,want=g['model'](120,20,500,200); sec,data,got=g['libre'](b,'v'); _,_,want2=g['model'](120,20,500,200,rate=0.09)
    print(f"{label:48} LibreOffice {sec:3.1f} s {'right' if all(g['near'](x,w) for x,w in zip(got,want)) else 'WRONG'}   ours {g['ours']('engine-dev',data,want2)}",flush=True)
nocircle=[("AVERAGE({C}{op},{C}{cl})*Inputs!$B$1/12","{C}{op}*Inputs!$B$1/12"),("close=(debt*(1+r/2)-cash)/(1-r/2); paid+=(debt+close)/2*r","close=debt*(1+r)-cash; paid+=debt*r")]
nooffset=[("OFFSET(Cases!$A$1,Inputs!$B$2,{C}$1)","INDEX(Cases!$B$2:${name(months+1)}$4,Inputs!$B$2,{C}$1)")]
variant('7,700 formulas: circular, with OFFSET',[])
variant('the same without the circle',nocircle)
variant('the same with INDEX in place of OFFSET',nooffset)
variant('the same without circle and OFFSET',nocircle+nooffset)
