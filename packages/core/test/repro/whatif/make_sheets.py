import openpyxl,sys
b=openpyxl.Workbook(); i=b.active; i.title="In"; i["A1"]="Growth"; i["B1"]=.1 if len(sys.argv)>2 else .06
for n,m in enumerate(("Jan 25","Feb 25","Mar 25"),1): s=b.create_sheet(m); s["B1"]=n*100; s["B2"]="=B1*(1+In!$B$1)"
for n,m in enumerate(("Jan","Feb","Mar"),1): s=b.create_sheet(m); s["B1"]=n*100; s["B2"]="=B1*(1+In!$B$1)"
F='''=SUM('Jan 25:Mar 25'!B2)
=IFERROR(SUM('Jan 25:Mar 25'!B2),0)
=SUM(Jan:Mar!B2)
=C3*2
=C3+In!B1
=IFERROR(C3,0)+1
=SUM(Jan!B2,Feb!B2,Mar!B2)
=IFERROR(C1,0)*8'''.split("\n")
c=b.create_sheet("S")
for n,f in enumerate(F,1): c.cell(n,1,f[1:]); c.cell(n,3,f)
b.save(sys.argv[1])
