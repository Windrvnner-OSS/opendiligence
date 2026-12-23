# same trace, both parsers: strip what -yy adds for the old one
import sys,re,json,importlib.util,tempfile
from pathlib import Path
def load(n,p):
    m=importlib.util.spec_from_file_location(n,p); x=importlib.util.module_from_spec(m); m.loader.exec_module(x); return x
old,new=load("o",sys.argv[1]),load("n",sys.argv[2]); t=Path(sys.argv[3]).read_text(errors="replace")
def run(m,text):
    with tempfile.TemporaryDirectory() as d:
        (Path(d)/"strace-a.txt").write_text(text); return m.linux_events(Path(d))
a=run(old,re.sub(r"(?<=[ (]\d)(\d*)<[A-Za-z][^ ]*?\]>",r"\1",t)); b=run(new,t)
for x in b: print(json.dumps(x))
print("SAME" if a==b else "DIFFERENT"); 
if a!=b:
    for x in a: print("old",json.dumps(x))
sys.exit(a!=b)
