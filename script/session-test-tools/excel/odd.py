import zipfile,subprocess
src=zipfile.ZipFile("dense.xlsx"); L={n:src.read(n) for n in src.namelist()}
P="xl/worksheets/sheet1.xml"
def mk(a=None,b=None,extra={}):
    with zipfile.ZipFile("odd.xlsx","w",zipfile.ZIP_DEFLATED) as o:
        for n,d in L.items():
            if n==P and a: assert a in d,a; d=d.replace(a,b,1)
            o.writestr(n,d)
        for n,d in extra.items(): o.writestr(n,d)
def go(k):
    r=[subprocess.run([e,"--extract-values",".xlsx","46000"],stdin=open("odd.xlsx","rb"),capture_output=True) for e in("./engine-dev","./engine-new")]
    print(f"{k:32}","SAME" if (r[0].stdout,r[0].returncode)==(r[1].stdout,r[1].returncode) else "DIFF",[(x.returncode,len(x.stdout)) for x in r])
for k,a,b in [("empty cell r",b'r="B2"',b'r=""'),("$ cell",b'r="B2"',b'r="$B$2"'),("lower cell",b'r="B2"',b'r="b2"'),("row 1.0",b'<row r="1"',b'<row r="1.0"'),("row +1",b'<row r="1"',b'<row r="+1"'),("row huge",b'<row r="2"',b'<row r="99999999999"'),
 ("dup r on cell",b'r="B2"',b'r="B2" r="B2"'),("dup other attr on cell",b'r="B2"',b'r="B2" s="0" s="0"'),("dup attr on row",b'<row r="2"',b'<row r="2" spans="1:3" spans="1:3"'),("dup attr before r",b'<row r="2"',b'<row spans="1:3" spans="1:3" r="2"'),
 ("unquoted attr",b'<row r="2"',b'<row r="2" ht=15'),("entity in r",b'r="B2"',b'r="&#66;2"'),("bad attr outside rows",b'<sheetData>',b'<x a a="1"/><sheetData>'),("dup attr on sheetView",b'workbookViewId="0"',b'workbookViewId="0" workbookViewId="0"'),("mismatched end after data",b'</worksheet>',b'</wrong>')]:
    mk(a,b); go(k)
mk(extra={"xl/worksheets/old.xml":b"<worksheet><sheetData><row r='x'></row></sheetData></worksheet>"}); go("unused bad sheet")
mk(extra={"xl/worksheets/old.xml":b"<worksheet><<"}); go("unused broken xml")
mk(extra={"docProps/big.bin":b"\0"*(513<<20)}); go("unused 513 MB part")
mk(extra={"xl/worksheets/big.xml":b" "*(513<<20)}); go("unused 513 MB sheet")
