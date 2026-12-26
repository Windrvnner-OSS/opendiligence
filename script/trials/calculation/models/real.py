import openpyxl,subprocess,os,json,re,time,sys,zipfile,io,collections
D='/tmp/claude-0/s/702174507038/scratchpad/real/'; SO='/tmp/claude-0/s/702174507038/scratchpad/lo/new/opt/libreoffice26.8/program/soffice'; OURS='/tmp/claude-0/s/702174507038/scratchpad/bin/engine-dev'
P=D+'profile/user'; os.makedirs(P,exist_ok=True); os.makedirs(D+'out',exist_ok=True)
open(P+'/registrymodifications.xcu','w').write('<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><item oor:path="/org.openoffice.Office.Calc/Formula/Load"><prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>0</value></prop></item></oor:items>')
def libre(p):
    t=time.time(); subprocess.run([SO,'--headless','--norestore',f'-env:UserInstallation=file://{D}profile','--convert-to','xlsx','--outdir',D+'out',p],capture_output=True,timeout=55); return time.time()-t
# does it really recalculate? a sheet whose saved results are all wrong
wb=openpyxl.Workbook(); wb.active['A1']=2; wb.active['A2']='=A1*21'; wb.save(D+'wrong.xlsx'); z=zipfile.ZipFile(D+'wrong.xlsx'); o=zipfile.ZipFile(D+'wrong2.xlsx','w')
for i in z.namelist(): o.writestr(i,z.read(i).replace(b'<v></v>',b'<v>7</v>').replace(b'<v />',b'<v>7</v>').replace(b'<v/>',b'<v>7</v>'))
o.close(); libre(D+'wrong2.xlsx'); print('recalculates on opening:',openpyxl.load_workbook(D+'wrong2.xlsx',data_only=True).active['A2'].value,'->',openpyxl.load_workbook(D+'out/wrong2.xlsx',data_only=True).active['A2'].value)
def same(a,b):
    num=lambda v:isinstance(v,(int,float)) and not isinstance(v,bool)
    if num(a) and num(b): return abs(a-b)<=1e-6*max(1,abs(a),abs(b))
    return (a in (None,'') and b in (None,'')) or a==b
tot=collections.Counter()
for n in sorted(os.listdir(D+'files')):
    p=D+'files/'+n; f=openpyxl.load_workbook(p); v=openpyxl.load_workbook(p,data_only=True); s=libre(p); g=openpyxl.load_workbook(D+'out/'+n,data_only=True)
    cells=[(ws.title,c.coordinate,c.value) for ws in f.worksheets for r in ws.iter_rows() for c in r if c.data_type=='f']; off=[]
    for sh,at,fx in cells:
        a,b=v[sh][at].value,g[sh][at].value if sh in g.sheetnames else None
        if not same(a,b): off.append((sh,at,getattr(fx,'text',fx),a,b))
    tot['n']+=len(cells); tot['ok']+=len(cells)-len(off); print(f'{n}: LibreOffice {s:.1f} s, {len(cells)-len(off)} of {len(cells)} the same as Excel')
    for x in off[:6]: print('     ',x[0][:18],x[1],str(x[2])[:70],'| Excel',x[3],'| LibreOffice',x[4])
    num=next((ws.title,c.coordinate,c.value) for ws in f.worksheets for r in ws.iter_rows() for c in r if c.data_type=='n' and isinstance(c.value,(int,float)) and not isinstance(c.value,bool))
    q=json.dumps([[[[f"'{num[0]}'!{num[1]}",num[2]]]],[f"'{cells[0][0]}'!{cells[0][1]}"]]).encode()+b'\n'; t=time.time(); r=subprocess.run([OURS,'--recalculate','xlsx','46382'],input=q+open(p,'rb').read(),capture_output=True,timeout=55); d=json.loads(r.stdout or b'{}')
    print(f'      ours {time.time()-t:.1f} s:',d.get('refused') or f"{d['formulas']} formulas, {d['different']['count']} different, {d['notCalculated']['count']} not calculated", [c for c in d.get('different',{}).get('cells',[])][:2])
print('all:',tot['ok'],'of',tot['n'])
