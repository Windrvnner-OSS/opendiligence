import sys; W0=sys.argv[1:]
exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try2.py').read().split("\nif __name__=='__main__':")[0])
from xml.sax.saxutils import escape
T2=D+'template-big'; shutil.rmtree(T2,ignore_errors=True); shutil.copytree(D+'template',T2); x=open(T2+'/user/basic/Standard/Scenarios.xba').read(); open(T2+'/user/basic/Standard/Scenarios.xba','w').write(x[:x.index('script:language')]+'script:language="StarBasic">'+escape(open(D+'Iterating.bas').read())+'</script:module>'); W=D+'big'
for months,rows,ledger,prices,k in ((60,10,300,50,25),(120,50,5000,2000,25)):
    b,n,_=model(months,rows,ledger,prices); intr=1+3*rows+3; rates=[0.02+i/100 for i in range(k)]
    # one cell of each month's circle: the interest. The file has no saved results, so each starts from a plain guess
    lines=[f'hold\tModel\t{name(m+1)}{intr}\t30000' for m in range(1,months+1)]+['calc','get\tOut\tA1','get\tOut\tA2']
    for r in rates: lines+=[f'set\tInputs\tB1\tn\t{r}','calc','get\tOut\tA1','get\tOut\tA2','back']
    s,a,mem=drive(b,lines,limit=45,tpl=T2); want=list(model(months,rows,ledger,prices)[2])+[w for r in rates for w in model(months,rows,ledger,prices,rate=r)[2]]
    got=[float(x.split('\t')[1]) if x.startswith('number') else x for x in a if x and not x.startswith(('done','rounds'))]; ok=sum(isinstance(g,float) and near(g,w) for g,w in zip(got,want))
    print(f'{n} formulas, {months} circles, {k} changes: {s:.1f} s, {ok} of {len(want)} right, {a[-3:-1]}',flush=True)
