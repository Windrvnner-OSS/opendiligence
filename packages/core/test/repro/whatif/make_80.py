import openpyxl,sys,datetime as D
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.table import Table
from openpyxl.worksheet.formula import ArrayFormula
ch=len(sys.argv)>2; b=openpyxl.Workbook(); i=b.active; i.title="In"
for r in [("Growth",.09 if ch else .06),("Years",5 if ch else 3),("Case",2 if ch else 1),("TextNo","1250"),("Spaced"," 40 "),("Date",D.date(2025,1,31)),("TextDate","31/01/2025")]: i.append(r)
i["B6"].number_format="yyyy-mm-dd"
for m in range(3):
    s=b.create_sheet(["Jan 25","Feb 25","Mar 25"][m]); s["A1"],s["B1"]="Rev","=100*(1+In!$B$1)*"+str(m+1); s["A2"],s["B2"]="Cost","=B1*0.4"; s["A3"],s["B3"]="GM","=B1-B2"
q=b.create_sheet("Tab"); q.append(["Name","Qty","Price","Total"])
for n in range(6): q.append([f"P{n%3}",n+1,10+n,f"=B{n+2}*C{n+2}*(1+In!$B$1)"])
q.add_table(Table(displayName="Sales",ref="A1:D7"))
r=b.create_sheet("Row"); r.append(["Year"]+[2025+k for k in range(8)]); r.append(["Rev"]+["=100" if not k else f"={'BCDEFGH'[k-1]}2*(1+In!$B$1)" for k in range(8)])
N={"Growth":"In!$B$1","Rev_Row":"Row!$B$2:$I$2","Dyn":"OFFSET(Row!$B$2,0,0,1,In!$B$2)","DynIdx":"Row!$B$2:INDEX(Row!$B$2:$I$2,In!$B$2)","Const":"0.25","Calc":"In!$B$1*2","Nested":"Calc+Const","List":"{1,2,3}"}
for k,v in N.items(): b.defined_names[k]=DefinedName(k,attr_text=v)
F='''=Growth*100
=SUM(Rev_Row)
=SUM(Dyn)
=SUM(DynIdx)
=Const+1
=Calc
=Nested
=SUM(List)
=SUM(Sales[Total])
=SUM(Sales[[Qty]:[Price]])
=SUMIFS(Sales[Total],Sales[Name],"P1")
=ROWS(Sales)&COLUMNS(Sales)
=INDEX(Sales[Name],MATCH(MAX(Sales[Total]),Sales[Total],0))
=SUBTOTAL(109,Sales[Total])
=SUM('Jan 25:Mar 25'!B1)
=AVERAGE('Jan 25:Mar 25'!B3)
='Jan 25'!B3+'Feb 25'!B3
=In!B4*2
=SUM(In!B4,1)
=SUM(In!B1:B5)
=In!B4+In!B5
=In!B4>2000
=VALUE(In!B5)
=COUNT(In!B1:B7)
=SUMPRODUCT(In!B4:B5*1)
=In!B6+30
=YEAR(In!B6)&"-"&MONTH(In!B6)
=DATEVALUE("2025-01-31")
=DATE(1900,2,29)
=DATE(1900,1,1)
=TEXT(1234567.891,"#,##0.0,,""m""")
=TEXT(In!B6,"yyyy""Q""")&ROUNDUP(MONTH(In!B6)/3,0)
=TEXT(0,"#,##0;(#,##0);""-""")
=TEXT(-5,"#,##0;(#,##0);""-""")
=TEXT(1234.5,"[$€-407] #,##0.00")
=TEXT(1234.5,"0.0E+00")
=TEXT(0.25,"# ?/?")
=TEXT(1.5,"[h]:mm")
=TEXT(1234.5,"General")
=TEXT("abc","@ x")
=SUM(INDEX(Row!B2:I2,1):INDEX(Row!B2:I2,In!B2))
=SUMIF(Row!B1:I1,"<="&2024+In!B2,Row!B2:I2)
=SUMPRODUCT((Row!B1:I1<=2024+In!B2)*Row!B2:I2)
=CHOOSE(In!B3,Row!B2,Row!C2)
=INDEX(Row!B2:I2,In!B2)
=IF(In!B3=2,Row!I2,Row!B2)
=Row!I2/Row!B2-1
=100000000000000000+1
=1/3*3=1
=0.1*3=0.3
=10^15+0.3
=SUM(Row!B2:I2)-Row!B2-Row!C2-Row!D2-Row!E2-Row!F2-Row!G2-Row!H2-Row!I2
="a"&1/3
=1/7&""
=0.1+0.2&""
=1E+20&""
=12345678901234567890&""
=TRUE&""
=IF("",1,2)
=IF(In!Z9,1,2)
=NOT(In!Z9)
=AND(In!Z9:Z10,TRUE)
=MAX(In!Z1:Z9)
=MIN(In!A1:A5)
=AVERAGE(In!Z1:Z9)
=PRODUCT(In!Z1:Z9)
=SUM(#REF!,1)
=NA()
=IFERROR(#N/A,"x")
=UNKNOWNFN(1)
=GETPIVOTDATA("a",In!A1)
=HYPERLINK("http://x","Go")
=CELL("row",In!B5)
=INFO("numfile")
=ISFORMULA(Row!C2)
=FORMULATEXT(Row!B2)
=SHEET("Row")
=ROW()
=COLUMN()
=SUM(B1:B2)'''.split("\n")
c=b.create_sheet("C")
for n,f in enumerate(F,1):
    c.cell(n,1,f[1:]); g=f.replace("ISFORMULA","_xlfn.ISFORMULA").replace("FORMULATEXT","_xlfn.FORMULATEXT").replace("SHEET(","_xlfn.SHEET("); c.cell(n,2,g)
b.save(sys.argv[1]); print(len(F))
