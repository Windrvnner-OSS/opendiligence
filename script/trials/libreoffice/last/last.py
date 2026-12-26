import os,sys,re,io,json,time,shutil,subprocess,zipfile,openpyxl
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote
from xml.sax.saxutils import escape
from openpyxl.worksheet.formula import ArrayFormula
R='/tmp/claude-0/s/702174507038/scratchpad/lo/'; L=R+'last/'; OFF=L+'office'
if not os.path.exists(OFF):
    subprocess.run(['cp','-al',R+'small',OFF],check=True)
B=OFF+'/share/basic/OpenDiligence'; shutil.rmtree(B,ignore_errors=True); os.makedirs(B)
bas=open(R+'standin/Standin.bas').read()
bas=bas.replace("Sub Run(folder As String)","Sub Run(folder As String, ext As String)\n  Dim files, reader, writer").replace('"/model.xlsx"','"/model." & ext').replace("Dim doc, cell,","Dim doc, cell, grid,")
bas=bas.replace('  Open folder & "/answer.txt" For Output As #2\n','''  files = createUnoService("com.sun.star.ucb.SimpleFileAccess")
  writer = createUnoService("com.sun.star.io.TextOutputStream") : writer.setEncoding("UTF-8")
  writer.setOutputStream(files.openFileWrite(ConvertToURL(folder & "/answer.txt")))
''').replace('  Open folder & "/request.txt" For Input As #1\n','''  reader = createUnoService("com.sun.star.io.TextInputStream") : reader.setEncoding("UTF-8")
  reader.setInputStream(files.openFileRead(ConvertToURL(folder & "/request.txt")))
''').replace('Do While Not Eof(1)','Do While Not reader.isEOF()').replace('Line Input #1, line','line = reader.readLine()').replace("  Close\n","  writer.closeOutput()\n").replace("load(3) As New","load(4) As New").replace("  On Error GoTo Failed\n",'  load(4).Name = "AsTemplate" : load(4).Value = False\n  On Error GoTo Failed\n')
bas=re.sub(r'Print #2, (.*)$',r'writer.writeString(\1 & Chr(10))',bas,flags=re.M)
MOD='<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE script:module PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "module.dtd">\n<script:module xmlns:script="http://openoffice.org/2000/script" script:name="Calculate" script:language="StarBasic">'
open(B+'/Calculate.xba','w',encoding='utf-8').write(MOD+escape(bas)+'</script:module>')
LIB='<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE library:library PUBLIC "-//OpenOffice.org//DTD OfficeDocument 1.0//EN" "library.dtd">\n<library:library xmlns:library="http://openoffice.org/2000/library" library:name="OpenDiligence" library:readonly="true" library:passwordprotected="false">%s</library:library>'
open(B+'/script.xlb','w').write(LIB%'\n <library:element library:name="Calculate"/>\n'); open(B+'/dialog.xlb','w').write(LIB%'')
for k in ('script','dialog'):
    p=f'{OFF}/share/basic/{k}.xlc'; x=open(p).read()
    if 'OpenDiligence' not in x:
        os.remove(p); open(p,'w').write(x.replace('</library:libraries>',f' <library:library library:name="OpenDiligence" xlink:href="$(INST)/share/basic/OpenDiligence/{k}.xlb/" xlink:type="simple" library:link="true" library:readonly="false"/>\n</library:libraries>'))
