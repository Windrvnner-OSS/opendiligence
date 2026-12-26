exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/last/last.py').read().split("\nif __name__=='__main__':")[0])
# the script finds its folder itself: it lies beside its profile, so no path is passed as an argument
bas=bas.replace("Sub Run(folder As String, ext As String)","Sub Run(ext As String)\n  Dim folder As String\n  folder = createUnoService(\"com.sun.star.util.PathSubstitution\").getSubstituteVariableValue(\"$(user)\")\n  folder = Left(folder, InStrRev(folder, \"/profile/\") - 1)")
bas=bas.replace('ConvertToURL(folder & ','(folder & ')
p=B+'/Calculate.xba'; open(p,'w',encoding='utf-8').write(MOD+escape(bas)+'</script:module>')
import inspect
src=inspect.getsource(run) if False else None
def run(name,data,lines,ext='xlsx',limit=12):
    W=L+'jobs/'+name; shutil.rmtree(W,ignore_errors=True); os.makedirs(W+'/tmp'); os.makedirs(W+'/profile/user')
    open(W+'/profile/user/registrymodifications.xcu','w').write(XCU); open(f'{W}/model.{ext}','wb').write(data); open(W+'/request.txt','w',encoding='utf-8').write('\n'.join(lines)+'\n')
    t=time.time(); codes=[]
    for _ in range(3):
        try: r=subprocess.run([OFF+'/program/soffice.bin','--headless','--norestore','--nologo','--nodefault','-env:UserInstallation=file://'+quote(W+'/profile'),f'macro:///OpenDiligence.Calculate.Run("{ext}")'],capture_output=True,text=True,timeout=limit,env={'TMPDIR':W+'/tmp','HOME':W})
        except subprocess.TimeoutExpired: codes.append('timeout'); break
        codes.append(r.returncode)
        if r.returncode!=81: break
    a=open(W+'/answer.txt',encoding='utf-8').read().split('\n') if os.path.exists(W+'/answer.txt') else ['no answer']
    return round(time.time()-t,1),codes,[x for x in a if x and not x.startswith('rounds')]
META='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:xda="http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray"><metadataTypes count="1"><metadataType name="XLDAPR" minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" merge="1" splitFirst="1" rowColShift="1" clearFormats="1" clearComments="1" assign="1" coerce="1" cellMeta="1"/></metadataTypes><futureMetadata name="XLDAPR" count="1"><bk><extLst><ext uri="{bdbb8cdc-fa1e-496e-a857-3c3f30c029c3}"><xda:dynamicArrayProperties fDynamic="1" fCollapsed="0"/></ext></extLst></bk></futureMetadata><cellMetadata count="1"><bk><rc t="1" v="0"/></bk></cellMetadata></metadata>'
def spilling():
    wb=openpyxl.Workbook(); w=wb.active; w.title='Model'
    for i in range(1,10): w[f'A{i}']=i
    w['B1']=6; w['D1']=ArrayFormula('D1:D3','=_xlfn._xlws.FILTER(A1:A9,A1:A9>B1)'); w['D2']=8; w['D3']=9
    w['F1']='=SUM(D1:D9)'; w['F2']='=COUNT(D1:D9)'; w['F3']='=SUM(_xlfn.ANCHORARRAY(D1))'
    o=io.BytesIO(); wb.save(o); z=zipfile.ZipFile(io.BytesIO(o.getvalue())); o=io.BytesIO(); q=zipfile.ZipFile(o,'w',zipfile.ZIP_DEFLATED); saved={'D1':7,'F1':24,'F2':3,'F3':24}
    for n in z.namelist():
        d=z.read(n).decode()
        if n=='xl/worksheets/sheet1.xml':
            d=d.replace('<c r="D1"','<c r="D1" cm="1"')
            for c,v in saved.items(): d=re.sub(rf'(<c r="{c}"[^>]*>.*?</f>)<v\s*/?>(</v>)?',rf'\g<1><v>{v}</v>',d,count=1)
        if n=='[Content_Types].xml': d=d.replace('</Types>','<Override PartName="/xl/metadata.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheetMetadata+xml"/></Types>')
        if n=='xl/_rels/workbook.xml.rels': d=d.replace('</Relationships>','<Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sheetMetadata" Target="metadata.xml"/></Relationships>')
        q.writestr(n,d)
    q.writestr('xl/metadata.xml',META); q.close(); return o.getvalue()
if __name__=='__main__':
    b=book(); ok=lambda r:'right' if r[2]==good else r[2]; before=set(os.listdir('/tmp'))
    for n in ("Müller & Söhne's 年度 50% #1","José García/Local Temp"): r=run(n,b,ask); print(n,'|',r[0],'s',r[1],ok(r),flush=True)
    print('new in /tmp after ordinary runs:',sorted(set(os.listdir('/tmp'))-before))
    d=spilling(); q=['calc']+[f'get\tModel\t{c}' for c in ('F1','F2','F3')]; want=[(24,3,24)]
    for x in (2,8): q+=[f'set\tModel\tB1\tn\t{x}','calc']+[f'get\tModel\t{c}' for c in ('F1','F2','F3')]+['back']; k=[i for i in range(1,10) if i>x]; want.append((sum(k),len(k),sum(k)))
    r=run('spill',d,q); print('list that grows or shrinks, LibreOffice:',r[2],'| right would be',want)
    o=subprocess.run(['/tmp/claude-0/s/702174507038/scratchpad/bin/engine-dev','--recalculate','xlsx','46382'],input=json.dumps([[[["'Model'!B1",x]] for x in (2,8)],[f"'Model'!{c}" for c in ('F1','F2','F3')]]).encode()+b'\n'+d,capture_output=True,timeout=20); print("today's program:",o.stdout.decode()[:700])
