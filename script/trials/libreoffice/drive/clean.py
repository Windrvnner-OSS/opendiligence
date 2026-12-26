import sys; KS=sys.argv[1]
exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/bigopen.py').read().split("for months,rows,ledger")[0].replace("W0=sys.argv[1:]","W0=0"))
for (months,rows,ledger,prices),ks in ({'a':[((120,20,5000,2000),(1,25))],'b':[((120,50,5000,2000),(1,25))]}[KS]):
    b,n,_=model(months,rows,ledger,prices); intr=1+3*rows+3
    # start each circle near its answer, as a file saved by Excel does
    r=.08; debt=5e6; near0=[]
    for k in ks:
        rates=[0.02+i/100 for i in range(k)]; lines=[f'hold\tModel\t{name(m+1)}{intr}\t33000' for m in range(1,months+1)]+['calc','get\tOut\tA1','get\tOut\tA2']
        for q in rates: lines+=[f'set\tInputs\tB1\tn\t{q}','calc','get\tOut\tA1','get\tOut\tA2','back']
        s,a,mem=drive(b,lines,limit=58,tpl=T2); want=list(model(months,rows,ledger,prices)[2])+[w for q in rates for w in model(months,rows,ledger,prices,rate=q)[2]]
        got=[float(x.split('\t')[1]) if x.startswith('number') else x for x in a if x and not x.startswith(('done','rounds'))]
        print(f'{n} formulas, {months} circles, {k} change(s): {s:.1f} s, {sum(isinstance(g,float) and near(g,w) for g,w in zip(got,want))} of {len(want)} right, up to {mem} MB',flush=True)
