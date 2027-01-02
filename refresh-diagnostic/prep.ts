    const n=Number(process.env.N), delay=Number(process.env.DELAY)
    const key=(i:number)=>`batch${Math.floor(i/100)}/${i}.pdf`
    const root=path.join(location.directory,'Share')
    const inRoot=(x:any)=>typeof x==='string'&&(x===root||x.startsWith(root+path.sep))
    let counts:Record<string,number>={},started=0
    function reset(){counts={};started=performance.now();documentReads.length=0}
    function output(label:string){console.log('PREP',JSON.stringify({label,n,delay,seconds:(performance.now()-started)/1000,counts,documentReads:documentReads.length,uniqueReads:new Set(documentReads).size,stored:savedFiles(global.data).length,phase:ReadAhead.snapshots().find(e=>e.projectID===project.id)}))}
    for(const method of ['lstat','realpath','readdir','stat','open','readFile']){
      const orig=fs[method]
      fs[method]=async(...args:any[])=>{if(inRoot(args[0])){counts[method]=(counts[method]||0)+1;if(delay)await Bun.sleep(delay)}return orig(...args)}
    }
    const pass=Effect.fnUntraced(function*(label:string){
      reset(); let last=ReadAhead.snapshots().find(e=>e.projectID===project.id)?.sequence??0
      yield* projects.update({projectID:project.id,selection:{folders:['Share'],files:[]}})
      yield* Effect.promise(async()=>{while(performance.now()-started<1200000){const status=ReadAhead.snapshots().find(e=>e.projectID===project.id);if(status&&status.sequence>last){if(status.phase==='finished')return;last=status.sequence}await Bun.sleep(10)}throw Error('preparation timeout')})
      output(label);expect(savedFiles(global.data).length).toBe(n)
      if(label==='unchanged')expect(documentReads.length).toBe(0)
    })
    const proc=yield* AppProcess.Service
    const store=yield* SavedText.Service
    const access=yield* FileAccess.Service
    const db=(yield* Database.Service).db
    const scan=()=>{
      const p=Bun.spawnSync([process.env.PY!,process.env.NAS!,root,String(delay)],{maxBuffer:20000000})
      if(p.exitCode)throw Error(p.stderr.toString())
      const [pages,folders]=JSON.parse(p.stdout.toString());const files=new Map<string,string>()
      for(const [dir,rows] of Object.entries(folders) as any) for(const [name,isdir,size,mt,ct,ino] of rows)
        if(!isdir)files.set(path.relative(root,path.join(dir,name)).replaceAll('\\','/'),[size,mt,ct,ino].join(':'))
      return {files,pages}
    }
    const changes=(a:Map<string,string>,b:Map<string,string>)=>({added:[...b.keys()].filter(x=>!a.has(x)).sort(),removed:[...a.keys()].filter(x=>!b.has(x)).sort(),changed:[...b.keys()].filter(x=>a.has(x)&&a.get(x)!==b.get(x)).sort()})
    const mutate=(offset:number,marker:string)=>Effect.promise(async()=>{
      const old=await fs.readFile(path.join(root,key(offset)))
      await fs.writeFile(path.join(root,key(offset)),Buffer.from(old.toString('latin1').replace(`CLAIM${String(offset).padStart(4,'0')}`,marker),'latin1'))
      await fs.unlink(path.join(root,key(offset+1)))
      await fs.rename(path.join(root,key(offset+2)),path.join(root,`batch0/renamed${offset}.pdf`))
      const bytes=await fs.readFile(path.join(root,key(offset+3)))
      await fs.writeFile(path.join(root,`batch0/created${offset}.pdf`),Buffer.from(bytes.toString('latin1').replace(`CLAIM${String(offset+3).padStart(4,'0')}`,marker),'latin1'))
    })
    const storedContent=Effect.fnUntraced(function*(marker:string,relative:string[]){
      const rows=savedFiles(global.data)
      for(const name of relative){
        const file=path.join(root,name), row=rows.find(r=>r.file===file)
        expect(row).toBeDefined()
        const stat=yield* Effect.promise(()=>fs.lstat(file,{bigint:true}))
        expect(row!.stamp.endsWith([stat.size,stat.mtimeNs,stat.ctimeNs,stat.ino].join(':'))).toBeTrue()
        const value=yield* store.get(file,[row!.stamp])
        expect(value?.values.toString()).toContain(marker)
      }
      console.log('STORED CONTENT',JSON.stringify({marker,files:relative.length}))
    })
    const verify=Effect.fnUntraced(function*(marker:string,expected:string[]){
      const lead=yield* sessions.create({location});const selected=yield* context.select(lead.id)
      const result=yield* selected.tools.execute({...toolIdentity,sessionID:lead.id,progress:()=>Effect.void,call:{type:'tool-call',name:'grep',id:marker,input:{pattern:marker}}})
      const actual=result.output.map(item=>item.entry.path.replaceAll('\\','/')).sort()
      console.log('VERIFY',JSON.stringify({marker,actual,expected}));expect(actual).toEqual(expected.sort());expect(!!result.warning).toBeFalse()
    })
    yield* pass('initial')
    const seed=scan(); expect(seed.files.size).toBe(n)
    reset();const same=scan();const sameDelta=changes(seed.files,same.files);output('candidate-unchanged');console.log('CANDIDATE',JSON.stringify({label:'unchanged',pages:same.pages,...sameDelta}));expect(Object.values(sameDelta).every(x=>x.length===0)).toBeTrue();expect(documentReads.length).toBe(0)
    yield* pass('unchanged')
    yield* mutate(10,'EDITBASE1')
    yield* pass('baseline-sparse')
    yield* storedContent('EDITBASE1',['batch0/10.pdf','batch0/created10.pdf'])
    yield* verify('EDITBASE1',['Share/batch0/10.pdf','Share/batch0/created10.pdf'])
    const before=scan()
    yield* mutate(20,'EDITCAND1')
    reset()
    const after=scan();const delta=changes(before.files,after.files)
    console.log('CANDIDATE',JSON.stringify({label:'sparse-discovery',seconds:(performance.now()-started)/1000,pages:after.pages,...delta}))
    expect(delta).toEqual({added:['batch0/created20.pdf','batch0/renamed20.pdf'],removed:['batch0/21.pdf','batch0/22.pdf'],changed:['batch0/20.pdf']})
    yield* store.removeFiles(project.id,(files)=>Effect.succeed(files.filter(f=>delta.removed.some(x=>f===path.join(root,x)))))
    const scope=yield* Diligence.current(db,project.id,location.project.directory)
    for(const file of [...delta.added,...delta.changed]){
      const relative='Share/'+file
      const absolute=yield* Effect.promise(()=>Diligence.resolveRead(scope,relative,'file'))
      const source=yield* access.resolve({path:absolute})
      const ok=yield* Documents.save(proc,source.environment.files,source.absolute,relative,{store,deal:project.id,removals:store.removals(project.id)})
      expect(ok).toBeTrue()
    }
    output('candidate-sparse-complete')
    const rows=savedFiles(global.data);expect(rows.length).toBe(n)
    for(const x of delta.removed)expect(rows.some(row=>row.file===path.join(root,x))).toBeFalse()
    for(const x of [...delta.added,...delta.changed])expect(rows.some(row=>row.file===path.join(root,x))).toBeTrue()
    expect(new Set(documentReads).size).toBe(3)
    yield* storedContent('EDITCAND1',['batch0/20.pdf','batch0/created20.pdf'])
    yield* verify('EDITCAND1',['Share/batch0/20.pdf','Share/batch0/created20.pdf'])
  }),
)
