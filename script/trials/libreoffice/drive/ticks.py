exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/bigopen.py').read().split("for months,rows")[0].replace("W0=sys.argv[1:]","W0=0"))
import subprocess as sp
bas=open(D+'Iterating.bas').read()
bas=bas.replace("Dim held(2000)","Dim t0, t1, t2, t3\n  Dim held(2000)").replace("          doc.calculate()\n          rounds","          t0 = GetSystemTicks()\n          doc.calculate()\n          t1 = GetSystemTicks()\n          rounds").replace("          If k < 999 Then\n","          t2 = GetSystemTicks()\n          If k < 999 Then\n").replace("          If Not moved Then Exit For","          t3 = GetSystemTicks()\n          Print #2, \"ticks\" & Chr(9) & (t1-t0) & Chr(9) & (t2-t1) & Chr(9) & (t3-t2)\n          If Not moved Then Exit For",1)
x=open(T2+'/user/basic/Standard/Scenarios.xba').read(); open(T2+'/user/basic/Standard/Scenarios.xba','w').write(x[:x.index('script:language')]+'script:language="StarBasic">'+escape(bas)+'</script:module>')
for months,rows,ledger,prices in ((24,10,300,50),(40,10,300,50),(60,10,300,50)):
    b,n,_=model(months,rows,ledger,prices); intr=1+3*rows+3; lines=[f'hold\tModel\t{name(m+1)}{intr}\t30000' for m in range(1,months+1)]+['calc','get\tOut\tA1']
    try: s,a,mem=drive(b,lines,limit=25,tpl=T2); print(n,'formulas',months,'circles',f'{s:.1f} s; ms to calculate, read, write per round:',[x.replace('\t',' ')[6:] for x in a if x.startswith('ticks')],flush=True)
    except sp.TimeoutExpired: print(n,'formulas',months,'circles: no answer in 25 s',open(W+'/answer.txt').read()[:300],flush=True); sp.run(['pkill','-f','drive/big/profile'])
