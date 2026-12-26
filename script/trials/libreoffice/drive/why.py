import sys,re,subprocess,os
src=open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try.py').read().split("if __name__=='__main__'")[0]
exec(src)
b,n,want=model(60,10,300,50)
base=make
lines=['calc','get\tOut\tA1','get\tOut\tA2']
allp=['DisableActiveContent','DisablePythonRuntime','DisableOLEAutomation','BlockUntrustedRefererLinks','MacroSecurityLevel']
def variant(drop):
    def m(d,extra=''):
        base(d,extra); f=f'{d}/user/registrymodifications.xcu'; s=open(f).read()
        for p in drop: s=re.sub(r'<item [^>]*><prop oor:name="'+p+r'".*?</item>','',s)
        open(f,'w').write(s)
    return m
for drop in ([],['DisableActiveContent'],['MacroSecurityLevel'],['DisableActiveContent','MacroSecurityLevel'],allp):
    make=variant(drop); s,a,mem=drive(b,lines)
    print(f'without {drop or "nothing"}: {s:.1f} s',a[:6],'wanted',[round(x,6) for x in want[:2]],flush=True)
