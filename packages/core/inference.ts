import { Session, type Backend } from './inference-session.ts'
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
export type Outcome = {status:'ok',spans:Span[],backend?:Backend} | {status:'unavailable'|'timeout'|'cancelled'|'protocol'|'backend'|'too-long'|'busy'|'startup'}
export type Reviewer = (task:Task,signal:AbortSignal)=>Promise<Outcome>

// The local acceptance key is scoped to one exact phase-two manifest, including
// its platform, file list, self-test and merged weights. Never trust a key in the store.
const key = Buffer.from('302a300506032b65700321000708e076ec08bb27995b7a846a6d0382e405a5df1b84e72c0b22ce653f659b2c','hex')
const manifestHash = '5315d171510333b1d6578fb9b8b481b6d8e6cd5ca12af1868119907dac3ddb28'

// This internal add-on is scoped to the same immutable CPU manifest. An
// explicitly selected directory can supply binaries only after both checks.
const cudaKey=Buffer.from('302a300506032b6570032100497d2ca461394a8709ceb8c9dff301832329025a3003167740d7d4939a2a6290','hex')
const cudaHash='8b8b8f32722bb0145f81a9a74138e6e345d286fed2c837c52cd39f4a272a7d48'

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

async function verified(cwd:string,signal:AbortSignal,cuda=false) {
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
  ensure(verify(null,bytes,{key:cuda?cudaKey:key,format:'der',type:'spki'},signature))
  ensure(createHash('sha256').update(bytes).digest('hex')===(cuda?cudaHash:manifestHash))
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
  return new Session(child,'cpu',{idle:0,startup:startupMs,request:requestMs,ready,decode}).request(task,signal)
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
    await releaseInference()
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
      await selfTest(await verified(cwd,signal),signal)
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

// Recheck slot identity on every reuse. Hashing the complete model is required
// on every process start, but not on every filename in the same private slot.
async function stamp(dir:string) {
  ensure((await lstat(dir)).isDirectory())
  const entries=await Promise.all((await readdir(dir)).sort().map(async name=>{
    const s=await lstat(join(dir,name),{bigint:true})
    ensure(s.isFile() && s.nlink===1n)
    return [name,String(s.ino),String(s.size),String(s.ctimeNs),String(s.mtimeNs)]
  }))
  return JSON.stringify([dir,entries])
}

let resident:{session:Session,identity:string}|undefined
let retryCudaAfter=0
export function inferenceBackend() {
  return resident?.session.alive ? resident.session.backend : null
}

export async function releaseInference() {
  const held=resident
  resident=undefined
  if (held) {
    held.session.close()
    await held.session.closed
  }
}

async function run(cwd:string,addon:string|undefined,task:Task,signal:AbortSignal):Promise<Outcome> {
  const backend=addon?'cuda':'cpu'
  const identity=await stamp(cwd)+(addon ? await stamp(addon) : '')
  if (resident?.identity!==identity || !resident.session.alive) {
    await releaseInference()
    await verified(cwd,signal)
    if (addon) await verified(addon,signal,true)
    signal.throwIfAborted()
    const program=addon?join(addon,'noppa-cuda.exe'):join(cwd,exe)
    const child=spawn(program,[],{cwd,windowsHide:true,env:{SystemRoot:process.env.SystemRoot}})
    const session=new Session(child,backend,{idle:30000,startup:30000,request:15000,
      ready:{...ready,backend},decode})
    resident={session,identity}
  }
  const outcome=await resident.session.request(task,signal)
  return outcome.status==='ok'?{...outcome,backend}:outcome
}

// A CUDA device fault gets one CPU attempt. Never replay a cancelled,
// oversized or malformed request. The CPU session remains warm during cooldown.
export async function withFallback(gpu:()=>Promise<Outcome>,cpu:()=>Promise<Outcome>,
  signal:AbortSignal,onFailure:()=>Promise<void>):Promise<Outcome> {
  let outcome:Outcome
  try { outcome=await gpu() } catch { outcome={status:'unavailable'} }
  if (!['startup','backend','timeout','unavailable'].includes(outcome.status)) return outcome
  await onFailure()
  return signal.aborted?{status:'cancelled'}:cpu()
}

export const localReview:Reviewer=async(task,signal)=>{
  if (busy) return {status:'busy'}
  busy=true
  try {
    const root=store()
    const slots=await active(root)
    const addon=process.env.NOPPA_CUDA_ADDON
    for (const [index,name] of slots.entries()) {
      try {
        const cwd=join(root,name)
        if (index) {
          await releaseInference()
          await selfTest(await verified(cwd,signal),signal)
          ensure((await active(root))[0]===slots[0])
          await activate(root,[name],signal)
        }
        const cpu=()=>run(cwd,undefined,task,signal)
        const result=addon && /^[a-z]:[\\/]/i.test(addon) && Date.now()>=retryCudaAfter
          ? await withFallback(()=>run(cwd,addon,task,signal),cpu,signal,async()=>{
            retryCudaAfter=Date.now()+60000
            await releaseInference()
          }) : await cpu()
        if (result.status!=='startup') return result
      } catch { await releaseInference(); signal.throwIfAborted() }
    }
    await releaseInference()
    return {status:'unavailable'}
  } catch {
    await releaseInference()
    return {status:signal.aborted?'cancelled':'unavailable'}
  } finally { busy=false }
}
