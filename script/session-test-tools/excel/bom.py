import zipfile,subprocess
def mk(src,out,f):
    z=zipfile.ZipFile(src)
    with zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as o:
        for n in z.namelist():
            d=z.read(n); o.writestr(n,f(d) if n.startswith("xl/worksheets/sheet") else d)
bom=lambda d:b"\xef\xbb\xbf"+d
def u16(e,b=b""):
    return lambda d:b+d.decode().replace('encoding="UTF-8"','encoding="UTF-16"').encode(e)
for n,f in (("plain",lambda d:d),("bom",bom),("u16le",u16("utf-16-le",b"\xff\xfe")),("u16be",u16("utf-16-be",b"\xfe\xff"))):
    for k,src in(("addr","sample.xlsx"),("noaddr","sample-noaddr.xlsx")): mk(src,f"enc-{n}-{k}.xlsx",f)
import sys
for n in("plain","bom","u16le","u16be"):
    for k in("addr","noaddr"):
        for e in sys.argv[1:]:
            r=subprocess.run([e,"--extract-values",".xlsx","46000"],stdin=open(f"enc-{n}-{k}.xlsx","rb"),capture_output=True)
            print(f"{n:6} {k:7} {e:14}",r.returncode,len(r.stdout),r.stdout.count(b"\n"),r.stderr[-110:])
