import openpyxl,sys,zipfile,re
o=sys.argv[1]+"/"
def book(rows,name,full=None):
    b=openpyxl.Workbook(); s=b.active; s.title="Model"
    for r in rows: s.append(r)
    if full is not None: b.calculation.fullCalcOnLoad=full
    b.save(o+name); return b
base=[["Item","EUR m"],["Revenue",100],["Costs",60],["EBITDA","=B2-B3"],["Value","=B4*8"]]
b=openpyxl.Workbook(); s=b.active; s.title="Model"
for n in("Jan","Feb","Mar"): t=b.create_sheet(n); t.append(["Revenue","EUR m"]); t.append(["Total",10])
for r in [["Item","EUR m"],["Quarter","=SUM(Jan:Mar!B2)"],["Margin",0.4],["EBITDA","=B2*B3"],["Value","=IF(B2>0,B4*8,0)"]]: s.append(r)
b.save(o+"p4-sheets-no-saved.xlsx")
book([r if not str(r[1]).startswith("=") else [r[0],40] for r in base],"p5-no-formulas-fullcalc.xlsx",True)
book(base[:4]+[["Value",'=NOSUCHFN(B4)']],"p6-unknown-function.xlsx")
# control with one result missing
src=o+"p2-saved-control.xlsx"
zi=zipfile.ZipFile(src); zo=zipfile.ZipFile(o+"p7-one-missing.xlsx","w",zipfile.ZIP_DEFLATED)
for i in zi.infolist():
    d=zi.read(i)
    if i.filename.endswith("sheet1.xml"):
        t=d.decode(); t,n=re.subn(r'(<c r="B6"[^>]*>\s*<f>[^<]*</f>)\s*<v>[^<]*</v>',r"\1",t); print("removed",n); d=t.encode()
    zo.writestr(i,d)
zo.close()
# As Excel saves a formula whose result is an empty text.
for name,v in(("p8-blank-text-saved","<v></v>"),("p8b-blank-text-saved","<v/>")):
    zi=zipfile.ZipFile(src); zo=zipfile.ZipFile(o+name+".xlsx","w",zipfile.ZIP_DEFLATED)
    for i in zi.infolist():
        d=zi.read(i)
        if i.filename.endswith("sheet1.xml"):
            t=d.decode(); t=t.replace("</sheetData>",'<row r="8"><c r="A8" t="inlineStr"><is><t>Comment</t></is></c><c r="B8" t="str"><f>IF(B2&gt;0,"","No revenue")</f>'+v+'</c></row></sheetData>'); d=t.encode()
        zo.writestr(i,d)
    zo.close()
