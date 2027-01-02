    const n = Number(process.env.N)
    const key=(i:number)=>"batch"+Math.floor(i/100)+"/"+i+".pdf"
    const root=path.join(location.directory,"Share")
    console.log("NAS setup",root,n,process.env.DELAY)
    const original={...fs}
    const wait=Number(process.env.DELAY||0)
    let mode="seed"
    let lag=0
    let count:any={}
    const tick=(name:string)=>{count[name]=(count[name]||0)+1}
    // Interpose only in this child process. No changes to Core or to the local text store.
    const stamps=new Map(), listed=new Map(), dirs=new Map()
    const stamp=(s:any)=>[s.size,s.mtimeNs,s.ctimeNs,s.ino].join(":")
    const inShare=(p:string)=>typeof p==="string" && (p===root||p.startsWith(root+path.sep))
    const sleep=async()=>{if(lag) await Bun.sleep(lag)}
    function scan(){
      const p=Bun.spawnSync([process.env.PY!,process.env.NAS!,"list",root],{maxBuffer:16000000})
      if(p.exitCode) throw Error(p.stderr.toString())
      const [pages,folders]=JSON.parse(p.stdout.toString())
      count.pages=pages
      for(const [folder,items] of Object.entries(folders)){
        dirs.set(folder,items.map(([name,dir,size,mtimeNs,ctimeNs,ino])=>{
          if(!dir)listed.set(path.join(folder,name),{size:BigInt(size),mtimeNs:BigInt(mtimeNs),ctimeNs:BigInt(ctimeNs),ino:BigInt(ino),
            isDirectory:()=>false,isFile:()=>true,isSymbolicLink:()=>false})
          return {name,isDirectory:()=>dir,isFile:()=>!dir,isSymbolicLink:()=>false}
        }))
      }
    }
    for(const method of ["realpath","stat","open","readFile","readdir","lstat"]){
      fs[method]=async (...args)=>{
        const [file,opt]=args
        if(!inShare(file))return original[method](...args)
        if(method==="readdir"&&opt?.withFileTypes){
          // Clean fixture only. Bound the gain of keeping native rg and omitting the auxiliary walk.
          if(mode==="one"){tick("walkSkipped");return []}
          if(mode==="batch"){
            if(!dirs.size) scan()
            if(!dirs.has(file)) throw Error("Missing directory")
            tick("directoryBatch");await sleep();return dirs.get(file)
          }
        }
        const doc=method==="lstat"&&file.endsWith(".pdf")
        if(doc&&(mode==="reuse"||mode==="batch")){
          if(opt?.bigint&&stamps.has(file)){tick("reused");return stamps.get(file)}
          if(!opt?.bigint&&!stamps.has(file)){
            let info=mode==="batch"?listed.get(file):null
            if(!info){tick("lstat");await sleep();info=await original.lstat(file,{bigint:true})}
            else tick("fromListing")
            stamps.set(file,info)
            return info
          }
          if(!opt?.bigint&&stamps.has(file)){
            tick("lstat");await sleep()
            const current=await original.lstat(file,{bigint:true})
            if(stamp(current)!==stamp(stamps.get(file))){
              if(!count.mismatch)console.log("NAS stamp difference",stamp(current),stamp(stamps.get(file)))
              tick("mismatch")
              throw Error("version changed")
            }
            stamps.delete(file)
            return current
          }
        }
        tick(method);await sleep()
        return original[method](...args)
      }
    }
    yield* projects.update({projectID:project.id,selection:{folders:["Share"],files:[]}})
    const lead=yield* sessions.create({location})
    const selected=yield* context.select(lead.id)
    const query=Effect.fnUntraced(function*(variant:string,round:string,delay:number,cycle=0){
      count={};reads=0;mode=variant;lag=delay
      dirs.clear();listed.clear();stamps.clear()
      const start=performance.now()
      const changed=round==="edit"
      const ids=[3,47,Math.floor(n/2),n-1]
      const edit="EDITED00"+cycle, added="NEWFILE0"+cycle
      const res=yield* selected.tools.execute({...toolIdentity,sessionID:lead.id,progress:()=>Effect.void,
        call:{type:"tool-call",name:"grep",id:"grep",input:{pattern:"CLAIM("+ids.map(i=>String(i).padStart(4,"0")).join("|")+")|EDITED00[0-9]|NEWFILE0[0-9]"}}})
      const seconds=(performance.now()-start)/1000
      lag=0
      const out=res.output.map(item=>item.entry.path.replaceAll("\\","/")).sort()
      const expected=ids.filter(i=>!changed||i!==47).map(i=>"Share/"+key(i)).concat(changed?["Share/new"+cycle+".pdf"]:[]).sort()
      const correct=JSON.stringify(out)===JSON.stringify(expected)&&(!changed||(res.output.some(item=>item.text.includes(edit))&&res.output.some(item=>item.text.includes(added))))
      console.log("NAS result",JSON.stringify({variant,round,delay,seconds,reads,...count,correct,out,warning:!!res.warning}))
      if(!correct||count.mismatch||res.warning) console.log("NAS detail",JSON.stringify(res).slice(0,850))
      if(variant==="batch"&&(!correct||count.mismatch||!count.fromListing)){badBatch=true;return}
      expect(out).toEqual(expected)
      expect(correct).toBeTrue()
      if(round.startsWith("warm")){
        expect(reads).toBe(0)
        if(variant==="reuse")expect(count.reused).toBe(n)
        if(variant==="batch")expect(count.fromListing).toBe(n)
      }
    })
    let badBatch=false
    yield* query("base","seed",0)
    yield* Effect.sleep("2 seconds")
    console.log("NAS saved",savedFiles(global.data).length)
    // Do a no-delay control before introducing latency. Timed passes reverse order.
    const modes=process.platform==="win32"?["base","reuse","batch","one"]:["base","reuse","one"]
    for(const [round,delay,order] of [["warm0",0,modes],["warm1",wait,modes.toReversed()],["warm2",wait,modes]]){
      for(const v of order) if(v!=="batch"||!badBatch)yield* query(v,round,delay)
    }
    const pdf=yield* Effect.promise(()=>original.readFile(at(key(3))))
    const updated=(token:string)=>Buffer.from(pdf.toString("latin1").replace("CLAIM0003",token),"latin1")
    for(const [i,v] of modes.toReversed().entries()){
      if(v==="batch"&&badBatch)break
      yield* Effect.promise(async()=>{
        await original.writeFile(at(key(3)),updated("EDITED00"+i))
        await original.unlink(at(i===0?key(47):"new"+(i-1)+".pdf"))
        await original.writeFile(at("new"+i+".pdf"),updated("NEWFILE0"+i))
      })
      yield* query(v,"edit",0,i)
    }
    expect(badBatch).toBeFalse()
    console.log("NAS complete")
  }),
)
