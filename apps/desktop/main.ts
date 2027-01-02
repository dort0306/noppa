import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, extname, basename, dirname } from 'node:path'
import { homedir } from 'node:os'
import { stripTypeScriptTypes } from 'node:module'
import { Library } from '../../packages/core/index.ts'
import { PlaybackController } from '../../packages/core/controller.ts'
import { createNativeEngine } from '../cli/native.ts'
import { MediaEngine, byteRange } from './media.ts'
import {scheduler} from './scheduler.ts'

const root = import.meta.dirname
const runtime = resolve(process.env.NOPPA_LAB || '.temp/attachment-control')
const bundle = join(runtime,'vendor/node_modules/@libmedia/avplayer/dist/umd')
const electron = resolve(process.env.NOPPA_ELECTRON || '.temp/electron/electron.exe')
const smoke = process.env.NOPPA_DESKTOP_SMOKE === '1'
if (smoke && !process.env.NOPPA_DB) throw Error('Smoke requires an isolated NOPPA_DB')
if (!existsSync(electron)) throw Error('Set NOPPA_ELECTRON')
const modules = new Map(['danmaku.ts','controls.ts','gallery.ts','online.ts','detail.ts','scrape.ts','sources.ts',...(smoke ? ['verify.ts'] : [])].map(name=>
  [name,stripTypeScriptTypes(readFileSync(join(root,name),'utf8'))]))
const renderer = stripTypeScriptTypes(readFileSync(join(root,'renderer.ts'),'utf8'))
const dbPath=resolve(process.env.NOPPA_DB || join(homedir(),'.noppa','library.sqlite'))
// The component is per Windows user. Consent belongs to the library.
if (process.platform==='win32' && process.env.LOCALAPPDATA)
  process.env.NOPPA_INFERENCE_STORE??=join(process.env.LOCALAPPDATA,'Noppa','inference')
const library = new Library(dbPath)
const modelInstalled=()=>!!process.env.NOPPA_INFERENCE_STORE &&
  existsSync(join(process.env.NOPPA_INFERENCE_STORE,'active.json'))
const batches=scheduler(library)
const importKey=randomUUID()
const cancel=new AbortController()
const pending=new Set<Promise<void>>()
let scanning:Promise<unknown> | undefined
const prefix = '/' + randomUUID() + '/'
let origin = ''
let engine:MediaEngine | undefined
let controller:PlaybackController | undefined
let failed = false

// Native playback is an explicit choice. Never silently start a second session on failure.
function play(item:string, timeline:string, native:boolean) {
  if (controller) throw Error('Busy')
  failed = false
  const makeEngine = () => native ? createNativeEngine() : (engine = new MediaEngine())
  controller = new PlaybackController({library, timeline:timeline || undefined, engine:makeEngine(), makeEngine})
  void controller.open(item).catch(() => { failed = true }).finally(() => {
    controller = undefined
    engine = undefined
  })
}

