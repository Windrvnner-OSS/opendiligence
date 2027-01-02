    const n = Number(process.env.N)
    const key=(i:number)=>"batch"+Math.floor(i/100)+"/"+i+".pdf"
    const root=path.join(location.directory,"Share")
    console.log("NAS setup",root,n,process.env.DELAY)
    const original={...fs}
    const wait=Number(process.env.DELAY||0)
    let count:Record<string,number>={}
    const inShare=(p:string)=>typeof p==="string" && (p===root||p.startsWith(root+path.sep))
    for(const method of ["realpath","stat","open","readFile","readdir","lstat"]){
      fs[method]=async (...args)=>{
        if(inShare(args[0])){
          count[method]=(count[method]||0)+1
          await Bun.sleep(wait)
        }
        return original[method](...args)
      }
    }
    expect(wait).toBe(5)
    const started=performance.now()
    yield* projects.update({projectID:project.id,selection:{folders:["Share"],files:[]}})
    const lead=yield* sessions.create({location})
    const selected=yield* context.select(lead.id)
    const query=Effect.fnUntraced(function*(round:string,ids:number[]){
      const pattern="CLAIM("+ids.map(i=>String(i).padStart(4,"0")).join("|")+")"
      const start=performance.now()
      const res=yield* selected.tools.execute({...toolIdentity,sessionID:lead.id,progress:()=>Effect.void,
        call:{type:"tool-call",name:"grep",id:round,input:{pattern}}})
      const end=performance.now()
      const out=res.output.map(item=>item.entry.path.replaceAll("\\","/")).sort()
      const expected=ids.map(i=>"Share/"+key(i)).sort()
      const correct=JSON.stringify(out)===JSON.stringify(expected)
      const savedCount=savedFiles(global.data).length
      console.log("NAS result",JSON.stringify({variant:"base",round,pattern,delay:wait,seconds:(end-start)/1000,
        selectionToEnd:(end-started)/1000,startOffset:(start-started)/1000,reads,...count,savedCount,correct,out,warning:!!res.warning}))
      expect(out).toEqual(expected)
      expect(correct).toBeTrue()
      expect(!!res.warning).toBeFalse()
      expect(savedCount).toBe(n)
      if(round==="first")expect(documentReads.length).toBeGreaterThanOrEqual(n)
      else expect(reads).toBe(0)
      count={};reads=0
    })
    console.log("NAS selection",JSON.stringify({seconds:(performance.now()-started)/1000,reads,...count}))
    count={};reads=0
    const first=[3,47,Math.floor(n/2),n-1]
    yield* query("first",first)
    yield* query("new",[2,46,Math.floor(n/2)-1,n-2])
    yield* query("repeat",first)
    console.log("NAS complete")
  }),
)
