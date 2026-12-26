exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try2.py').read().split("\nif __name__=='__main__':")[0])
import openpyxl,io
# lists that rise, with the empty cells in different places; every other function should not care about them
lists={'none empty':[0,10,20,30,40],'end empty':[0,10,20,30,40,None,None],'start empty':[None,None,0,10,20,30,40],'middle empty':[0,10,None,20,30,40],'no zero, end empty':[10,20,30,40,None,None],'below zero, end empty':[-30,-20,-10,-5,None,None]}
fx={'XLOOKUP next smaller':'_xlfn.XLOOKUP($A$1,{r},{v},,-1)','XLOOKUP next larger':'_xlfn.XLOOKUP($A$1,{r},{v},,1)','XLOOKUP exact':'_xlfn.XLOOKUP($A$1,{r},{v},"none")','XMATCH next smaller':'_xlfn.XMATCH($A$1,{r},-1)','XMATCH next larger':'_xlfn.XMATCH($A$1,{r},1)','XLOOKUP smaller, sorted search':'_xlfn.XLOOKUP($A$1,{r},{v},,-1,2)','VLOOKUP approximate':'VLOOKUP($A$1,{t},2,TRUE)','LOOKUP':'LOOKUP($A$1,{r},{v})','INDEX/MATCH 1':'INDEX({v},MATCH($A$1,{r},1))'}
wb=openpyxl.Workbook(); ws=wb.active; ws.title='S'; ws['A1']=25; at={}
for i,(n,l) in enumerate(lists.items()):
    k,v=(openpyxl.utils.get_column_letter(3+2*i+j) for j in (0,1)); e=len(l)
    for r,x in enumerate(l,1):
        if x is not None: ws[f'{k}{r}']=x; ws[f'{v}{r}']=1000+x
    for j,(f,t) in enumerate(fx.items()): at[n,f]=f'{k}{20+j}'; ws[at[n,f]]='='+t.format(r=f'${k}$1:${k}${e}',v=f'${v}$1:${v}${e}',t=f'${k}$1:${v}${e}')
o=io.BytesIO(); wb.save(o); keys=[25,20,45,-7,0.5]; lines=[]
for q in keys: lines+=[f'set\tS\tA1\tn\t{q}','calc']+[f'get\tS\t{c}' for c in at.values()]+['back']
s,a,_=drive(o.getvalue(),lines); got=iter(a)
import collections; bad=collections.defaultdict(list); n=0
for q in keys:
    for (l,f) in at:
        g=next(got).split('\t'); g=float(g[1]) if g[0]=='number' else g[1]; L=[(i+1,x) for i,x in enumerate(lists[l]) if x is not None]
        lo=[p for p in L if p[1]<=q]; hi=[p for p in L if p[1]>=q]; p=max(lo,key=lambda p:p[1]) if lo else None
        if 'larger' in f: p=min(hi,key=lambda p:p[1]) if hi else None
        if f=='XLOOKUP exact': p=next((p for p in L if p[1]==q),None)
        w=('none' if f=='XLOOKUP exact' else '#N/A') if p is None else p[0] if 'XMATCH' in f else 1000+p[1]; n+=1
        if g!=w: bad[f,l].append((q,w,g))
print(n,'results,',sum(map(len,bad.values())),'different from Excel rules'); [print('  ',k,'(key, expected, got)',v) for k,v in bad.items()]
