import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomBytes, verify } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { freemem } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

export const bundle = 'e14-f-q4_k_m-1'
export const runtime = '0.1.0'
const ready = {v:1,type:'ready',backend:'cpu',runtime,bundle}
const exe = 'noppa-inference.exe'
const limit = 65536
export type Task = {id:string,revision:number,raw:string,canSend?:()=>boolean}
export type Span = {start:number,end:number,value:string}
export type Outcome = {status:'ok',spans:Span[]} | {status:'unavailable'|'timeout'|'cancelled'|'protocol'|'backend'|'too-long'|'busy'|'startup'}
export type Reviewer = (task:Task,signal:AbortSignal)=>Promise<Outcome>

// The local acceptance key is scoped to one exact phase-two manifest, including
// its platform, file list, self-test and merged weights. Never trust a key in the store.
const key = Buffer.from('302a300506032b65700321000708e076ec08bb27995b7a846a6d0382e405a5df1b84e72c0b22ce653f659b2c','hex')
const manifestHash = '5315d171510333b1d6578fb9b8b481b6d8e6cd5ca12af1868119907dac3ddb28'

function ensure(value:unknown):asserts value {
  if (!value) throw Error('Invalid local inference data')
}

/** Conservative CPU runtime floor in bytes, checked again at launch. */
export const enoughMemory=()=>freemem()>=1536*1024**2

/** Only the private, single-writer offline store may supply an executable. */
function store() {
  const root=process.env.NOPPA_INFERENCE_STORE
  ensure(root && /^[a-z]:[\\/]/i.test(root) && process.platform==='win32' &&
    process.arch==='x64' && enoughMemory())
  return root
}

async function active(root:string):Promise<string[]> {
  ensure((await lstat(root)).isDirectory())
  const pointer=join(root,'active.json')
  const stat=await lstat(pointer).catch(e=>{
    if (e.code!=='ENOENT') throw e
  })
  if (!stat) return []
  ensure(stat.isFile() && stat.size<256)
  const slots=JSON.parse(await readFile(pointer,'utf8'))
  ensure(Array.isArray(slots) && slots.length<=2 &&
    slots.every(name=>typeof name==='string' && /^slot-[a-f0-9]{24}$/.test(name)))
  return slots
}

async function digest(path:string,signal:AbortSignal) {
  const hash=createHash('sha256')
  for await (const chunk of createReadStream(path,{signal})) hash.update(chunk)
  return hash.digest('hex')
}

async function verified(root:string,name:string,signal:AbortSignal) {
  const cwd=join(root,name)
  ensure((await lstat(cwd)).isDirectory())
  async function file(name:string,size:number) {
    const path=join(cwd,name)
    const s=await lstat(path)
    ensure(s.isFile() && s.nlink===1 && s.size===size)
    return path
  }
  const manifest=join(cwd,'manifest.json')
  const size=(await lstat(manifest)).size
  ensure(size<=limit)
  const bytes=await readFile(await file('manifest.json',size))
  const signature=await readFile(await file('manifest.sig',64))
  ensure(verify(null,bytes,{key,format:'der',type:'spki'},signature))
  ensure(createHash('sha256').update(bytes).digest('hex')===manifestHash)
  const files:Record<string,{size:number,sha256:string}>=JSON.parse(bytes.toString()).files
  ensure((await readdir(cwd)).length===Object.keys(files).length+2)
  for (const [name,info] of Object.entries(files)) {
    ensure(await digest(await file(name,info.size),signal)===info.sha256)
  }
  return cwd
}

// Protocol indices count Unicode scalars. Catalog offsets count UTF-16 code units.
function decode(message:any,task:Task):Outcome {
  ensure(message.v===1 && message.id===task.id && message.revision===task.revision)
  if (message.type==='error') {
    ensure(['INPUT_TOO_LONG','RESOURCE_LIMIT','BACKEND_FAILED'].includes(message.code))
    return {status:message.code==='INPUT_TOO_LONG'?'too-long':'backend'}
  }
  ensure(message.type==='result' && message.bundle===bundle && Array.isArray(message.entities))
  const offsets=[0]
  for (const c of task.raw) offsets.push(offsets.at(-1)!+c.length)
  const spans:Span[]=[]
  let last=0
  for (const {label,start,end} of message.entities) {
    ensure(label==='TITLE' && Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      start>=last && start<end && end<offsets.length)
    const value=task.raw.slice(offsets[start],offsets[end])
    ensure(value.trim())
    spans.push({value,start:offsets[start],end:offsets[end]})
    last=end
  }
  return {status:'ok',spans}
}

