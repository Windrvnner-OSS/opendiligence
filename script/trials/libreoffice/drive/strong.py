s=open('/tmp/claude-0/s/702174507038/scratchpad/lo/drive/both.py').read()
# the 12 inputs that move the most results, found with ours
s=s.replace("random.seed(7); ch=[(s,a,x*k) for s,a,x in random.sample(ins,min(12,len(ins))) for k in (1.1,.7)][:24]","""
def moves(part):
    r=subprocess.run([OURS,'--recalculate','xlsx','46382'],input=json.dumps([[[[q(s)+'!'+a,x*1.1]] for s,a,x in part],[q(t)+'!'+c for t,c in random.Random(3).sample(cells,min(200,len(cells)))]]).encode()+b'\\n'+data,capture_output=True,timeout=60); d=json.loads(r.stdout)
    if d.get('refused'): return [(0,i) for i in part]
    base={o['cell']:o['saved'] for o in d['outputs']}; return [(sum(isinstance(v,(int,float)) and isinstance(base[k],(int,float)) and abs(v-base[k])>1e-9*max(1,abs(base[k])) for k,v in sc.get('results',{}).items()),i) for sc,i in zip(d['scenarios'],part)]
with cf.ThreadPoolExecutor(2) as p: rank=sorted((m for part in p.map(moves,[ins[i:i+50] for i in range(0,len(ins),50)]) for m in part),key=lambda m:-m[0])
ch=[(s,a,x*k) for _,(s,a,x) in rank[:12] for k in (1.1,.7)]""")
exec(s)
