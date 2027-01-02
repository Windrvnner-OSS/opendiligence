"""Isolated experiment on dev. Never merge. Uses real selected-deal grep, synthetic PDFs only."""
import json, os, sys, tempfile, uuid, subprocess
from pathlib import Path

core=Path(__file__).resolve().parent/"packages/core"

root=Path(sys.argv[1])
n=int(sys.argv[2])
pdf=(core/'test/fixtures/pdf/plain.pdf').read_bytes()
for i in range(n):
    directory=root/'Share'/('batch'+str(i//100))
    if i%100==0: directory.mkdir(parents=True,exist_ok=True)
    (directory/(str(i)+'.pdf')).write_bytes(pdf.replace(b'PINEAPPLE',f'CLAIM{i:04}'.encode()))
with tempfile.TemporaryDirectory() as home:
    marker=Path(home)/'installation.json'
    marker.write_text(json.dumps(dict(id=str(uuid.uuid4()),state='setup')))
    env=dict(os.environ,HOME=home,TMPDIR=home,TEMP=home,TMP=home,OPENDILIGENCE_INSTALLATION=str(marker),
             OPENCODE_FLAGS="network_drives",OD_ROOT=sys.argv[3],N=str(n),PY=sys.executable,NAS=str(Path(__file__).resolve()))
    src=(core/'test/diligence/sidecar.ts').read_text(encoding='utf8')
    src=src[:src.index('    const long = "x".repeat(3_000)',src.index('it.live("a search saves'))]
    src=src.replace('directory: AbsolutePath.make(room.path)','directory: AbsolutePath.make(process.env.OD_ROOT!)')
    src=src.replace('const room = await tmpdir()', 'let reads=0; const room = await tmpdir()')
    src=src.replace('if (file.endsWith(".pdf")) documentReads.push', 'if (file.endsWith(".pdf")) reads++; if (file.endsWith(".pdf")) documentReads.push')
    src=src.replace('a search saves the text of text files only on a slow drive, and finds the same in it','NAS comparison')
    fixture=core/'test/diligence/nas.test.ts'
    assert not fixture.exists()
    fixture.write_text(src+Path(__file__).with_suffix('.ts').read_text(encoding='utf8'),encoding='utf8')
    try:
        p=subprocess.run(['bun','test','--preload','./test/diligence/preload.ts','--timeout','1500000','-t','^NAS comparison','./test/diligence/nas.test.ts'],cwd=core,env=env)
        sys.exit(p.returncode)
    finally: fixture.unlink()
