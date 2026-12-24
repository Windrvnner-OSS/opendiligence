"""Makes the PDFs of the replaced-file and scanned-page cases in the folder given."""
import os, sys
os.chdir(sys.argv[1])
def simple(path,pages,fn,pad=0,scan=False):
    # hand-written PDF writer
    objs=[]
    def add(b): objs.append(b); return len(objs)
    add(b"<</Type/Catalog/Pages 2 0 R>>"); add(None); font=add(b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>")
    kids=[]
    for i in range(1,pages+1):
        s=fn(i)
        c=add(b"<</Length %d>>stream\n%s\nendstream"%(len(s),s))
        kids.append(add(b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 %d 0 R>>>>/Contents %d 0 R>>"%(font,c)))
    objs[1]=b"<</Type/Pages/Count %d/Kids[%s]>>"%(pages,b" ".join(b"%d 0 R"%k for k in kids))
    if pad: add(b"<</Length %d>>stream\n"%pad+os.urandom(1<<20)*(pad>>20)+b"\nendstream")
    with open(path,"wb") as f:
        f.write(b"%PDF-1.7\n"); off=[]
        for n,o in enumerate(objs,1): off.append(f.tell()); f.write(b"%d 0 obj\n"%n+o+b"\nendobj\n")
        x=f.tell(); f.write(b"xref\n0 %d\n0000000000 65535 f \n"%(len(objs)+1)); [f.write(b"%010d 00000 n \n"%o) for o in off]
        f.write(b"trailer<</Size %d/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF\n"%(len(objs)+1,x))
T=lambda s:(b"BT /F1 9 Tf 72 700 Td (%s) Tj ET"%s)
scan=lambda i:b"BI /W 1 /H 1 /BPC 8 /CS /G ID X EI"
simple("v1.pdf",1,lambda i:T(b"Cap is 45 percent"))
simple("v2.pdf",1,lambda i:T(b"Cap is 10 percent"))
for f in ("v1.pdf","v2.pdf"): os.utime(f,(1.7e9,1.7e9))
simple("mixed21mb.pdf",3,lambda i:T(b"Cover letter") if i==1 else scan(i),21<<20)
