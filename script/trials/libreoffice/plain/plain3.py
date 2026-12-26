# the way the app would run it: the trimmed copy, started directly, empty environment, UTF-8 in and out
exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try2.py').read().split("\nif __name__=='__main__':")[0])
import openpyxl; from xml.sax.saxutils import escape
P='/tmp/claude-0/s/702174507038/scratchpad/lo/plain/'; BIN='/tmp/claude-0/s/702174507038/scratchpad/lo/small/program/soffice.bin'
bas=open(D+'Scenarios.bas').read()
bas=bas.replace("Dim doc, cell,","Dim files, reader, writer\n  Dim doc, cell,")
bas=bas.replace('  Open folder & "/answer.txt" For Output As #2\n','''  files = createUnoService("com.sun.star.ucb.SimpleFileAccess")
  writer = createUnoService("com.sun.star.io.TextOutputStream") : writer.setEncoding("UTF-8")
  writer.setOutputStream(files.openFileWrite(ConvertToURL(folder & "/answer.txt")))
''').replace('  Open folder & "/request.txt" For Input As #1\n','''  reader = createUnoService("com.sun.star.io.TextInputStream") : reader.setEncoding("UTF-8")
  reader.setInputStream(files.openFileRead(ConvertToURL(folder & "/request.txt")))
''').replace('Do While Not Eof(1)','Do While Not reader.isEOF()').replace('Line Input #1, line','line = reader.readLine()').replace("  Close\n","  writer.closeOutput()\n")
bas=re.sub(r'Print #2, (.*)$',r'writer.writeString(\1 & Chr(10))',bas,flags=re.M)
W=P+'run'; shutil.rmtree(W,ignore_errors=True); os.makedirs(W+'/tmp'); shutil.copytree(D+'template',W+'/profile'); p=W+'/profile/user/basic/Standard/Scenarios.xba'; x=open(p).read(); open(p,'w').write(x[:x.index('script:language')]+'script:language="StarBasic">'+escape(bas)+'</script:module>')
wb=openpyxl.Workbook(); w=wb.active; w.title="Übersicht 年度's"; w['A1']='Müller & Söhne – 100 €'; w['A2']='=A1&" geprüft ✓"'; w['A3']=2.5; w['A4']='=A3*4'; wb.save(W+'/model.xlsx')
s=w.title; open(W+'/request.txt','w',encoding='utf-8').write('\n'.join(['calc',f'get\t{s}\tA2',f'get\t{s}\tA4',f'set\t{s}\tA1\tt\tNeu: Größe 大',f'set\t{s}\tA3\tn\t5','calc',f'get\t{s}\tA2',f'get\t{s}\tA4','back','calc',f'get\t{s}\tA2'])+'\n')
t=time.time(); codes=[]
for _ in range(3):
    r=subprocess.run([BIN,'--headless','--norestore','--nologo','--nodefault',f'-env:UserInstallation=file://{W}/profile',f'macro:///Standard.Scenarios.Run("{W}")'],capture_output=True,text=True,timeout=20,env={'TMPDIR':W+'/tmp','HOME':W})
    codes.append(r.returncode)
    if r.returncode!=81: break
print('exit codes',codes)
print(f'{time.time()-t:.1f} s, exit {r.returncode}',r.stderr[:200]); print(open(W+'/answer.txt',encoding='utf-8').read() if os.path.exists(W+'/answer.txt') else 'no answer')
print('left behind outside its own folder:',subprocess.run(['find','/tmp','-maxdepth','1','-newer',W+'/request.txt'],capture_output=True,text=True).stdout.split())
