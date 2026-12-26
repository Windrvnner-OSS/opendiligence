import sys; HOW=sys.argv[1]; KK=int(sys.argv[2])
s=open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/ticks.py').read().split("for months,rows,ledger")[0].replace('bigopen.py','bigopen.py').replace("exec(open","exec(open"); exec(s)
if HOW=='lock': bas=bas.replace("  doc.enableAutomaticCalculation(False)\n","  doc.enableAutomaticCalculation(False)\n  doc.UndoManager.lock()\n  doc.lockControllers()\n  doc.addActionLock()\n")
x=open(T2+'/user/basic/Standard/Scenarios.xba').read(); T3=D+'template-'+HOW; shutil.rmtree(T3,ignore_errors=True); shutil.copytree(T2,T3); open(T3+'/user/basic/Standard/Scenarios.xba','w').write(x[:x.index('script:language')]+'script:language="StarBasic">'+escape(bas)+'</script:module>'); W=D+'trend-'+HOW
months,rows,ledger,prices=120,50,5000,2000; b,n,_=model(months,rows,ledger,prices); intr=1+3*rows+3; k=KK
lines=[f'hold\tModel\t{name(m+1)}{intr}\t30000' for m in range(1,months+1)]+['calc','get\tOut\tA1']
for i in range(k): lines+=[f'set\tInputs\tB1\tn\t{0.02+i/100}','calc','get\tOut\tA1','get\tOut\tA2','back']
try:
    s,a,mem=drive(b,lines,limit=50,tpl=T3); per=[]; w=0
    for x in a:
        if x.startswith('ticks'): w+=sum(map(int,x.split('\t')[1:]))
        if x.startswith('number') and w: per.append(w); w=0
    print(HOW,f'{s:.1f} s for {k} changes; ms per change:',per,flush=True)
except sp.TimeoutExpired: print(HOW,'no answer in 50 s',flush=True); sp.run(['pkill','-f',f'drive/trend-{HOW}/profile'])
