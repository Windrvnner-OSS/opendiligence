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
    yield* pass('initial');yield* pass('unchanged')
    yield* Effect.promise(async()=>{const f=path.join(root,key(1));const bytes=await fs.readFile(f);await fs.writeFile(f,Buffer.concat([bytes,Buffer.from('edited')]))})
    yield* pass('one-edit')
  }),
)
