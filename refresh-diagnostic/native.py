"""Isolated experiment on dev. Never merge. Uses real selected-deal grep, synthetic PDFs only."""
import json, os, sys, tempfile, uuid, subprocess, struct, ctypes, time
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
                if len(sys.argv)>2: time.sleep(float(sys.argv[2])/1000)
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

enumerate_smb(sys.argv[1])
