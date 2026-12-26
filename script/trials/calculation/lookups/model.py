import sys,os,re,io,json,time,zipfile,subprocess
src=open('same.py').read(); sys.argv=['x','none']; exec(src[:src.index("LIST=[")])
SO='/tmp/claude-0/s/702174507038/scratchpad/lo/new/opt/libreoffice26.8/program/soffice'; H='/tmp/claude-0/s/702174507038/scratchpad/lo/run'; BIN='/tmp/claude-0/s/702174507038/scratchpad/bin/'
def model(months,rows,ledger,prices,rate=0.08,case=2):
    """Ledger totals by month (SUMIFS), scenario rows (OFFSET), price look-ups (INDEX/MATCH), and debt with interest on its average balance (circular)."""
    led={}; amount={}
    for i in range(1,ledger+1):
        m=(i*7)%months+1; a=(i*13)%rows+1; v=(i*37)%900+100; led.update({(i,1):m,(i,2):a,(i,3):v}); amount[(m,a)]=amount.get((m,a),0)+v
    pr={}
    for i in range(1,prices+1): pr.update({(i,1):f'Item {(i*7919)%prices+1}',(i,2):1+((i*7919)%prices+1)/prices})
    cases={(1,1):'Case'}
    for c in (1,2,3):
        for m in range(1,months+1): cases[(c+1,m+1)]=1+c/100+m/10000
    M={(1,1):'Month'}; end=1+3*rows
    for m in range(1,months+1):
        C=name(m+1); P=name(m); M[(1,m+1)]=m
        for a in range(1,rows+1):
            M[(1+a,m+1)]=F(f'SUMIFS(Ledger!$C$1:$C${ledger},Ledger!$A$1:$A${ledger},{C}$1,Ledger!$B$1:$B${ledger},$A{1+a})')
            M[(1+rows+a,m+1)]=F(f'{C}{1+a}*OFFSET(Cases!$A$1,Inputs!$B$2,{C}$1)')
            M[(1+2*rows+a,m+1)]=F(f'{C}{1+rows+a}*INDEX(Prices!$B$1:$B${prices},MATCH($A{1+2*rows+a},Prices!$A$1:$A${prices},0))')
        cash,op,intr,cl=end+1,end+2,end+3,end+4
        M[(cash,m+1)]=F(f'SUM({C}{2+2*rows}:{C}{end})/100'); M[(op,m+1)]=F('Inputs!$B$3' if m==1 else f'{P}{cl}')
        M[(intr,m+1)]=F(f'AVERAGE({C}{op},{C}{cl})*Inputs!$B$1/12'); M[(cl,m+1)]=F(f'{C}{op}+{C}{intr}-{C}{cash}')
    for a in range(1,rows+1): M[(1+a,1)]=a; M[(1+rows+a,1)]=a; M[(1+2*rows+a,1)]=f'Item {(a*31)%prices+1}'
    last=name(months+1); n=3*rows*months+4*months+2
    b=book({'Inputs':{(1,1):'Rate',(1,2):rate,(2,1):'Case',(2,2):case,(3,1):'Debt',(3,2):5_000_000},'Ledger':led,'Prices':pr,'Cases':cases,'Model':M,'Out':{(1,1):F(f'Model!{last}{end+4}'),(2,1):F(f'SUM(Model!B{end+3}:{last}{end+3})')}})
    zi=zipfile.ZipFile(io.BytesIO(b)); o=io.BytesIO(); zo=zipfile.ZipFile(o,'w',zipfile.ZIP_DEFLATED)
    for i in zi.namelist():
        d=zi.read(i).decode()
        if i=='xl/workbook.xml': d=d.replace('</sheets>','</sheets><calcPr calcId="191029" iterate="1" iterateCount="1000" iterateDelta="1E-9"/>')
        zo.writestr(i,d)
    zo.close()
    # the same by hand
    debt=5_000_000; paid=0; price={f'Item {(i*7919)%prices+1}':1+((i*7919)%prices+1)/prices for i in range(1,prices+1)}
    for m in range(1,months+1):
        cash=sum(amount.get((m,a),0)*(1+case/100+m/10000)*price[f'Item {(a*31)%prices+1}'] for a in range(1,rows+1))/100
        r=rate/12; close=(debt*(1+r/2)-cash)/(1-r/2); paid+=(debt+close)/2*r; debt=close
    return o.getvalue(),n,(debt,paid)
def libre(b,tag):
    p=f'{H}/{tag}.xlsx'; open(p,'wb').write(b); os.makedirs(f'{H}/{tag}-out',exist_ok=True); t=time.time()
    try: subprocess.run([SO,'--headless','--norestore',f'-env:UserInstallation=file://{H}/profile-m','--convert-to','xlsx','--outdir',f'{H}/{tag}-out',p],capture_output=True,timeout=50)
    except subprocess.TimeoutExpired: return 50,None,None
    s=time.time()-t; data=open(f'{H}/{tag}-out/{tag}.xlsx','rb').read(); x=zipfile.ZipFile(io.BytesIO(data)).read('xl/worksheets/sheet6.xml').decode()
    return s,data,[float(v) if re.match(r'^-?[\d.eE+-]+$',v) else v for v in re.findall(r'<v>([^<]*)</v>',x)]
near=lambda g,w: isinstance(g,(int,float)) and abs(g/w-1)<1e-6
def ours(engine,data,want):
    q=json.dumps([[[['Inputs!B1',0.09]]],['Out!A1','Out!A2']]).encode()+b'\n'; t=time.time()
    try: r=subprocess.run([BIN+engine,'--recalculate','xlsx','46382'],input=q+data,capture_output=True,timeout=50)
    except subprocess.TimeoutExpired: return 'no answer in 50 s'
    s=time.time()-t; d=json.loads(r.stdout or b'{}')
    if 'refused' in d: return f'{s:4.1f} s  REFUSED: '+d['refused'][:90]
    if 'scenarios' not in d: return f'{s:4.1f} s  {r.stderr.decode()[:120]}'
    sc=d['scenarios'][0]; got=list(sc.get('results',{}).values()); return f"{s:4.1f} s  {'right' if len(got)==2 and all(near(g,w) for g,w in zip(got,want)) else str(sc)[:160]} (differs {d['different']['count']}, circular {len(d['circular'])})"
libre(model(12,2,20,5)[0],'m0')
