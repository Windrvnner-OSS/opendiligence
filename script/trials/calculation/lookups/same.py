import zipfile,io,json,subprocess,sys
from xml.sax.saxutils import escape
E=sys.argv[1]
NS='xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
class F(str): pass
class Err(str): pass
def cell(at,v):
    if v is None: return ''
    if isinstance(v,F): return f'<c r="{at}"><f>{escape(v)}</f></c>'
    if isinstance(v,Err): return f'<c r="{at}" t="e"><v>{v}</v></c>'
    if isinstance(v,bool): return f'<c r="{at}" t="b"><v>{int(v)}</v></c>'
    if isinstance(v,(int,float)): return f'<c r="{at}"><v>{v!r}</v></c>'
    return f'<c r="{at}" t="inlineStr"><is><t xml:space="preserve">{escape(v)}</t></is></c>'
def name(c):
    s=''
    while c: c,r=divmod(c-1,26); s=chr(65+r)+s
    return s
def sheet(cells):
    rows={}
    for (r,c),v in cells.items(): rows.setdefault(r,{})[c]=v
    return ''.join(f'<row r="{r}">'+''.join(cell(f'{name(c)}{r}',rows[r][c]) for c in sorted(rows[r]))+'</row>' for r in sorted(rows))
def book(sheets):
    b=io.BytesIO(); z=zipfile.ZipFile(b,'w',zipfile.ZIP_DEFLATED); n=range(1,len(sheets)+1)
    z.writestr('[Content_Types].xml','<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'+''.join(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in n)+'</Types>')
    z.writestr('_rels/.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    z.writestr('xl/workbook.xml',f'<?xml version="1.0"?><workbook {NS}><sheets>'+''.join(f'<sheet name="{s}" sheetId="{i}" r:id="rId{i}"/>' for i,s in zip(n,sheets))+'</sheets></workbook>')
    z.writestr('xl/_rels/workbook.xml.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+''.join(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>' for i in n)+'</Relationships>')
    for i,c in zip(n,sheets.values()): z.writestr(f'xl/worksheets/sheet{i}.xml',f'<?xml version="1.0"?><worksheet {NS}><sheetData>{sheet(c)}</sheetData></worksheet>')
    z.close(); return b.getvalue()
def calc(data,want):
    r=subprocess.run([E,'--extract-values','xlsx','46382'],input=data,capture_output=True,timeout=60)
    return r.stdout.decode(),r.stderr.decode()
