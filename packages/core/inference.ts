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
const readyMessage = {v:1,type:'ready',backend:'cpu',runtime,bundle}
const helperExecutableName = 'noppa-inference.exe'
const manifestByteLimit = 65536
export type Task = {id:string,revision:number,raw:string,canSend?:()=>boolean}
export type Span = {start:number,end:number,value:string}
export type Outcome = {status:'ok',spans:Span[],backend?:Backend} | {status:'unavailable'|'timeout'|'cancelled'|'protocol'|'backend'|'too-long'|'busy'|'startup'}
export type Reviewer = (task:Task,signal:AbortSignal)=>Promise<Outcome>

// The local acceptance key is scoped to one exact phase-two manifest, including
// its platform, file list, self-test and merged weights. Never trust a key in the store.
const cpuPublicKey = Buffer.from('302a300506032b65700321000708e076ec08bb27995b7a846a6d0382e405a5df1b84e72c0b22ce653f659b2c','hex')
const cpuManifestSha256 = '5315d171510333b1d6578fb9b8b481b6d8e6cd5ca12af1868119907dac3ddb28'

// This internal add-on is scoped to the same immutable CPU manifest. An
// explicitly selected directory can supply binaries only after both checks.
const cudaPublicKey=Buffer.from('302a300506032b6570032100497d2ca461394a8709ceb8c9dff301832329025a3003167740d7d4939a2a6290','hex')
const cudaManifestSha256='8b8b8f32722bb0145f81a9a74138e6e345d286fed2c837c52cd39f4a272a7d48'

function ensurePresent(value:unknown):asserts value {
  if (!value) throw Error('Invalid local inference data')
}

/** Conservative CPU runtime floor in bytes, checked again at launch. */
export const enoughMemory=()=>freemem()>=1536*1024**2

/** Only the private, single-writer offline store may supply an executable. */
function privateStoreRoot() {
  const configuredRoot=process.env.NOPPA_INFERENCE_STORE
  ensurePresent(configuredRoot && /^[a-z]:[\\/]/i.test(configuredRoot) && process.platform==='win32' &&
    process.arch==='x64' && enoughMemory())
  return configuredRoot
}

async function readActiveSlots(storeRoot:string):Promise<string[]> {
  ensurePresent((await lstat(storeRoot)).isDirectory())
  const activePointer=join(storeRoot,'active.json')
  const pointerStats=await lstat(activePointer).catch(error=>{
    if (error.code!=='ENOENT') throw error
  })
  if (!pointerStats) return []
  ensurePresent(pointerStats.isFile() && pointerStats.size<256)
  const slots=JSON.parse(await readFile(activePointer,'utf8'))
  ensurePresent(Array.isArray(slots) && slots.length<=2 &&
    slots.every(name=>typeof name==='string' && /^slot-[a-f0-9]{24}$/.test(name)))
  return slots
}

async function fileDigest(filePath:string,signal:AbortSignal) {
  const hash=createHash('sha256')
  for await (const chunk of createReadStream(filePath,{signal})) hash.update(chunk)
  return hash.digest('hex')
}

async function verifyDirectory(workingDirectory:string,signal:AbortSignal,isCuda=false) {
  ensurePresent((await lstat(workingDirectory)).isDirectory())
  async function verifiedFile(name:string,expectedSize:number) {
    const filePath=join(workingDirectory,name)
    const fileStats=await lstat(filePath)
    // Only ordinary single-link files are allowed. Links could point outside
    // the verified directory and let a signature cover different bytes.
    ensurePresent(fileStats.isFile() && fileStats.nlink===1 && fileStats.size===expectedSize)
    return filePath
  }
  const manifestPath=join(workingDirectory,'manifest.json')
  const manifestSize=(await lstat(manifestPath)).size
  ensurePresent(manifestSize<=manifestByteLimit)
  const manifestBytes=await readFile(await verifiedFile('manifest.json',manifestSize))
  const signatureBytes=await readFile(await verifiedFile('manifest.sig',64))
  // Check both the pinned signature and the exact manifest digest before
  // trusting any path or size listed inside the manifest.
  ensurePresent(verify(null,manifestBytes,{key:isCuda?cudaPublicKey:cpuPublicKey,format:'der',type:'spki'},signatureBytes))
  ensurePresent(createHash('sha256').update(manifestBytes).digest('hex')===
    (isCuda?cudaManifestSha256:cpuManifestSha256))
  const files:Record<string,{size:number,sha256:string}>=JSON.parse(manifestBytes.toString()).files
  ensurePresent((await readdir(workingDirectory)).length===Object.keys(files).length+2)
  for (const [name,fileInfo] of Object.entries(files)) {
    ensurePresent(await fileDigest(await verifiedFile(name,fileInfo.size),signal)===fileInfo.sha256)
  }
  return workingDirectory
}

