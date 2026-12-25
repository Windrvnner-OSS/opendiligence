import subprocess,glob,os,json,time,zipfile
def run(e,mode,f):
    t=time.time(); p=subprocess.run([e,mode,".xlsx","46000"],stdin=open(f,"rb"),capture_output=True); return p.returncode,p.stdout,time.time()-t
def dense_ok(f):  # every row/cell contiguous, so addresses may legally be dropped
    import openpyxl
    from openpyxl.utils.cell import coordinate_from_string,column_index_from_string
    import re
    z=zipfile.ZipFile(f)
    for n in z.namelist():
        if n.startswith("xl/worksheets/sheet"):
            d=z.read(n).split(b"<sheetData",1)[-1].split(b"</sheetData>")[0]
            rows=[int(x) for x in re.findall(rb'<row\b[^>]*?\br="(\d+)"',d)]
            if rows!=list(range(1,len(rows)+1)): return False
            for body in re.findall(rb'<row\b[^>]*?(?<!/)>(.*?)</row>',d,re.S):
                c=[column_index_from_string(x.decode()) for x in re.findall(rb'<c\b[^>]*?\br="([A-Z]+)\d+"',body)]
                if c!=list(range(1,len(c)+1)): return False
    return True
for f in sorted(glob.glob("c/*")):
    out=[]
    for m in ("--extract","--extract-values"):
        a=run("./engine-dev",m,f); b=run("./engine-new",m,f)
        out.append(("SAME" if a[:2]==b[:2] else "DIFF")+f" rc{a[0]} {len(json.loads(b[1])[0]) if b[0]==0 else '-'}cells {a[2]:.2f}s->{b[2]:.2f}s")
    extra=""
    if dense_ok(f):
        g="stripped.xlsx"; subprocess.run(["python3","strip.py",f,g],check=True)
        base=run("./engine-dev","--extract-values",f); d=run("./engine-dev","--extract-values",g); n=run("./engine-new","--extract-values",g)
        cnt=lambda r: len(json.loads(r[1])[0]) if r[0]==0 else f"rc{r[0]}"
        extra=f" | no addresses: before {cnt(d)}/{cnt(base)} cells, after {cnt(n)} {'SAME' if n[:2]==base[:2] else 'DIFF'} {n[2]:.2f}s"
    print(os.path.basename(f),*out,extra)