LIST=[7,'','abc',None,5,'a*c','Abc',5,True,'5','x~y',0,False,'a?c',12.5,'last']
KEYS=[5,0,None,F('""'),'abc','ABC','a*','a?c','x~y','~','5',True,False,99,'zzz',Err('#N/A'),Err('#NUM!'),F('2+3'),12.5,'last',F('"la"&"st"'),7]
G0='IF(ISNUMBER(KEY),KEY<>0,ISTEXT(KEY)*(KEY<>""))'
GW='IF(ISNUMBER(KEY),KEY<>0,ISTEXT(KEY)*(KEY<>"")*ISERROR(FIND("*",KEY))*ISERROR(FIND("?",KEY))*ISERROR(FIND("~",KEY)))'
def cand(guard,shape,then,missing,old): return f'SWITCH(IF({guard},IFERROR(ERROR.TYPE({shape}),0),9),0,{then},6,{missing},{old})'
def forms(col,top,n,across):
    if across: K=f'Data!${name(top)}$1:${name(top+n-1)}$1'; V=f'Data!${name(top)}$2:${name(top+n-1)}$2'; T=f'Data!${name(top)}$1:${name(top+n-1)}$2'; P='COLUMN'
    else: K=f'Data!${name(col)}${top}:${name(col)}${top+n-1}'; V=f'Data!${name(col+1)}${top}:${name(col+1)}${top+n-1}'; T=f'Data!${name(col)}${top}:${name(col+1)}${top+n-1}'; P='ROW'
    at=f'SMALL(IF({K}=KEY,{P}({K})),1)'; last=f'LARGE(IF({K}=KEY,{P}({K})),1)'
    pos=lambda a: f'{a}-{top-1}' if top>1 else a
    look='HLOOKUP' if across else 'VLOOKUP'
    return {
     'MATCH':(f'MATCH(KEY,{K},0)',cand(GW,at,pos(at),'NA()',f'MATCH(KEY,{K},0)')),
     'INDEX/MATCH':(f'INDEX({V},MATCH(KEY,{K},0))',f'INDEX({V},'+cand(GW,at,pos(at),'NA()',f'MATCH(KEY,{K},0)')+')'),
     look:(f'{look}(KEY,{T},2,FALSE)',cand(GW,at,f'INDEX({V},{pos(at)})','NA()',f'{look}(KEY,{T},2,FALSE)')),
     'XMATCH':(f'_xlfn.XMATCH(KEY,{K})',cand(G0,at,pos(at),'NA()',f'_xlfn.XMATCH(KEY,{K})')),
     'XMATCH last':(f'_xlfn.XMATCH(KEY,{K},0,-1)',cand(G0,last,pos(last),'NA()',f'_xlfn.XMATCH(KEY,{K},0,-1)')),
     'XLOOKUP':(f'_xlfn.XLOOKUP(KEY,{K},{V})',cand(G0,at,f'INDEX({V},{pos(at)})','NA()',f'_xlfn.XLOOKUP(KEY,{K},{V})')),
     'XLOOKUP missing':(f'_xlfn.XLOOKUP(KEY,{K},{V},"none")',cand(G0,at,f'INDEX({V},{pos(at)})','"none"',f'_xlfn.XLOOKUP(KEY,{K},{V},"none")')),
     'XLOOKUP last':(f'_xlfn.XLOOKUP(KEY,{K},{V},"none",0,-1)',cand(G0,last,f'INDEX({V},{pos(last)})','"none"',f'_xlfn.XLOOKUP(KEY,{K},{V},"none",0,-1)')),
    }
bad=0; seen=False
for title,items,top,across in (('column from row 4',LIST,4,False),('column with an error in it',LIST[:4]+[Err('#DIV/0!')]+LIST[4:],4,False),('row from column C',LIST,3,True),('column from row 1',LIST,1,False)):
    data={}
    for i,v in enumerate(items):
        data[(1,top+i) if across else (top+i,1)]=v
        data[(2,top+i) if across else (top+i,2)]=100+i
    fs=forms(1,top,len(items),across); model={(r,1):k for r,k in enumerate(KEYS,1)}; model[(1,702)]=3
    for r in range(1,len(KEYS)+1):
        for j,(old,new) in enumerate(fs.values()):
            model[(r,2+2*j)]=F(old.replace('KEY',f'A{r}')); model[(r,3+2*j)]=F(new.replace('KEY',f'A{r}'))
    out,err=calc(book({'Data':data,'Model':model}),None)
    res={at:v.split(' [formula')[0] for at,v in json.loads(out)[0]}; want=[(r,j) for r in range(1,len(KEYS)+1) for j in range(len(fs))]
    if not all(f'Model!{name(c)}{r}' in res for r,j in want for c in (2+2*j,3+2*j)): print('not shown:',[f'Model!{name(c)}{r}' for r,j in want for c in (2+2*j,3+2*j) if f'Model!{name(c)}{r}' not in res][:8])
    off=[]
    for r,j in want:
        o,n=res.get(f'Model!{name(2+2*j)}{r}'),res.get(f'Model!{name(3+2*j)}{r}')
        if o!=n: off.append(f'  {list(fs)[j]} of {KEYS[r-1]!r}: today {o!r}, new form {n!r}')
    bad+=len(off); print(f'{title}: {len(want)} compared, {len(off)} different'); print('\n'.join(off[:14]))
    if title.startswith('column from row 4'): print('  MATCH today:',{repr(k):res.get(f'Model!B{r}') for r,k in enumerate(KEYS,1)}); print('  XLOOKUP missing today:',{repr(k):res.get(f'Model!N{r}') for r,k in enumerate(KEYS,1)})
print('different in all:',bad)
