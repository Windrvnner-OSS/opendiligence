import zipfile,re,os
from xml.sax.saxutils import escape
D=os.path.dirname(os.path.abspath(__file__))+"/fx/"
# cell: (addr, value, formula|None, fmt|None); value kinds: number,str,('e','#REF!')
def make(name,sheets,date1904=False):
    fmts=["General"]
    def sid(f):
        f=f or "General"
        if f not in fmts: fmts.append(f)
        return fmts.index(f)
    xml=[]
    for sname,cells,hidden in sheets:
        rows={}
        for c in cells:
            a,v,f,fm=(list(c)+[None]*4)[:4]
            r=int(re.sub("[A-Z]","",a)); rows.setdefault(r,[]).append((a,v,f,fm))
        out=""
        for r in sorted(rows):
            out+=f'<row r="{r}"{" hidden=\"1\"" if r in hidden else ""}>'
            for a,v,f,fm in sorted(rows[r],key=lambda x:(len(x[0]),x[0])):
                F=f"<f>{escape(f)}</f>" if f else ""
                s=sid(fm)
                if isinstance(v,tuple): out+=f'<c r="{a}" s="{s}" t="e">{F}<v>{v[1]}</v></c>'
                elif isinstance(v,str): out+=(f'<c r="{a}" s="{s}" t="str">{F}<v>{escape(v)}</v></c>' if f else f'<c r="{a}" s="{s}" t="inlineStr"><is><t>{escape(v)}</t></is></c>')
                else: out+=f'<c r="{a}" s="{s}">{F}<v>{v}</v></c>'
            out+="</row>"
        xml.append('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'+out+"</sheetData></worksheet>")
    nf="".join(f'<numFmt numFmtId="{164+i}" formatCode="{escape(f,{chr(34):"&quot;"})}"/>' for i,f in enumerate(fmts) if i)
    xf="".join(f'<xf numFmtId="{164+i if i else 0}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' for i,_ in enumerate(fmts))
    styles=f'<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'+(f'<numFmts count="{len(fmts)-1}">{nf}</numFmts>' if nf else '')+f'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="{len(fmts)}">{xf}</cellXfs></styleSheet>'
    P="http://schemas.openxmlformats.org/package/2006/"; O="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    n=len(sheets)
    with zipfile.ZipFile(D+name,"w",zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml",f'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="{P}content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'+"".join(f'<Override PartName="/xl/worksheets/sheet{i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in range(n))+"</Types>")
        z.writestr("_rels/.rels",f'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="{P}relationships"><Relationship Id="rId1" Type="{O}/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        z.writestr("xl/workbook.xml",f'<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="{O}"><sheets>'+"".join(f'<sheet name="{escape(s[0])}" sheetId="{i+1}" r:id="rId{i+1}"/>' for i,s in enumerate(sheets))+'</sheets><calcPr calcId="191029"/></workbook>')
        z.writestr("xl/_rels/workbook.xml.rels",f'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="{P}relationships">'+"".join(f'<Relationship Id="rId{i+1}" Type="{O}/worksheet" Target="worksheets/sheet{i+1}.xml"/>' for i in range(n))+f'<Relationship Id="rId{n+1}" Type="{O}/styles" Target="styles.xml"/></Relationships>')
        z.writestr("xl/styles.xml",styles)
        for i,x in enumerate(xml): z.writestr(f"xl/worksheets/sheet{i+1}.xml",x)
M="0.0,,"
rev=[1234567,1340000,1349999]
make("Summary.xlsx",[("Summary",[
 ("A1","GBP millions"),("B1","FY25"),
 ("A2","Revenue UK"),("B2",rev[0],None,M),("A3","Revenue Germany"),("B3",rev[1],None,M),("A4","Revenue France"),("B4",rev[2],None,M),
 ("A5","Total revenue"),("B5",sum(rev),"SUM(B2:B4)",M),
 ("A6","EBITDA margin"),("B6",0.1246,None,"0%"),
 ("A7","Net debt / EBITDA"),("B7",3.5449,None,'0.0"x"'),
 ("A8","Covenant maximum"),("B8",3.5,None,'0.0"x"'),
 ("A9","Net debt"),("B9",1733555,None,"#,##0,"),
 ],set())])
H=[("A1","Number"),("B1","Question"),("C1","Reference"),("D1","Answer"),("E1","Response Date"),("F1","Status")]
def q(r,n,t,ans=None,st="Open",ref=None):
    o=[(f"A{r}",n),(f"B{r}",t),(f"F{r}",st)]
    if ans is not None:o.append((f"D{r}",ans))
    if ref:o.append((f"C{r}",ref))
    return o
log3=H+q(2,1,"Provide the lease schedule.","See VDR 2.1","Closed")+q(3,2,"Confirm net debt at closing.",("e","#REF!"))+q(4,3,"Explain the pension deficit.")+[("A5",4),("B5",20251231,None),("D5","Yes, that is the date."),("F5","Open")]+[("A6",5),("B6",46022,None,"yyyy-mm-dd"),("F6","Open")]+q(7,6,"Provide the tax returns.",("e","#N/A"))+[("A8",7),("B8",("e","#NAME?")),("F8","Open")]+q(9,8,"Provide the audited accounts.")
make("LogOdd.xlsx",[("Requests",log3,{4})])
make("LogErrText.xlsx",[("Requests",H+q(2,1,"Provide the lease schedule.",("e","#REF!")),set())])
dup=H+q(2,1,"Provide the lease schedule.")+q(3,2,"Confirm net debt at closing.")+q(4,2,"Explain the pension deficit.")+q(5,3,"Provide the tax returns.")
make("LogDup.xlsx",[("Requests",dup,set())])
make("LogDupLast.xlsx",[("Requests",dup+q(6,3,"Provide the audited accounts."),set())])
summ=[(f"A{i}",0,f'COUNTIF(Requests!$F$2:$F${5},"S{i}")') for i in range(1,13)]
make("LogCounts.xlsx",[("Requests",H+q(2,1,"Provide the lease schedule.")+q(3,2,"Confirm net debt at closing.")+q(4,3,"Explain the pension deficit.")+q(5,4,"Provide the tax returns."),set()),("Summary",summ,set())])
def model(name,saved=None):
    g=.05;r1=1000;c=.6;t=.25
    p=1.02  # price uplift on Assumptions sheet
    r2=r1*(1+g)*p; e1=r1*(1-c); e2=r2*(1-c); ni=e2*(1-t)
    m=8.5; ev=e2*m
    make(name,[("Assumptions",[("A1","Volume growth"),("B1",g,None,"0%"),("A2","Price uplift"),("B2",p),("A3","Cost ratio"),("B3",c,None,"0%"),("A4","Exit multiple"),("B4",m)],set()),
     ("Model",[("A1","Revenue FY25"),("B1",r1),("A2","Revenue FY26"),("B2",r2,"B1*(1+Assumptions!B1)*Assumptions!B2"),("A3","EBITDA FY26"),("B3",e2,"B2*(1-Assumptions!B3)"),("A4","Enterprise value"),("B4",saved or ev,"B3*Assumptions!B4")],set())])
    return r2,e2,ev
print(model("Model.xlsx")); model("ModelStale.xlsx",3500)
base=H+q(2,1,"Provide the lease schedule.")+q(3,2,"Confirm net debt at closing.")+q(4,2,"Explain the pension deficit.")+q(5,3,"Provide the tax returns.")
make("LogBase.xlsx",[("Requests",base,set())])
make("Returned.xlsx",[("Requests",H+q(2,1,"Provide the lease schedule.","See VDR 2.1")+q(3,2,"Confirm net debt at closing.",("e","#REF!"))+q(4,2,"Explain the pension deficit.","See the actuary's report.")+q(5,3,"Provide the tax returns.","Uploaded.")+[("A6",4),("B6",20251231),("D6","Agreed."),("F6","Open")],{5})])