// Only the private window can issue commands. Paths never cross the renderer boundary.
const server = createServer((request,response) => {
  const reject = (status:number) => { response.writeHead(status); response.end() }
  try {
    if ('http://' + request.headers.host !== origin || !request.url?.startsWith(prefix)) return reject(404)
    const [key,query] = request.url.slice(prefix.length).split('?')
    const queryParams = new URLSearchParams(query)
    response.setHeader('Cross-Origin-Opener-Policy','same-origin')
    response.setHeader('Cross-Origin-Embedder-Policy','require-corp')
    response.setHeader('Referrer-Policy','no-referrer')
    response.setHeader('Cache-Control','no-store')
    const json = (value:unknown) => { response.setHeader('Content-Type','application/json'); response.end(JSON.stringify(value)) }
    if (request.method === 'POST') {
      // Only Electron main knows this capability. Neither the credential nor its
      // encrypted bytes are sent back to the renderer.
      if (key==='credential' && request.headers['x-noppa-import']===importKey) {
        let value=''
        request.setEncoding('utf8')
        request.on('data',chunk=>{value+=chunk})
        request.on('end',()=>{
          if (value.length>1200 || /[^!-~]/.test(value) || cancel.signal.aborted) return reject(400)
          try {
            library.setTmdbToken(value)
            if (value && request.headers['x-noppa-saved']==='1') batches.schedule(undefined,'tmdb')
            json({configured:library.hasTmdbToken()})
          } catch { reject(400) }
        })
        return
      }
      // Accept archives only from the native picker, never a renderer path.
      if (key==='install-model' && request.headers['x-noppa-import']===importKey) {
        const install=async()=>{
          let path=''
          request.setEncoding('utf8')
          for await (const chunk of request) {
            path+=chunk
            if (path.length>4096) return reject(413)
          }
          json(await library.installInference(path,cancel.signal))
        }
        const task=install().catch(()=>reject(400))
        pending.add(task)
        void task.finally(()=>pending.delete(task))
        return
      }
      // Only the native folder picker has the import capability.
      if (key==='folder' && request.headers['x-noppa-import']===importKey) {
        let folder=''
        request.setEncoding('utf8')
        request.on('data',chunk=>{folder+=chunk})
        request.on('end',()=>{
          if (scanning || cancel.signal.aborted) return reject(409)
          try {
            const source=library.add(folder)
            scanning=library.scan(String(source.id),{signal:cancel.signal})
              .then(report=>{
                if (report.state==='complete') batches.schedule(String(source.id))
                json({state:report.state,directories:report.directories})
              },()=>reject(400)).finally(()=>{ scanning=undefined })
          } catch { reject(400) }
        })
        return
      }
      if (request.headers.origin !== origin) return reject(403)
      if (key==='inference') {
        const action=queryParams.get('action'),budget=Number(queryParams.get('budget'))
        if (action!=='off' && (action!=='on' || !modelInstalled() ||
            !Number.isSafeInteger(budget) || budget<1 || budget>10000)) return reject(400)
        return json({...library.configureInference(action==='on',budget),installed:modelInstalled()})
      }
      if (key==='validate-token') {
        const task=library.validateTmdbToken().then(json,()=>reject(400))
        pending.add(task)
        void task.finally(()=>pending.delete(task))
        return
      }
      if (key==='batch') {
        const source=queryParams.get('source')!, provider=queryParams.get('provider'), action=queryParams.get('action')
        if (!library.sources().some(sourceEntry=>sourceEntry.id===source) || (provider!=='bangumi' && provider!=='tmdb')) return reject(400)
        if (action==='scan') {
          if (scanning) return reject(409)
          scanning=library.scan(source,{signal:cancel.signal}).then(report=>{
            if (report.state==='complete') batches.schedule(source)
            json({state:report.state})
          },()=>reject(400)).finally(()=>{scanning=undefined})
          return
        }
        if (action==='run') batches.start(source,provider)
        else if (action==='recheck') batches.start(source,provider,0,true)
        else if (action==='stop') batches.stop(source,provider)
        else if (action==='auto' || action==='manual') {
          library.automatic(source,provider,action==='auto')
          if (action==='auto') batches.start(source,provider)
          else batches.stop(source,provider)
        } else if (action==='grant' || action==='revoke') {
          batches.stop(source,provider)
          library.authorize(source,provider,action==='grant')
        } else return reject(400)
        return json(true)
      }
      if (key==='scrape') {
        // Keep queries out of URLs. The renderer can select a provider and candidate,
        // never a remote URL or a filesystem path.
        const run=async()=>{
          let body=''
          request.setEncoding('utf8')
          for await (const chunk of request) {
            body+=chunk
            if (body.length>8192) return reject(413)
          }
          const {action,item,source,provider,language,category,title,refresh,candidate,revision,previous,enable,rows}=JSON.parse(body)
          if (action==='localSelection') return json(await library.processReview(rows,cancel.signal))
          if (action==='retrySelection') return json(await library.processReview(rows,cancel.signal,{source,provider}))
          if (!library.scrapeOptions(item).some(sourceEntry=>sourceEntry.id===source)) return reject(403)
          if (action==='title') {
            if (title===null) return json(library.unlock(item,revision,'title'))
            if (typeof title!=='string' || title.length>160) return reject(400)
            return json(library.edit(item,revision,'title',title.trim()))
          }
          if (action==='local') {library.setLocalOnly(item,revision,enable);return json(true)}
          if (action==='grant') {
            batches.stop(source,provider)
            return json(library.authorize(source,provider,enable))
          }
          if (action==='search' && typeof title==='string') {
            const ids=await library.lookup(item,source,provider,language,category,title,refresh,cancel.signal)
            return json(library.review(item).filter(candidate=>ids.includes(String(candidate.id))).map(({id,title,external,reason})=>({id,title,external,reason})))
          }
          if (action==='apply') return json(await library.scrape(item,candidate,revision,previous,undefined,cancel.signal))
          reject(400)
        }
        const task=run().catch(()=>reject(400))
        pending.add(task)
        void task.finally(()=>pending.delete(task))
        return
      }
      // Engine events must belong to the current load; stale or malformed facts
      // are rejected instead of advancing playback state.
      if (key === 'play') play(queryParams.get('item')!,queryParams.get('timeline')!,queryParams.get('native') === '1')
      else if (key !== engine?.key || !engine?.fact(queryParams.get('kind')!,queryParams.has('ms') ? Number(queryParams.get('ms')) : undefined)) return reject(409)
      return json(true)
    }
    if (!['GET','HEAD'].includes(request.method!)) return reject(405)
    if (key === 'state') return json({busy:!!controller,failed,load:engine?.describe()})
    if (key==='inference') return json({...library.inferenceStatus(),installed:modelInstalled()})
    if (key === 'credential') return json({configured:library.hasTmdbToken()})
    if (key==='art') {
      const image=library.artwork(queryParams.get('id')!)
      if (!(image?.bytes instanceof Uint8Array)) return reject(404)
      response.setHeader('Content-Type',String(image.mime))
      response.setHeader('X-Content-Type-Options','nosniff')
      response.end(image.bytes)
      return
    }
    if (key==='items') return json(library.browse(queryParams.get('section') || 'home',queryParams.get('q') || '',Number(queryParams.get('offset')))
      .map(({thumbnail,filename,cluster,...item})=>({...item,filename:basename(String(filename || '')),thumbnail:thumbnail ? basename(String(thumbnail)) : null})))
    if (key==='sources') return json(batches.sources())
    if (key==='jobs') {
      const counts=new Map<string,number>()
      for (const job of library.jobs()) {
        const name=job.kind+' · '+job.state
        counts.set(name,(counts.get(name) || 0)+1)
      }
      return json(Array.from(counts,([name,state])=>({name,state})))
    }
    if (key==='episodes') return json(library.episodes(queryParams.get('item')!).map(({thumbnail,...row})=>({
      ...row,thumbnail:thumbnail ? basename(String(thumbnail)) : null
    })))
    if (key==='details') {
      const id=queryParams.get('item')!
      const {bindings,timelines,item,locks}=library.detail(id)
      // Expose display metadata only. An asset's duration is not a logical runtime.
      const files=new Map()
      for (const binding of bindings) {
        if (files.has(binding.asset) && binding.availability!=='available') continue
        const streams=JSON.parse(String(binding.info || '{}')).streams || []
        const video=streams.find((streamInfo:{codec_type:string})=>streamInfo.codec_type==='video')
        files.set(binding.asset,{
          name:basename(String(binding.path || '')),available:binding.availability==='available',
          picture:video ? [video.width+' × '+video.height,video.codec_name].join(' · ') : '',
          audio:streams.filter((streamInfo:{codec_type:string})=>streamInfo.codec_type==='audio').length,
          subs:streams.filter((streamInfo:{codec_type:string})=>streamInfo.codec_type==='subtitle').length
        })
      }
      const sources=library.scrapeOptions(id).map(({id,root,grants})=>({id,name:basename(String(root)),grants}))
      return json({files:[...files.values()],cuts:timelines.map(({id,label})=>({id,label})),
        members:library.franchiseMembers(id),titleLocked:locks.some(lock=>lock.field==='title'),revision:item.revision,sources,tmdb:library.hasTmdbToken(),profile:library.presentation(id),...library.reviewState(id)})
    }
    if (modules.has(key)) { response.setHeader('Content-Type','text/javascript'); return response.end(modules.get(key)) }
    if (key === 'renderer.js') { response.setHeader('Content-Type','text/javascript'); return response.end(renderer) }
    let file:string | undefined
    if (/^[a-f0-9-]{36}\.jpg$/.test(key)) file=join(dirname(dbPath),'noppa-thumbnails',key)
    if (key==='desktop.css') file=join(root,key)
    if (key === 'index.html') file = join(root,key)
    if (/^(\d+\.)?avplayer\.js$/.test(key)) file = join(bundle,key)
    const wasm = /^([a-z0-9]+)-simd\.wasm$/.exec(key)
    if (wasm) file = join(runtime,'libmedia/dist',['resample','scale','stretchpitch'].includes(wasm[1]) ? wasm[1] : 'decode',key)
    if (key === engine?.describe()?.media) file = engine?.request?.path
    if (!file || !existsSync(file)) return reject(404)
    const size = statSync(file).size
    // Media elements issue range requests directly; serve only the requested bytes
    // and advertise ranges so seeking works without loading the whole file.
    const range = byteRange(size,request.headers.range)
    if (!range) return reject(416)
    const {start,end} = range
    response.setHeader('Content-Type',new Map([['.css','text/css'],['.jpg','image/jpeg'],['.js','text/javascript'],['.html','text/html; charset=utf-8'],['.wasm','application/wasm'],['.mp4','video/mp4'],['.mkv','video/x-matroska']]).get(extname(file)) || 'application/octet-stream')
    response.setHeader('Accept-Ranges','bytes')
    response.setHeader('Content-Length',end-start+1)
    if (request.headers.range) {
      response.statusCode = 206
      response.setHeader('Content-Range','bytes '+start+'-'+end+'/'+size)
    }
    if (request.method === 'HEAD' || !size) return response.end()
    const stream = createReadStream(file,range)
    response.on('close',()=>stream.destroy())
    stream.on('error',()=>response.destroy()).pipe(response)
  } catch { reject(400) }
})

server.listen(0,'127.0.0.1',()=>{
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No desktop origin')
  origin = 'http://127.0.0.1:' + address.port
  const mode=process.env.NOPPA_TRACK_TEST
  const page=mode==='1'?'tracks':['details','providers','offline','tokenSave','tokenRead','batch'].includes(mode || '')?mode:'smoke'
  const url = origin + prefix + 'index.html' + (smoke ? '?'+page : '')
  const env:NodeJS.ProcessEnv={...process.env,NOPPA_WINDOW_URL:url,NOPPA_IMPORT_KEY:importKey}
  delete env.NOPPA_TMDB_TOKEN
  const child = spawn(electron,[join(root,'window.cjs')],{
    env,stdio:smoke ? ['ignore','inherit','ignore'] : 'ignore'
  })
  child.on('error',()=>{ process.exitCode = 1 })
  child.once('close',async code=>{
    server.close()
    server.closeAllConnections()
    cancel.abort()
    await Promise.allSettled(pending)
    await scanning
    await batches.shutdown()
    controller?.stop()
    await controller?.dispose()
    library.close()
    process.exitCode = code ?? 1
  })
})
