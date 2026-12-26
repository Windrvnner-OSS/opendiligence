import sys,re,subprocess,os,shutil,time,resource
exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try.py').read().split("if __name__=='__main__'")[0])
D='/tmp/claude-0/s/702174507038/scratchpad/lo/drive/'
# one finished profile, made once: first start fills it in, then the script goes in
def ready(extra=''):
    T=D+'template'+extra; shutil.rmtree(T,ignore_errors=True); os.makedirs(T)
    subprocess.run([SO,'--headless','--norestore','--nologo',f'-env:UserInstallation=file://{T}','--convert-to','csv','--outdir',T,D+'../../real/files/capstru.xlsx'],capture_output=True,timeout=60)
    keep=open(T+'/user/registrymodifications.xcu').read(); make(T,extra); mine=open(T+'/user/registrymodifications.xcu').read()
    items=re.search(r'<oor:items[^>]*>(.*)</oor:items>',mine,re.S)[1]; open(T+'/user/registrymodifications.xcu','w').write(keep.replace('</oor:items>',items+'</oor:items>')); return T
def drive(data,lines,so=SO,tpl=D+'template',limit=60):
    shutil.rmtree(W,ignore_errors=True); os.makedirs(W); shutil.copytree(tpl,W+'/profile'); open(W+'/model.xlsx','wb').write(data); open(W+'/request.txt','w').write('\n'.join(lines)+'\n')
    t=time.time(); r=subprocess.run([so,'--headless','--norestore','--nologo','--nodefault',f'-env:UserInstallation=file://{W}/profile',f'macro:///Standard.Scenarios.Run("{W}")'],capture_output=True,text=True,timeout=limit); s=time.time()-t
    return s,open(W+'/answer.txt').read().split('\n') if os.path.exists(W+'/answer.txt') else ['no answer',r.stdout,r.stderr],resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss//1024
if __name__=='__main__':
    b,n,want=model(60,10,300,50); lines=['calc','get\tOut\tA1','get\tOut\tA2']
    for extra in ('','open'):
        T=ready(extra); s,a,mem=drive(b,lines,tpl=T); print('safety settings' if not extra else 'no safety settings',f'{s:.1f} s',a[:8],'wanted',[round(x,4) for x in want[:2]],flush=True)
