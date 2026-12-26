# opens every model twice: once keeping Excel's saved results, once calculating everything again
import subprocess,os,sys
D='/tmp/claude-0/s/702174507038/scratchpad/real/'; SO='/tmp/claude-0/s/702174507038/scratchpad/lo/new/opt/libreoffice26.8/program/soffice'; mode,out=sys.argv[1:]
P=f'{D}prof-{out}/user'; os.makedirs(P,exist_ok=True)
open(P+'/registrymodifications.xcu','w').write('<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><item oor:path="/org.openoffice.Office.Calc/Formula/Load"><prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>'+mode+'</value></prop></item><item oor:path="/org.openoffice.Office.Calc/Formula/Load"><prop oor:name="ODFRecalcMode" oor:op="fuse"><value>'+mode+'</value></prop></item></oor:items>')
r=subprocess.run([SO,'--headless','--norestore',f'-env:UserInstallation=file://{D}prof-{out}','--convert-to','xlsx','--outdir',D+out]+sorted(D+'kept/'+f for f in os.listdir(D+'kept')),capture_output=True,text=True,timeout=105); print(out,len(os.listdir(D+out)),'files')
