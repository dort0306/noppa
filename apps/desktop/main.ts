import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, extname } from 'node:path'
import { homedir } from 'node:os'
import { stripTypeScriptTypes } from 'node:module'
import { Library } from '../../packages/core/index.ts'
import { PlaybackController } from '../../packages/core/controller.ts'
import { createNativeEngine } from '../cli/native.ts'
import { MediaEngine, byteRange } from './media.ts'

const root = import.meta.dirname
const runtime = resolve(process.env.NOPPA_LAB || '.temp/attachment-control')
const bundle = join(runtime,'vendor/node_modules/@libmedia/avplayer/dist/umd')
const electron = resolve(process.env.NOPPA_ELECTRON || '.temp/electron/electron.exe')
const smoke = process.env.NOPPA_DESKTOP_SMOKE === '1'
if (smoke && !process.env.NOPPA_DB) throw Error('Smoke requires an isolated NOPPA_DB')
if (!existsSync(electron)) throw Error('Set NOPPA_ELECTRON')
const modules = new Map(['danmaku.ts','controls.ts',...(smoke ? ['verify.ts'] : [])].map(name=>
  [name,stripTypeScriptTypes(readFileSync(join(root,name),'utf8'))]))
const renderer = stripTypeScriptTypes(readFileSync(join(root,'renderer.ts'),'utf8'))
const library = new Library(process.env.NOPPA_DB || join(homedir(),'.noppa','library.sqlite'))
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
const server = createServer((req,res) => {
  const reject = (status:number) => { res.writeHead(status); res.end() }
  try {
    if ('http://' + req.headers.host !== origin || !req.url?.startsWith(prefix)) return reject(404)
    const [key,query] = req.url.slice(prefix.length).split('?')
    const args = new URLSearchParams(query)
    res.setHeader('Cross-Origin-Opener-Policy','same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy','require-corp')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('Cache-Control','no-store')
    const json = (value:unknown) => { res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(value)) }
    if (req.method === 'POST') {
      if (req.headers.origin !== origin) return reject(403)
      if (key === 'play') play(args.get('item')!,args.get('timeline')!,args.get('native') === '1')
      else if (key !== engine?.key || !engine?.fact(args.get('kind')!,args.has('ms') ? Number(args.get('ms')) : undefined)) return reject(409)
      return json(true)
    }
    if (!['GET','HEAD'].includes(req.method!)) return reject(405)
    if (key === 'state') return json({busy:!!controller,failed,load:engine?.describe()})
    if (key === 'items') return json(library.items(undefined,50,Number(args.get('offset'))).map(({id,title,episode}) => ({id,title,episode})))
    if (key === 'cuts') return json(library.detail(args.get('item')!).timelines.map(({id,label}) => ({id,label})))
    if (modules.has(key)) { res.setHeader('Content-Type','text/javascript'); return res.end(modules.get(key)) }
    if (key === 'renderer.js') { res.setHeader('Content-Type','text/javascript'); return res.end(renderer) }
    let file:string | undefined
    if (key === 'index.html') file = join(root,key)
    if (/^(\d+\.)?avplayer\.js$/.test(key)) file = join(bundle,key)
    const wasm = /^([a-z0-9]+)-simd\.wasm$/.exec(key)
    if (wasm) file = join(runtime,'libmedia/dist',['resample','scale','stretchpitch'].includes(wasm[1]) ? wasm[1] : 'decode',key)
    if (key === engine?.describe()?.media) file = engine?.request?.path
    if (!file || !existsSync(file)) return reject(404)
    const size = statSync(file).size
    const range = byteRange(size,req.headers.range)
    if (!range) return reject(416)
    const {start,end} = range
    res.setHeader('Content-Type',new Map([['.js','text/javascript'],['.html','text/html; charset=utf-8'],['.wasm','application/wasm'],['.mp4','video/mp4'],['.mkv','video/x-matroska']]).get(extname(file)) || 'application/octet-stream')
    res.setHeader('Accept-Ranges','bytes')
    res.setHeader('Content-Length',end-start+1)
    if (req.headers.range) {
      res.statusCode = 206
      res.setHeader('Content-Range','bytes '+start+'-'+end+'/'+size)
    }
    if (req.method === 'HEAD' || !size) return res.end()
    const stream = createReadStream(file,range)
    res.on('close',()=>stream.destroy())
    stream.on('error',()=>res.destroy()).pipe(res)
  } catch { reject(400) }
})

server.listen(0,'127.0.0.1',()=>{
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No desktop origin')
  origin = 'http://127.0.0.1:' + address.port
  const url = origin + prefix + 'index.html' + (smoke ? (process.env.NOPPA_TRACK_TEST === '1' ? '?tracks' : '?smoke') : '')
  const child = spawn(electron,[join(root,'window.cjs')],{
    env:{...process.env,NOPPA_WINDOW_URL:url},stdio:smoke ? ['ignore','inherit','ignore'] : 'ignore'
  })
  child.on('error',()=>{ process.exitCode = 1 })
  child.once('close',async code=>{
    server.close()
    server.closeAllConnections()
    controller?.stop()
    await controller?.dispose()
    library.close()
    process.exitCode = code ?? 1
  })
})