/** One request per child. Require clean EOF so a duplicate response cannot commit. */
export function exchange(child:ChildProcessWithoutNullStreams,task:Task,signal:AbortSignal,
  startupMs=30000,requestMs=15000):Promise<Outcome> {
  return new Promise(resolve=>{
    let pending=Buffer.alloc(0)
    let started=false
    let result:Outcome|undefined
    let failure:Outcome|undefined
    function stop(status:Exclude<Outcome['status'],'ok'>) {
      failure??={status}
      child.kill()
    }
    const cancel=()=>stop('cancelled')
    let timer=setTimeout(()=>stop('timeout'),startupMs)
    signal.addEventListener('abort',cancel,{once:true})
    child.on('error',()=>stop('backend'))
    child.stdin.on('error',()=>stop('backend'))
    child.stderr.on('error',()=>stop('backend'))
    child.stderr.resume()
    child.stdout.on('error',()=>stop('protocol'))
    child.stdout.on('data',(data:Buffer)=>{
      if (failure) return
      try {
        pending=Buffer.concat([pending,data])
        for (let n;(n=pending.indexOf(10))>=0;) {
          ensure(n<=limit && !result)
          const msg=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(pending.subarray(0,n)))
          pending=pending.subarray(n+1)
          if (!started) {
            ensure(Object.entries(ready).every(([k,v])=>msg[k]===v) && !pending.length)
            // Grants may have changed during hashing or startup. Do not serialize the callback.
            if (task.canSend && !task.canSend()) return stop('cancelled')
            const line=JSON.stringify({v:1,type:'review',id:task.id,revision:task.revision,raw:task.raw})
            if (Buffer.byteLength(line)>limit) return stop('too-long')
            clearTimeout(timer)
            timer=setTimeout(()=>stop('timeout'),requestMs)
            started=true
            child.stdin.end(line+'\n')
          } else result=decode(msg,task)
        }
        ensure(pending.length<=limit)
      } catch { stop('protocol') }
    })
    child.once('close',code=>{
      clearTimeout(timer)
      signal.removeEventListener('abort',cancel)
      if (!started && (!failure || failure.status==='backend')) return resolve({status:'startup'})
      resolve(failure ?? (code===0 && result && !pending.length ? result : {status:'backend'}))
    })
    if (signal.aborted) cancel()
  })
}

function launch(cwd:string,task:Task,signal:AbortSignal) {
  signal.throwIfAborted()
  // No shell, inherited secrets, provider configuration or media path arguments.
  return exchange(spawn(join(cwd,exe),[],{cwd,windowsHide:true,env:{SystemRoot:process.env.SystemRoot}}),task,signal)
}

async function selfTest(cwd:string,signal:AbortSignal) {
  const result=await launch(cwd,{id:'check',revision:0,raw:'[🌙] Example - 01.mkv'},signal)
  ensure(result.status==='ok' && result.spans.length===1 && result.spans[0].start===5 &&
    result.spans[0].end===12 && result.spans[0].value==='Example')
}

async function activate(root:string,slots:string[],signal:AbortSignal) {
  const tmp=join(root,randomBytes(16).toString('hex')+'.tmp')
  await writeFile(tmp,JSON.stringify(slots),{flag:'wx',flush:true})
  signal.throwIfAborted()
  await rename(tmp,join(root,'active.json'))
}

let busy=false

/** Import the sole approved ZIP into the private store, independently of library consent. */
export async function installInference(archive:string,signal:AbortSignal) {
  if (busy) return {status:'busy'}
  busy=true
  try {
    const root=store()
    ensure(typeof archive==='string' && /^[a-z]:[\\/]/i.test(archive))
    const input=await lstat(archive)
    ensure(input.isFile() && input.size===552942448)
    await mkdir(root,{recursive:true})
    const old=await active(root)
    const space=await statfs(root)
    if (space.bavail*space.bsize<2*input.size+1048576) return {status:'disk-full'}
    const slot='slot-'+randomBytes(12).toString('hex')
    const cwd=join(root,slot)
    const zip=cwd+'.zip'
    await mkdir(cwd)
    let committed=false
    try {
      // Verify the exact private copy before Windows tar sees any entry names.
      await pipeline(createReadStream(archive),createWriteStream(zip,{flags:'wx'}),{signal})
      ensure(await digest(zip,signal)==='9026e46c8b6b9f616bfce4e3c01572ec91b78d3b4be90cb777ec87bb9f7031f4')
      await promisify(execFile)(join(process.env.SystemRoot!,'System32','tar.exe'),['-xf',zip],
        {cwd,windowsHide:true,signal,timeout:60000,env:{SystemRoot:process.env.SystemRoot}})
      await selfTest(await verified(root,slot,signal),signal)
      await activate(root,[slot,...old.slice(0,1)],signal)
      committed=true
      return {status:'ready',bundle,runtime}
    } finally {
      await rm(zip,{force:true}).catch(()=>{})
      if (!committed) await rm(cwd,{recursive:true,force:true}).catch(()=>{})
    }
  } catch { return {status:signal.aborted?'cancelled':'unavailable'} }
  finally { busy=false }
}

export const localReview:Reviewer=async(task,signal)=>{
  if (busy) return {status:'busy'}
  busy=true
  try {
    const root=store()
    const slots=await active(root)
    for (const [index,name] of slots.entries()) {
      try {
        const cwd=await verified(root,name,signal)
        if (index) {
          // Only restore a known-good previous installation, never retry a sent filename.
          await selfTest(cwd,signal)
          ensure((await active(root))[0]===slots[0])
          await activate(root,[name],signal)
        }
        const outcome=await launch(cwd,task,signal)
        if (outcome.status!=='startup') return outcome
      } catch { signal.throwIfAborted() }
    }
    return {status:'unavailable'}
  } catch { return {status:signal.aborted?'cancelled':'unavailable'} }
  finally { busy=false }
}
