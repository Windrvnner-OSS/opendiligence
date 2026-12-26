# usual model formulas that Excel calculates without Ctrl+Shift+Enter, with answers worked out by hand
exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try2.py').read().split("\nif __name__=='__main__':")[0])
import openpyxl,io; from xml.sax.saxutils import escape
T2='/tmp/claude-0/s/702174507038/scratchpad/lo/standin/template-array'; shutil.rmtree(T2,ignore_errors=True); shutil.copytree('/tmp/claude-0/s/702174507038/scratchpad/lo/standin/template',T2); bas=open('/tmp/claude-0/s/702174507038/scratchpad/lo/standin/Standin.bas').read().replace('      Case "hold"\n','''      Case "array"
        doc.Sheets.getByName(p(1)).getCellRangeByName(p(2)).setArrayTokens(cell.getTokens())
      Case "hold"
''',1); open('/tmp/claude-0/s/702174507038/scratchpad/lo/standin/Array.bas','w').write(bas)
x=open(T2+'/user/basic/Standard/Scenarios.xba').read(); open(T2+'/user/basic/Standard/Scenarios.xba','w').write(x[:x.index('script:language')]+'script:language="StarBasic">'+escape(bas)+'</script:module>'); W='/tmp/claude-0/s/702174507038/scratchpad/lo/standin/pat'
#      A: region  B: product  C: amount  D: rising list  E: mixed
rows=[('North','x',10,0,5),('South','y',20,10,'5a'),('North','y',30,20,'abc'),('East','x',40,30,7),('South','x',50,40,'North')]
wb=openpyxl.Workbook(); ws=wb.active; ws.title='S'
for i,r in enumerate(rows,1):
    for j,v in enumerate(r,1): ws.cell(i,j,v)
cases=[('SUM(SUMIF(A1:A5,{"North","East"},C1:C5))',80),('SUM(SUMIFS(C1:C5,A1:A5,{"North","South"},B1:B5,"x"))',60),('SUM(COUNTIFS(A1:A5,{"North","East"}))',3),('SUM(LARGE(C1:C5,{1,2,3}))',120),('AVERAGE(SMALL(C1:C5,{1,2}))',15),('SUM(VLOOKUP("South",A1:D5,{3,4},FALSE))',30),
('INDEX(C1:C5,MATCH(1,INDEX((A1:A5="South")*(B1:B5="x"),0),0))',50),('INDEX(C1:C5,MATCH(1,INDEX((A1:A5="South")*(B1:B5="x"),0,1),0))',50),('LOOKUP(2,1/(A1:A5="North"),C1:C5)',30),('MATCH(TRUE,INDEX(C1:C5>25,0),0)',3),('MAX(INDEX((A1:A5="North")*C1:C5,0))',30),('SUMPRODUCT((A1:A5="South")*(C1:C5>15)*C1:C5)',70),('SUMPRODUCT(--(A1:A5="South"),C1:C5)',70),('IF(OR(A1={"North","East"}),1,0)',1),
('SUM(SUMIF(A1:A5,{"North";"South"},C1:C5)*{1;2})',180),('SUMPRODUCT(SUMIF(A1:A5,{"North","South"},C1:C5))',110),('NPV(0.1,INDEX(C1:C5,0))',round(sum(v/1.1**(i+1) for i,v in enumerate((10,20,30,40,50))),9)),('SUM(INDEX(C1:C5,2):INDEX(C1:C5,4))',90),('SUM(OFFSET(C1,1,0,3,1))',90),('SUM(C1:INDEX(C1:C5,3))',60),('CHOOSE({1,2},C1,C2)',10),
('COUNTIF(E1:E5,"*")',3),('COUNTIF(E1:E5,"5*")',1),('SUMIF(E1:E5,"*",C1:C5)',100),('MATCH("5*",E1:E5,0)',2),('SUMIF(A1:A5,"*th",C1:C5)',110),('COUNTIF(A1:A5,"<>North")',3),('SUMIFS(C1:C5,D1:D5,">="&10,D1:D5,"<"&30)',50),('IFERROR(VLOOKUP("West",A1:C5,3,FALSE),0)',0),('SUMPRODUCT(MAX((A1:A5="South")*C1:C5))',50),('INDEX(C1:C5,MATCH(25,D1:D5,1))',30),('AGGREGATE(14,6,C1:C5/(A1:A5="North"),1)',30),('SUBTOTAL(9,C1:C5)',150),('EOMONTH(DATE(2026,1,31),1)',46081),('XIRR({-100,110},{45292,45658})',0.0997135859),('TEXT(0.1234,"0.0%")','12.3%'),('ROUND(2.5,0)',3),('MOD(-3,5)',2),('SUM(--(A1:A5="North"))',None)]
new=re.compile(r'\b(AGGREGATE)\(')
for i,(f,_) in enumerate(cases,1): ws.cell(i,8,'='+new.sub(r'_xlfn.\1(',f))
o=io.BytesIO(); wb.save(o); n=len(cases); get=[f'get\tS\tH{i}' for i in range(1,n+1)]
s,a,_=drive(o.getvalue(),['calc']+get+[f'array\tS\tH{i}' for i in range(1,n+1)]+['calc']+get,tpl=T2,limit=40); a=[l.split('\t') for l in a if l and not l.startswith(('rounds','done'))]
val=lambda l: float(l[1]) if l[0]=='number' else (1.0 if l[1]=='TRUE' else 0.0) if l[0]=='bool' else l[1]
ok=lambda g,w: abs(g-w)<1e-6 if isinstance(g,float) and isinstance(w,(int,float)) else g==w
p=q=0
for (f,w),x,y in zip(cases,a[:n],a[n:]):
    if w is None: continue
    x,y=val(x),val(y); p+=ok(x,w); q+=ok(y,w)
    if not(ok(x,w) and ok(y,w)): print(f'{f:75} Excel {w} | ordinary {x} {"" if ok(x,w) else "WRONG"} | as array {y} {"" if ok(y,w) else "WRONG"}')
print(p,'of',n-1,'right as ordinary formulas,',q,'as array formulas')
