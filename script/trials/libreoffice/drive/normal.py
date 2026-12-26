exec(open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/try2.py').read().split("\nif __name__=='__main__':")[0]); ready()
import zipfile,io
def excel_settings(b):
    z=zipfile.ZipFile(io.BytesIO(b)); o=io.BytesIO(); w=zipfile.ZipFile(o,'w',zipfile.ZIP_DEFLATED)
    for i in z.namelist():
        d=z.read(i)
        if i=='xl/workbook.xml': d,n=re.subn(rb'<calcPr[^>]*/>',b'<calcPr calcId="191029" iterate="1"/>',d); assert n==1
        w.writestr(i,d)
    w.close(); return o.getvalue()
for months,rows,ledger,prices,k in ((60,10,300,50,25),(120,50,5000,2000,25)):
    b,n,_=model(months,rows,ledger,prices); b=excel_settings(b); rates=[0.02+i/100 for i in range(k)]; lines=['calc','get\tOut\tA1']
    for r in rates: lines+=[f'set\tInputs\tB1\tn\t{r}','calc','get\tOut\tA1','get\tOut\tA2','back']
    s,a,mem=drive(b,lines,limit=80); want=[model(months,rows,ledger,prices)[2][0]]+[w for r in rates for w in model(months,rows,ledger,prices,rate=r)[2]]
    got=[float(x.split('\t')[1]) if x.startswith('number') else x for x in a if x and x!='done']; off=max([abs(g-w)/abs(w) for g,w in zip(got,want) if isinstance(g,float)] or [9])
    print(f'{n} formulas, Excel normal circular settings, interest 2% to 26%: {s:.1f} s, {sum(isinstance(g,float) and abs(g-w)<=1e-6*abs(w) for g,w in zip(got,want))} of {len(want)} right, largest difference {off:.1e}, ends {a[-2]!r}',flush=True)
