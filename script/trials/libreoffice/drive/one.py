exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/bigopen.py').read().split("for months,rows")[0].replace("W0=sys.argv[1:]","W0=0"))
import subprocess as sp
for months,rows,ledger,prices in ((6,2,50,10),(24,10,300,50)):
    b,n,_=model(months,rows,ledger,prices); intr=1+3*rows+3; lines=[f'hold\tModel\t{name(m+1)}{intr}\t30000' for m in range(1,months+1)]+['calc','get\tOut\tA1','get\tOut\tA2']
    try: s,a,mem=drive(b,lines,limit=20,tpl=T2); print(n,'formulas',months,'circles',f'{s:.1f} s',a[:6],'wanted',model(months,rows,ledger,prices)[2],flush=True)
    except sp.TimeoutExpired: print(n,'formulas',months,'circles: no answer in 20 s',flush=True); sp.run(['pkill','-f','drive/big/profile'])