// Protocol indices count Unicode scalars. Catalog offsets count UTF-16 code units.
function decode(message:any,task:Task):Outcome {
  ensurePresent(message.v===1 && message.id===task.id && message.revision===task.revision)
  if (message.type==='error') {
    ensurePresent(['INPUT_TOO_LONG','RESOURCE_LIMIT','BACKEND_FAILED'].includes(message.code))
    return {status:message.code==='INPUT_TOO_LONG'?'too-long':'backend'}
  }
  ensurePresent(message.type==='result' && message.bundle===bundle && Array.isArray(message.entities))
  const utf16Offsets=[0]
  for (const character of task.raw) utf16Offsets.push(utf16Offsets.at(-1)!+character.length)
  const spans:Span[]=[]
  let previousCodePointEnd=0
  for (const {label,start,end} of message.entities) {
    // Entities must be non-overlapping, ordered TITLE spans inside the input.
    ensurePresent(label==='TITLE' && Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      start>=previousCodePointEnd && start<end && end<utf16Offsets.length)
    const value=task.raw.slice(utf16Offsets[start],utf16Offsets[end])
    ensurePresent(value.trim())
    spans.push({value,start:utf16Offsets[start],end:utf16Offsets[end]})
    previousCodePointEnd=end
  }
  return {status:'ok',spans}
}

/** One request per child. Require clean EOF so a duplicate response cannot commit. */
export function exchange(child:ChildProcessWithoutNullStreams,task:Task,signal:AbortSignal,
  startupMs=30000,requestMs=15000):Promise<Outcome> {
  return new Session(child,'cpu',{idle:0,startup:startupMs,request:requestMs,ready:readyMessage,decode})
    .request(task,signal)
}

function launch(workingDirectory:string,task:Task,signal:AbortSignal) {
  signal.throwIfAborted()
  // No shell, inherited secrets, provider configuration or media path arguments.
  return exchange(spawn(join(workingDirectory,helperExecutableName),[],
    {cwd:workingDirectory,windowsHide:true,env:{SystemRoot:process.env.SystemRoot}}),task,signal)
}

async function selfTest(workingDirectory:string,signal:AbortSignal) {
  const result=await launch(workingDirectory,{id:'check',revision:0,raw:'[🌙] Example - 01.mkv'},signal)
  ensurePresent(result.status==='ok' && result.spans.length===1 && result.spans[0].start===5 &&
    result.spans[0].end===12 && result.spans[0].value==='Example')
}

async function activate(storeRoot:string,slots:string[],signal:AbortSignal) {
  // Write a complete sibling file, then atomically replace the pointer. Readers
  // never observe a partially written active.json after a crash.
  const temporaryPointer=join(storeRoot,randomBytes(16).toString('hex')+'.tmp')
  await writeFile(temporaryPointer,JSON.stringify(slots),{flag:'wx',flush:true})
  signal.throwIfAborted()
  await rename(temporaryPointer,join(storeRoot,'active.json'))
}

let inferenceBusy=false

/** Import the sole approved ZIP into the private store, independently of library consent. */
export async function installInference(archive:string,signal:AbortSignal) {
  if (inferenceBusy) return {status:'busy'}
  inferenceBusy=true
  try {
    await releaseInference()
    const storeRoot=privateStoreRoot()
    ensurePresent(typeof archive==='string' && /^[a-z]:[\\/]/i.test(archive))
    const archiveStats=await lstat(archive)
    ensurePresent(archiveStats.isFile() && archiveStats.size===552942448)
    await mkdir(storeRoot,{recursive:true})
    const previousSlots=await readActiveSlots(storeRoot)
    const filesystemStats=await statfs(storeRoot)
    // Reserve room for both the private ZIP copy and the extracted slot.
    if (filesystemStats.bavail*filesystemStats.bsize<2*archiveStats.size+1048576) return {status:'disk-full'}
    const slotName='slot-'+randomBytes(12).toString('hex')
    const workingDirectory=join(storeRoot,slotName)
    const zipPath=workingDirectory+'.zip'
    await mkdir(workingDirectory)
    let committed=false
    try {
      // Verify the exact private copy before Windows tar sees any entry names.
      await pipeline(createReadStream(archive),createWriteStream(zipPath,{flags:'wx'}),{signal})
      ensurePresent(await fileDigest(zipPath,signal)==='9026e46c8b6b9f616bfce4e3c01572ec91b78d3b4be90cb777ec87bb9f7031f4')
      await promisify(execFile)(join(process.env.SystemRoot!,'System32','tar.exe'),['-xf',zipPath],
        {cwd:workingDirectory,windowsHide:true,signal,timeout:60000,env:{SystemRoot:process.env.SystemRoot}})
      await selfTest(await verifyDirectory(workingDirectory,signal),signal)
      await activate(storeRoot,[slotName,...previousSlots.slice(0,1)],signal)
      committed=true
      return {status:'ready',bundle,runtime}
    } finally {
      await rm(zipPath,{force:true}).catch(()=>{})
      if (!committed) await rm(workingDirectory,{recursive:true,force:true}).catch(()=>{})
    }
  } catch { return {status:signal.aborted?'cancelled':'unavailable'} }
  finally { inferenceBusy=false }
}

