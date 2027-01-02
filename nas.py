"""Isolated experiment on dev. Never merge. Uses real selected-deal grep, synthetic PDFs only."""
import json, os, sys, tempfile, uuid, subprocess, struct, ctypes
from pathlib import Path

core=Path(__file__).resolve().parent/"packages/core"

def enumerate_smb(dir):
    # FileIdBothDirectoryInfo (10), FILE_ID_BOTH_DIR_INFO on Windows x64
    from ctypes import wintypes as w
    api = ctypes.WinDLL("kernel32", use_last_error=True)
    create=api.CreateFileW
    create.argtypes=[w.LPCWSTR,w.DWORD,w.DWORD,w.LPVOID,w.DWORD,w.DWORD,w.HANDLE]
    create.restype=w.HANDLE
    query=api.GetFileInformationByHandleEx
    query.argtypes=[w.HANDLE,ctypes.c_int,w.LPVOID,w.DWORD]
    api.CloseHandle.argtypes=[w.HANDLE]
    buf=ctypes.create_string_buffer(65536)
    todo=[str(dir)]
    result={}
    pages=0
    while todo:
        root=todo.pop()
        handle=create(root,1,7,None,3,0x02000000,None)
        if handle==ctypes.c_void_p(-1).value: raise ctypes.WinError(ctypes.get_last_error())
        rows=[]
        try:
            while query(handle,10,buf,len(buf)):
                pages+=1
                pos=0
                while True:
                    step,=struct.unpack_from('<I',buf,pos)
                    mt,ct,size=struct.unpack_from('<qqq',buf,pos+24)
                    attr,n=struct.unpack_from('<II',buf,pos+56)
                    ino,=struct.unpack_from('<Q',buf,pos+96)
                    name=buf[pos+104:pos+104+n].decode('utf-16-le')
                    if name not in ('.','..'):
                        if attr & 0x400: raise ValueError("Fixture must not contain reparse points")
                        if attr & 16: todo.append(os.path.join(root,name))
                        rows.append([name, bool(attr&16),size,str((mt-116444736000000000)*100),
                                     str((ct-116444736000000000)*100),str(ino)])
                    if not step: break
                    pos+=step
            if ctypes.get_last_error()!=18: raise ctypes.WinError(ctypes.get_last_error())
        finally: api.CloseHandle(handle)
        result[root]=rows
    print(json.dumps([pages,result]))

if sys.argv[1]=='list':
    enumerate_smb(sys.argv[2])
    sys.exit()

root=Path(sys.argv[1])
n=int(sys.argv[2])
pdf=(core/'test/fixtures/pdf/plain.pdf').read_bytes()
for i in range(n):
    directory=root/'Share'/('batch'+str(i//100))
    if i%100==0: directory.mkdir(parents=True,exist_ok=True)
    (directory/(str(i)+'.pdf')).write_bytes(pdf.replace(b'PINEAPPLE',f'CLAIM{i:04}'.encode()))
with tempfile.TemporaryDirectory() as home:
    marker=Path(home)/'installation.json'
    marker.write_text(json.dumps(dict(id=str(uuid.uuid4()),state='setup')))
    env=dict(os.environ,HOME=home,TMPDIR=home,TEMP=home,TMP=home,OPENDILIGENCE_INSTALLATION=str(marker),
             OPENCODE_FLAGS="network_drives",OD_ROOT=sys.argv[3],N=str(n),PY=sys.executable,NAS=str(Path(__file__).resolve()))
    src=(core/'test/diligence/sidecar.ts').read_text(encoding='utf8')
    src=src[:src.index('    const long = "x".repeat(3_000)',src.index('it.live("a search saves'))]
    src=src.replace('directory: AbsolutePath.make(room.path)','directory: AbsolutePath.make(process.env.OD_ROOT!)')
    src=src.replace('const room = await tmpdir()', 'let reads=0; const room = await tmpdir()')
    src=src.replace('if (file.endsWith(".pdf")) documentReads.push', 'if (file.endsWith(".pdf")) reads++; if (file.endsWith(".pdf")) documentReads.push')
    src=src.replace('a search saves the text of text files only on a slow drive, and finds the same in it','NAS comparison')
    src='import { Ripgrep } from "@opencode/core/ripgrep"\nimport { Entry } from "@opencode/schema/filesystem"\nimport { RelativePath } from "@opencode/core/schema"\n'+src
    src=src.replace('      Agent.node,','      Ripgrep.node,\n      Agent.node,')
    fixture=core/'test/diligence/nas.test.ts'
    assert not fixture.exists()
    fixture.write_text(src+Path(__file__).with_suffix('.ts').read_text(encoding='utf8'),encoding='utf8')
    try:
        p=subprocess.run(['bun','test','--preload','./test/diligence/preload.ts','--timeout','1500000','-t','^NAS comparison','./test/diligence/nas.test.ts'],cwd=core,env=env)
        sys.exit(p.returncode)
    finally: fixture.unlink()
