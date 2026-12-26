exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try2.py').read().split("\nif __name__=='__main__':")[0])
for months,rows,ledger,prices,k in ((60,10,300,50,50),(60,50,5000,2000,25),(120,50,5000,2000,25)):
    b,n,_=model(months,rows,ledger,prices); rates=[0.05+i/1000 for i in range(k)]; lines=['calc','get\tOut\tA1']
    for r in rates: lines+=[f'set\tInputs\tB1\tn\t{r}','calc','get\tOut\tA1','get\tOut\tA2','back']
    lines+=['calc','get\tOut\tA1','get\tOut\tA2']
    s,a,mem=drive(b,lines,limit=80); base=model(months,rows,ledger,prices)[2]; want=[base[0]]+[w for r in rates for w in model(months,rows,ledger,prices,rate=r)[2]]+list(base)
    got=[float(x.split('\t')[1]) if x.startswith('number') else x for x in a if x and x!='done']; ok=sum(near(g,w) for g,w in zip(got,want))
    print(f'{n} formulas, {k} scenarios: {s:.1f} s, {ok} of {len(want)} right (the last two: the unchanged model again), ends with {a[-2]!r}, up to {mem} MB',flush=True)
    bad=[(i,g,w) for i,(g,w) in enumerate(zip(got,want)) if not near(g,w)][:4]; print('   ',bad) if bad else None
