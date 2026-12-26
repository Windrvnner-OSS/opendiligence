import openpyxl,os,warnings,collections,zipfile,re,concurrent.futures as cf; warnings.simplefilter('ignore')
D='/tmp/claude-0/s/702174507038/scratchpad/real/'
import datetime
def plain(v): return (v-datetime.datetime(1899,12,30)).total_seconds()/86400 if isinstance(v,datetime.datetime) else v
def same(a,b):
    a,b=plain(a),plain(b)
    num=lambda v:isinstance(v,(int,float)) and not isinstance(v,bool)
    if num(a) and num(b): return abs(a-b)<=1e-6*max(1e-3,abs(a),abs(b))
    return (a in (None,'') and b in (None,'')) or a==b
def one(n):
    try:
        f=openpyxl.load_workbook(D+'new/'+n); k=openpyxl.load_workbook(D+'kept/'+n,data_only=True); g=openpyxl.load_workbook(D+'new/'+n,data_only=True)
    except Exception as e: return n,0,[],False,str(e)[:80]
    it='iterate="true"' in (w:=zipfile.ZipFile(D+'new/'+n).read('xl/workbook.xml').decode()) or 'iterate="1"' in w; off=[]; c=0
    for ws in f.worksheets:
        for r in ws.iter_rows():
            for x in r:
                if x.data_type!='f': continue
                c+=1; a,b=k[ws.title][x.coordinate].value,g[ws.title][x.coordinate].value
                if not same(a,b): off.append((ws.title,x.coordinate,str(getattr(x.value,'text',x.value))[:90],a,b))
    return n,c,off,it,''
if __name__=='__main__':
    with cf.ProcessPoolExecutor(4) as p: rs=list(p.map(one,sorted(os.listdir(D+'new'))))
    tot=sum(r[1] for r in rs); bad=sum(len(r[2]) for r in rs); print(len(rs),'models,',tot,'formulas,',tot-bad,'the same as Excel saved;',sum(r[3] for r in rs),'models with circular calculation on')
    for n,c,off,it,e in sorted(rs,key=lambda r:-len(r[2])):
        if e: print(n,'not read:',e)
        elif off: print(f'  {n}{" (circular on)" if it else ""}: {len(off)} of {c} differ'); [print('       ',o) for o in off[:3]]
