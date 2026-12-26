# copies the start-up check out of the app's own file, unchanged, so that the test runs the real code
import re,sys
s=open(sys.argv[1]).read(); out=['#![allow(dead_code)]','#[allow(unused_imports)] use std::{io::Read, path::Path, process::{Command, Stdio}, sync::mpsc, time::Duration};']
out+=[m.group(0) for m in re.finditer(r'^(?:pub\(super\) )?const (?:RUN_TIMEOUT|ERR_\w+|CREDENTIAL_STORE_EXIT)\b.*?;$',s,re.S|re.M)]
fns={}
for name in ('run','run_version'):
    m=re.search(rf'^fn {name}\(.*?^}}$',s,re.S|re.M)
    if m: fns[name]=m.group(0); out.append(m.group(0))
limited='limit: Option<Duration>' in fns['run']
out.append('pub fn version(p: &Path) -> Result<String, String> { %s }'%('run_version(p)' if 'run_version' in fns else 'run(p, &["--version"]%s)'%(', Some(RUN_TIMEOUT)' if limited else '')))
out.append('pub fn installation(p: &Path) -> Result<String, String> { run(p, &["--installation"]%s) }'%(', None' if limited else ''))
open('src/cli.rs','w').write('\n'.join(out)+'\n')
