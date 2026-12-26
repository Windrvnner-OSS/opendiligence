s=open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/ticks.py').read().split("for months,rows,ledger")[0]; exec(s)
months,rows,ledger,prices=60,10,300,50; b,n,_=model(months,rows,ledger,prices); intr=1+3*rows+3
for k in (1,2,3):
    lines=[f'hold\tModel\t{name(m+1)}{intr}\t30000' for m in range(1,months+1)]+['calc','get\tOut\tA1']
    for r in [0.02,0.05,0.09][:k]: lines+=[f'set\tInputs\tB1\tn\t{r}','calc','get\tOut\tA1','get\tOut\tA2','back']
    try: s,a,mem=drive(b,lines,limit=25,tpl=T2); print(k,'changes',f'{s:.1f} s; rounds:',sum(x.startswith('ticks') for x in a),[x.replace('\t',' ')[6:] for x in a if x.startswith('ticks')][8:18],flush=True)
    except sp.TimeoutExpired: print(k,'changes: no answer in 25 s',flush=True); sp.run(['pkill','-f','drive/big/profile'])
