import subprocess,re,os,glob
A='/tmp/claude-0/s/702174507038/scratchpad/lo/'; F=A+'new/opt/libreoffice26.8/program/'; T=A+'small/program/'; back=[]
# put back what the program needs to start, by name, until nothing is missing
for _ in range(12):
    miss=set()
    for lib in ['soffice.bin']+[os.path.basename(x) for x in glob.glob(T+'*.so*')]:
        out=subprocess.run(['ldd',T+lib],capture_output=True,text=True).stdout; miss|={m for m in re.findall(r'(\S+) => not found',out) if os.path.exists(F+m)}
    if not miss: break
    for m in miss: os.link(os.path.realpath(F+m),T+m); back.append(m)
print('put back:',back)
