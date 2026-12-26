import sys,os,subprocess,time,shutil
sys.path.insert(0,'/tmp/claude-0/s/702174507038/scratchpad/lo/drive'); import profile as _p
exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/profile.py').read())
sys.path.pop(0)
exec(open('/tmp/claude-0/s/702174507038/scratchpad/lookups/model.py').read().replace("open('same.py')","open('/tmp/claude-0/s/702174507038/scratchpad/lookups/same.py')").rsplit('\n',2)[0])
W='/tmp/claude-0/s/702174507038/scratchpad/lo/drive/run'
def drive(data,lines,so=SO):
    shutil.rmtree(W,ignore_errors=True); os.makedirs(W); make(W+'/profile'); open(W+'/model.xlsx','wb').write(data); open(W+'/request.txt','w').write('\n'.join(lines)+'\n')
    t=time.time(); r=subprocess.run([so,'--headless','--norestore','--nologo','--nodefault',f'-env:UserInstallation=file://{W}/profile',f'macro:///Standard.Scenarios.Run("{W}")'],capture_output=True,text=True,timeout=45); s=time.time()-t
    import resource; m=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss//1024
    return s,open(W+'/answer.txt').read().split('\n') if os.path.exists(W+'/answer.txt') else [r.stdout,r.stderr],m
if __name__=='__main__':
    for months,rows,ledger,prices in ((60,10,300,50),(120,50,5000,2000)):
        b,n,_=model(months,rows,ledger,prices); rates=[0.05+i/1000 for i in range(25)]
        lines=[]
        for r in rates: lines+=[f'set\tInputs\tB1\tn\t{r}','calc','get\tOut\tA1','get\tOut\tA2','back']
        s,a,mem=drive(b,lines); want=[w for r in rates for w in model(months,rows,ledger,prices,rate=r)[2]]
        got=[float(x.split('\t')[1]) if x.startswith('number') else x for x in a if x][:50]; ok=sum(near(g,w) for g,w in zip(got,want))
        print(f'{n} formulas, 25 scenarios in one run: {s:.1f} s, {ok} of {len(want)} results right, {a[-2:]} memory up to {mem} MB',flush=True)