// Recheck slot identity on every reuse. Hashing the complete model is required
// on every process start, but not on every filename in the same private slot.
async function slotIdentity(slotDirectory:string) {
  ensurePresent((await lstat(slotDirectory)).isDirectory())
  const entries=await Promise.all((await readdir(slotDirectory)).sort().map(async name=>{
    const fileStats=await lstat(join(slotDirectory,name),{bigint:true})
    ensurePresent(fileStats.isFile() && fileStats.nlink===1n)
    return [name,String(fileStats.ino),String(fileStats.size),String(fileStats.ctimeNs),String(fileStats.mtimeNs)]
  }))
  return JSON.stringify([slotDirectory,entries])
}

let resident:{session:Session,identity:string}|undefined
let cudaRetryAfterTimestamp=0
export function inferenceBackend() {
  return resident?.session.alive ? resident.session.backend : null
}

export async function releaseInference() {
  const heldResident=resident
  resident=undefined
  if (heldResident) {
    heldResident.session.close()
    await heldResident.session.closed
  }
}

async function runInference(workingDirectory:string,addonDirectory:string|undefined,task:Task,
  signal:AbortSignal):Promise<Outcome> {
  const selectedBackend=addonDirectory?'cuda':'cpu'
  const identity=await slotIdentity(workingDirectory)+(addonDirectory ? await slotIdentity(addonDirectory) : '')
  if (resident?.identity!==identity || !resident.session.alive) {
    await releaseInference()
    await verifyDirectory(workingDirectory,signal)
    if (addonDirectory) await verifyDirectory(addonDirectory,signal,true)
    signal.throwIfAborted()
    const program=addonDirectory?join(addonDirectory,'noppa-cuda.exe'):join(workingDirectory,helperExecutableName)
    const child=spawn(program,[],{cwd:workingDirectory,windowsHide:true,env:{SystemRoot:process.env.SystemRoot}})
    const session=new Session(child,selectedBackend,{idle:30000,startup:30000,request:15000,
      ready:{...readyMessage,backend:selectedBackend},decode})
    resident={session,identity}
  }
  const outcome=await resident.session.request(task,signal)
  return outcome.status==='ok'?{...outcome,backend:selectedBackend}:outcome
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
  if (inferenceBusy) return {status:'busy'}
  inferenceBusy=true
  try {
    const storeRoot=privateStoreRoot()
    const slots=await readActiveSlots(storeRoot)
    const addonDirectory=process.env.NOPPA_CUDA_ADDON
    for (const [slotIndex,slotName] of slots.entries()) {
      try {
        const workingDirectory=join(storeRoot,slotName)
        // Fall back only after re-verifying and self-testing the previous slot.
        // The active pointer must still point at the slot this loop started with.
        if (slotIndex) {
          await releaseInference()
          await selfTest(await verifyDirectory(workingDirectory,signal),signal)
          ensurePresent((await readActiveSlots(storeRoot))[0]===slots[0])
          await activate(storeRoot,[slotName],signal)
        }
        const runOnCpu=()=>runInference(workingDirectory,undefined,task,signal)
        const result=addonDirectory && /^[a-z]:[\\/]/i.test(addonDirectory) &&
          Date.now()>=cudaRetryAfterTimestamp
          ? await withFallback(()=>runInference(workingDirectory,addonDirectory,task,signal),runOnCpu,signal,async()=>{
            cudaRetryAfterTimestamp=Date.now()+60000
            await releaseInference()
          }) : await runOnCpu()
        if (result.status!=='startup') return result
      } catch { await releaseInference(); signal.throwIfAborted() }
    }
    await releaseInference()
    return {status:'unavailable'}
  } catch {
    await releaseInference()
    return {status:signal.aborted?'cancelled':'unavailable'}
  } finally { inferenceBusy=false }
}
