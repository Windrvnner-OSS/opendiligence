import zipfile,re,sys
a,b=sys.argv[1:]
with zipfile.ZipFile(a) as z, zipfile.ZipFile(b,"w",zipfile.ZIP_DEFLATED) as o:
    for n in z.namelist():
        d=z.read(n)
        if n.startswith("xl/worksheets/sheet"):
            h,t=d.split(b"<sheetData",1); t,f=t.split(b"</sheetData>",1)
            t=re.sub(rb'(<(?:row|c)\b[^>]*?) r="[A-Z]*\d+"',rb'\1',t); d=h+b"<sheetData"+t+b"</sheetData>"+f
        o.writestr(n,d)