def item(path,name,v): return f'<item oor:path="/org.openoffice.{path}"><prop oor:name="{name}" oor:op="fuse"><value>{v}</value></prop></item>'
XCU='<?xml version="1.0" encoding="UTF-8"?>\n<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'+''.join([item('Office.Common/Security/Scripting','MacroSecurityLevel',3),item('Office.Common/Security/Scripting','DisableActiveContent','true'),item('Office.Common/Security/Scripting','BlockUntrustedRefererLinks','true'),item('Office.Common/Security/Scripting','DisablePythonRuntime','true'),item('Office.Common/Security/Scripting','DisableOLEAutomation','true'),item('Office.Calc/Formula/Load','OOXMLRecalcMode',0),item('Inet/Settings','ooInetProxyType',2),item('Inet/Settings','ooInetHTTPProxyName','127.0.0.1'),item('Inet/Settings','ooInetHTTPProxyPort',9),item('Inet/Settings','ooInetHTTPSProxyName','127.0.0.1'),item('Inet/Settings','ooInetHTTPSProxyPort',9)])+'</oor:items>'
def run(name,data,lines,ext='xlsx',limit=25):
    W=L+'jobs/'+name; shutil.rmtree(W,ignore_errors=True); os.makedirs(W+'/tmp'); os.makedirs(W+'/profile/user')
    open(W+'/profile/user/registrymodifications.xcu','w').write(XCU); open(f'{W}/model.{ext}','wb').write(data); open(W+'/request.txt','w',encoding='utf-8').write('\n'.join(lines)+'\n')
    t=time.time(); codes=[]
    for _ in range(3):
        try: r=subprocess.run([OFF+'/program/soffice.bin','--headless','--norestore','--nologo','--nodefault','-env:UserInstallation=file://'+quote(W+'/profile'),f'macro:///OpenDiligence.Calculate.Run("{W}","{ext}")'],capture_output=True,text=True,timeout=limit,env={'TMPDIR':W+'/tmp','HOME':W})
        except subprocess.TimeoutExpired: codes.append('timeout'); break
        codes.append(r.returncode)
        if r.returncode!=81: break
    a=open(W+'/answer.txt',encoding='utf-8').read().split('\n') if os.path.exists(W+'/answer.txt') else ['no answer']
    return round(time.time()-t,1),codes,[x for x in a if x and not x.startswith('rounds')]
def book(tpl=False):
    wb=openpyxl.Workbook(); w=wb.active; w.title='Model'; w['A1']=2; w['A2']='=A1*21'; w['A3']='=A2&" ok"'; wb.template=tpl; o=io.BytesIO(); wb.save(o); return o.getvalue()
def retyped(data,old,new):
    z=zipfile.ZipFile(io.BytesIO(data)); o=io.BytesIO(); q=zipfile.ZipFile(o,'w',zipfile.ZIP_DEFLATED)
    for n in z.namelist(): q.writestr(n,z.read(n).replace(old,new) if n=='[Content_Types].xml' else z.read(n))
    q.close(); return o.getvalue()
ask=['calc','get\tModel\tA2','get\tModel\tA3','set\tModel\tA1\tn\t5','calc','get\tModel\tA2','back','calc','get\tModel\tA2']; good=['number\t42','text\t42 ok','number\t105','number\t42','done']
if __name__=='__main__':
    b=book(); ok=lambda r:'right' if r[2]==good else r[2]
    r=run('plain',b,ask); print('fresh profile:',r[0],'s, exit',r[1],ok(r),flush=True)
    r=run("Müller & Söhne's 年度 50% #1",b,ask); print('spaces, accents, signs in the folder:',r[0],'s',r[1],ok(r),flush=True)
    main=b'spreadsheetml.sheet.main+xml'
    kinds={'xlsm':retyped(b,b'application/vnd.openxmlformats-officedocument.'+main,b'application/vnd.ms-excel.sheet.macroEnabled.main+xml'),'xltx':book(True),'xltm':retyped(b,b'application/vnd.openxmlformats-officedocument.'+main,b'application/vnd.ms-excel.template.macroEnabled.main+xml')}
    for e,d in kinds.items(): r=run(e,d,ask,e); print(e,r[0],'s',r[1],ok(r),flush=True)
    t=time.time()
    with ThreadPoolExecutor(4) as pool: rs=list(pool.map(lambda i:run(f'at once {i}',b,ask),range(4)))
    print('4 at once:',round(time.time()-t,1),'s',[ok(r) for r in rs],[r[1] for r in rs],flush=True)
    print('left outside its own folder:',[x for x in os.listdir('/tmp') if x.startswith(('lu','OSL','.OSL'))])
