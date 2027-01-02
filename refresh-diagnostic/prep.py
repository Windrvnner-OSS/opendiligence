import json,os,sys,tempfile,uuid,subprocess
from pathlib import Path
core=Path('packages/core').resolve()
root=Path(sys.argv[1]); n=10000
pdf=(core/'test/fixtures/pdf/plain.pdf').read_bytes()
for i in range(n):
 d=root/'Share'/('batch'+str(i//100)); d.mkdir(parents=True,exist_ok=True)
 (d/(str(i)+'.pdf')).write_bytes(pdf.replace(b'PINEAPPLE',f'CLAIM{i:04}'.encode()))
with tempfile.TemporaryDirectory() as home:
 marker=Path(home)/'installation.json'; marker.write_text(json.dumps(dict(id=str(uuid.uuid4()),state='setup')))
 env=dict(os.environ,HOME=home,TMPDIR=home,TEMP=home,TMP=home,OPENDILIGENCE_INSTALLATION=str(marker),OPENCODE_FLAGS='network_drives',OD_ROOT=sys.argv[2],N=str(n), NAS=str(Path('refresh-diagnostic/native.py').resolve()), PY=sys.executable)
 src=(core/'test/diligence/sidecar.ts').read_text(encoding='utf8')
 src=src[:src.index('    const long = "x".repeat(3_000)',src.index('it.live("a search saves'))]
 src='import { AppProcess } from "@opencode/util/process"\nimport { ReadAhead } from "@opencode/core/diligence/read-ahead"\n'+src
 src=src.replace('      Agent.node,','      AppProcess.node,\n      Agent.node,')
 src=src.replace('directory: AbsolutePath.make(room.path)','directory: AbsolutePath.make(process.env.OD_ROOT!)')
 src=src.replace('a search saves the text of text files only on a slow drive, and finds the same in it','Refresh comparison')
 fixture=core/'test/diligence/refresh-probe.test.ts'; assert not fixture.exists()
 fixture.write_text(src+Path('refresh-diagnostic/prep.ts').read_text(encoding='utf8'),encoding='utf8')
 try:
  p=subprocess.run(['bun','test','--preload','./test/diligence/preload.ts','--timeout','1800000','-t','^Refresh comparison','./test/diligence/refresh-probe.test.ts'],cwd=core,env=env)
  sys.exit(p.returncode)
 finally: fixture.unlink()
