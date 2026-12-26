import zipfile,io,json,subprocess,sys,time,glob
from concurrent.futures import ThreadPoolExecutor
E=sys.argv[3]
NS='xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
def book(rows,n,text):
    data=''.join(f'<row r="{i}"><c r="A{i}"><v>{i}</v></c><c r="B{i}"><v>{2*i}</v></c></row>' for i in range(1,rows+1))
    keys=[(i*7919)%rows+1 for i in range(n)]
    f=text.replace('ROWS',str(rows))
    model=''.join(f'<row r="{i+1}"><c r="A{i+1}"><v>{k}</v></c><c r="B{i+1}"><f>{f.replace("KEY",f"A{i+1}")}</f><v>{2*k}</v></c></row>' for i,k in enumerate(keys))
    total=sum(2*k for k in keys); hit=keys.count(keys[0])
    out=f'<row r="1"><c r="A1"><f>SUM(Model!B1:B{n})</f><v>{total}</v></c></row>'
    b=io.BytesIO(); z=zipfile.ZipFile(b,'w',zipfile.ZIP_DEFLATED)
    z.writestr('[Content_Types].xml','<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'+''.join(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in(1,2,3))+'</Types>')
    z.writestr('_rels/.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    z.writestr('xl/workbook.xml',f'<?xml version="1.0"?><workbook {NS}><sheets>'+''.join(f'<sheet name="{s}" sheetId="{i}" r:id="rId{i}"/>' for i,s in enumerate(('Data','Model','Out'),1))+'</sheets></workbook>')
    z.writestr('xl/_rels/workbook.xml.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+''.join(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>' for i in(1,2,3))+'</Relationships>')
    for i,s in enumerate((data,model,out),1): z.writestr(f'xl/worksheets/sheet{i}.xml',f'<?xml version="1.0"?><worksheet {NS}><sheetData>{s}</sheetData></worksheet>')
    z.close(); return b.getvalue(),keys[0],total+100*hit
ALL={'A shape alone': 'INDEX(Data!$B$1:$B$ROWS,SMALL(IF(Data!$A$1:$A$ROWS=KEY,ROW(Data!$A$1:$A$ROWS)),1))', 'B key is not 0': 'IF(KEY=0,NA(),INDEX(Data!$B$1:$B$ROWS,SMALL(IF(Data!$A$1:$A$ROWS=KEY,ROW(Data!$A$1:$A$ROWS)),1)))', 'C found or #N/A': 'IF(ISNUMBER(SMALL(IF(Data!$A$1:$A$ROWS=KEY,ROW(Data!$A$1:$A$ROWS)),1)),INDEX(Data!$B$1:$B$ROWS,SMALL(IF(Data!$A$1:$A$ROWS=KEY,ROW(Data!$A$1:$A$ROWS)),1)),NA())', 'D three FINDs': 'IF(ISNUMBER(FIND("*",KEY))+ISNUMBER(FIND("?",KEY))+ISNUMBER(FIND("~",KEY)),NA(),INDEX(Data!$B$1:$B$ROWS,SMALL(IF(Data!$A$1:$A$ROWS=KEY,ROW(Data!$A$1:$A$ROWS)),1)))', 'E old form as fallback': 'IF(KEY=0,MATCH(KEY,Data!$A$1:$A$ROWS,0),INDEX(Data!$B$1:$B$ROWS,SMALL(IF(Data!$A$1:$A$ROWS=KEY,ROW(Data!$A$1:$A$ROWS)),1)))', 'F XLOOKUP as fallback': 'IF(KEY=0,_xlfn.XLOOKUP(KEY,Data!$A$1:$A$ROWS,Data!$B$1:$B$ROWS),INDEX(Data!$B$1:$B$ROWS,SMALL(IF(Data!$A$1:$A$ROWS=KEY,ROW(Data!$A$1:$A$ROWS)),1)))', 'G number and not 0, else old': 'IF(ISNUMBER(KEY)*(KEY&lt;&gt;0),INDEX(Data!$B$1:$B$ROWS,SMALL(IF(Data!$A$1:$A$ROWS=KEY,ROW(Data!$A$1:$A$ROWS)),1)),_xlfn.XLOOKUP(KEY,Data!$A$1:$A$ROWS,Data!$B$1:$B$ROWS))'}
FORMS={k:ALL[k] for k in sys.argv[4].split('|')}
def one(a):
    form,rows,n=a; b,key,want=book(rows,n,FORMS[form]); req=json.dumps([[[[f'Data!B{key}',2*key+100]]],['Out!A1']]).encode()+b'\n'
    t=time.time()
    try: r=subprocess.run([E,'--recalculate','xlsx','46382'],input=req+b,capture_output=True,timeout=LIMIT)
    except subprocess.TimeoutExpired: return f'{form:38} {n:>6} lookups, {rows:>6} rows: no answer after {LIMIT} s'
    d=json.loads(r.stdout or b'{}'); s=time.time()-t
    if 'refused' in d: res='REFUSED: '+d['refused']
    else:
        got=list(d['scenarios'][0]['results'].values())[0]; res=f"{'right' if got==want else 'WRONG '+str(got)+' instead of '+str(want)} (differs {d['different']['count']}, not calculated {d['notCalculated']['count']})"
    return f'{form:38} {n:>6} lookups, {rows:>6} rows: {s:5.1f} s  {res}'
LIMIT=int(sys.argv[1]); jobs=[(f,r,n) for f in FORMS for r,n in json.loads(sys.argv[2])]
with ThreadPoolExecutor(3) as p:
    for l in p.map(one,jobs): print(l,flush=True)
