// Isolated diagnostic only: synthetic fixture, no application changes.
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
const root=process.env.SHARE_ROOT!, delay=Number(process.env.DELAY), n=10000
const pdf=await fs.readFile('packages/core/test/fixtures/pdf/plain.pdf')
const key=(i:number)=>`batch${Math.floor(i/100)}/${i}.pdf`
for(let i=0;i<n;i+=100){await fs.mkdir(path.join(root,`batch${i/100}`),{recursive:true});await Promise.all(Array.from({length:100},(_,j)=>fs.writeFile(path.join(root,key(i+j)),pdf)))}
const sleep=()=>delay?Bun.sleep(delay):Promise.resolve()
function native(){
 const p=Bun.spawnSync(['python','refresh-diagnostic/native.py',root],{maxBuffer:20_000_000})
 if(p.exitCode)throw Error(p.stderr.toString())
 const [pages,dirs]=JSON.parse(p.stdout.toString()); const files=new Map<string,string>()
 for(const [dir,rows] of Object.entries(dirs) as any)for(const [name,isdir,size,mt,ct,ino] of rows){if(!isdir)files.set(path.relative(root,path.join(dir,name)).replaceAll('\\','/'),[size,mt,ct,ino].join(':'))}
 return {pages,dirs:Object.keys(dirs).length,files}
}
async function batch(){let t=performance.now();let s=native();for(let i=0;i<s.pages;i++)await sleep();return {...s,seconds:(performance.now()-t)/1000}}
async function control(){const t=performance.now();const files=new Map<string,string>();let ops=0;let dirs=0;const todo=[root];const all:string[]=[];while(todo.length){const d=todo.pop()!;await sleep();dirs++;const entries=await fs.readdir(d,{withFileTypes:true});for(const ent of entries){if(ent.isDirectory())todo.push(path.join(d,ent.name));else all.push(path.relative(root,path.join(d,ent.name)).replaceAll('\\','/'))}}
 let next=0;await Promise.all(Array.from({length:32},async()=>{while(next<all.length){const name=all[next++];await sleep();const s=await fs.lstat(path.join(root,name),{bigint:true});ops++;files.set(name,[s.size,s.mtimeNs,s.ctimeNs,s.ino].join(':'))}}));return {files,ops,dirs,seconds:(performance.now()-t)/1000}}
function compare(a:Map<string,string>,b:Map<string,string>){return {added:[...b.keys()].filter(x=>!a.has(x)).sort(),removed:[...a.keys()].filter(x=>!b.has(x)).sort(),changed:[...b.keys()].filter(x=>a.has(x)&&a.get(x)!==b.get(x)).sort()}}
function out(label:string,s:any){console.log('SNAPSHOT',JSON.stringify({label,delay,seconds:s.seconds,pages:s.pages,dirs:s.dirs,ops:s.ops,files:s.files.size}))}
const a=await batch();out('seed',a);if(a.files.size!==n)throw Error('wrong seed count')
const c=await control();out('control-unchanged',c);const discrepancy=compare(a.files,c.files);console.log('STAMP PARITY',JSON.stringify({added:discrepancy.added.length,removed:discrepancy.removed.length,changed:discrepancy.changed.length,sample:discrepancy.changed.slice(0,3).map(x=>[x,a.files.get(x),c.files.get(x)])}));if(discrepancy.added.length||discrepancy.removed.length||discrepancy.changed.length)throw Error('stamp parity failure')
const b=await batch();out('batch-unchanged',b);const unchanged=compare(a.files,b.files);console.log('DELTA unchanged',JSON.stringify(unchanged));if(Object.values(unchanged).some(x=>x.length))throw Error('unexpected delta')
await fs.writeFile(path.join(root,key(1)),Buffer.concat([pdf,Buffer.from('edited')]))
await fs.unlink(path.join(root,key(2)))
await fs.rename(path.join(root,key(3)),path.join(root,'batch0/renamed.pdf'))
await fs.writeFile(path.join(root,'batch0/created.pdf'),pdf)
const d=await batch();out('batch-sparse',d);const delta=compare(b.files,d.files);console.log('DELTA sparse',JSON.stringify(delta));const expected={added:['batch0/created.pdf','batch0/renamed.pdf'],removed:['batch0/2.pdf','batch0/3.pdf'],changed:['batch0/1.pdf']};if(JSON.stringify(delta)!==JSON.stringify(expected))throw Error('wrong sparse delta')
const e=await control();out('control-sparse',e);const parity=compare(d.files,e.files);console.log('SPARSE PARITY',JSON.stringify({added:parity.added.length,removed:parity.removed.length,changed:parity.changed.length}));if(Object.values(parity).some(x=>x.length))throw Error('sparse parity failure')
