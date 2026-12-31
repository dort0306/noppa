const edge = !process.versions.electron && process.env.NOPPA_EDGE
const { createServer } = require('node:http')
const { createReadStream, statSync, existsSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { randomUUID } = require('node:crypto')

// Only serve the selected file and explicit runtime resources on a private origin.
const lab = resolve(process.env.NOPPA_LAB || '.temp/attachment-control')
const movie = resolve(process.argv[2])
const size = statSync(movie).size
const mediaKey = /\.mp4$/i.test(movie) ? 'movie.mp4' : 'movie.mkv'
const smoke = process.argv.includes('--smoke')
const token = '/' + randomUUID() + '/'
const files = {
  'index.html': join(__dirname,'index.html'),
  'player.js': join(__dirname,'player.js'),
  'avplayer.js': join(lab,'vendor/node_modules/@libmedia/avplayer/dist/umd/avplayer.js'),
  [mediaKey]: movie
}
if (process.env.NOPPA_ASS) files['track.ass'] = resolve(process.env.NOPPA_ASS)
if (process.env.NOPPA_FONT) files['fallback.ttc'] = resolve(process.env.NOPPA_FONT)
// Extract once, never expose an endpoint that accepts a media path.
const bench = smoke && process.env.NOPPA_BENCH ? JSON.parse(process.env.NOPPA_BENCH) : null
// Both hosts load identical Vue and canvas code in the desktop comparison.
if (bench?.overlay) {
  for (const key of ['vue.global.prod.js','overlay.js'])
    files[key] = resolve('.temp/native/ui',key)
}
const started = Date.now()
const tuned = !bench?.baseline
let assets = {tracks:[],fonts:[],data:new Map()}
// Manifest access is the synchronization point. Video and worker initialization
// can proceed independently, but playback never starts with missing ASS data.
const ready = (async()=>{
  if (mediaKey === 'movie.mkv') {
    const ass = require('./ass.cjs')
    assets = tuned ? await ass.background(movie) : ass.extract(movie)
  }
  if (bench) bench.extract = Date.now()-started
})().catch(()=>{
  console.error('MKV subtitle extraction failed')
  if (smoke) process.exit(4)
})
const capture = smoke && process.env.NOPPA_CAPTURE_DIR
const points = capture ? JSON.parse(process.env.NOPPA_POINTS) : []
// Negative control only. Normal playback always receives the complete font set.
const omitLarge = capture && process.env.NOPPA_OMIT_LARGE === '1'
const manifest = ()=>({tuned,bench,tracks:assets.tracks,fonts:omitLarge
  ? assets.fonts.filter(font=>font.size<20*1024*1024) : assets.fonts,points})
let ranges = 0
const server = createServer(async (req,res) => {
  const reject = code => res.writeHead(code).end()
  if (req.headers.host !== '127.0.0.1:' + server.address().port || !req.url.startsWith(token)) return reject(404)
  const key = req.url.slice(token.length).split('?')[0]
  res.setHeader('Cache-Control','no-store')
  if (key === 'manifest.json') await ready
  if (key === 'manifest.json') return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(manifest()))
  if (assets.data.has(key)) return res.writeHead(200,{'Content-Type':'application/octet-stream'}).end(assets.data.get(key))
  // Capture isolated subtitle pixels only for explicitly requested test frames.
  const frame = /^frame-(\d+)$/.exec(key)
  if (capture && frame && Number(frame[1]) < points.length && req.method === 'POST') {
    const chunks = []
    let bytes = 0
    req.on('data',buffer=>{
      bytes += buffer.length
      if (bytes <= 12*1024*1024) chunks.push(buffer)
    })
    req.on('end',()=>{
      if (bytes > 12*1024*1024) return reject(413)
      require('node:fs').writeFileSync(join(capture,'web-'+Number(frame[1])+'.png'),Buffer.concat(chunks))
      res.writeHead(204).end()
    })
    return
  }
  if (edge && key === 'result' && req.method === 'POST') {
    let msg = ''
    req.on('data',chunk=>{ if (msg.length < 500) msg += chunk })
    req.on('end',()=>{
      res.writeHead(204).end()
      console.log(msg, 'ranges', ranges)
      if (/^(PASS|FAIL)/.test(msg)) finish(msg.startsWith('PASS') && ranges ? 0 : 1)
    })
    return
  }
  let file = Object.hasOwn(files,key) && files[key]
  if (/^\d+\.avplayer\.js$/.test(key)) file = join(lab,'vendor/node_modules/@libmedia/avplayer/dist/umd',key)
  const wasm = /^([a-z0-9]+)-simd\.wasm$/.exec(key)
  if (wasm) {
    const name = wasm[1]
    const dir = ['resample','stretchpitch','scale'].includes(name) ? name : 'decode'
    file = join(lab,'libmedia/dist',dir,key)
  }
  if (key === 'default.woff2' || /^jassub[\w.-]*\.(js|wasm)$/.test(key)) file = join(__dirname,'../../.temp/jassub/dist',key)
  if (!file || !existsSync(file)) return reject(404)
  res.setHeader('Cross-Origin-Opener-Policy','same-origin')
  res.setHeader('Cross-Origin-Embedder-Policy','require-corp')
  res.setHeader('Content-Type',({html:'text/html',js:'text/javascript',wasm:'application/wasm',mp4:'video/mp4',mkv:'video/x-matroska'})[key.split('.').pop()] || 'application/octet-stream')
  // Bound reads to a single byte range and stop streaming when a seek cancels it.
  const length = file === movie ? size : statSync(file).size
  let start = 0, end = length-1
  res.setHeader('Accept-Ranges','bytes')
  if (req.headers.range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range)
    if (!match) return reject(416)
    start = Number(match[1])
    if (match[2]) end = Math.min(end,Number(match[2]))
    if (start > end) return reject(416)
    res.statusCode = 206
    res.setHeader('Content-Range',`bytes ${start}-${end}/${length}`)
    if (file === movie) ranges++
  }
  res.setHeader('Content-Length',end-start+1)
  if (req.method === 'HEAD' || !length) return res.end()
  const stream = createReadStream(file,{start,end})
  res.on('close',()=>stream.destroy())
  stream.on('error',()=>res.destroy()).pipe(res)
})

const url = () => 'http://127.0.0.1:'+server.address().port+token+
  'index.html?smoke='+Number(smoke)+'&ass='+Number(!!files['track.ass'])+'&edge='+Number(!!edge)+
  '&font='+Number(!!files['fallback.ttc'])+'&media='+mediaKey+
  '&target='+Number(process.env.NOPPA_TARGET_MS || 0)
let child
function finish(code) {
  child?.kill()
  process.exit(code)
}

// Run exactly the same renderer for an independent browser control.
if (edge && smoke) {
  server.listen(0,'127.0.0.1',()=>{
    child = require('node:child_process').spawn(edge,['--headless=new','--no-first-run','--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--user-data-dir='+resolve('.temp',capture ? (omitLarge?'edge-negative':'edge-compare') : 'edge'),url()])
    // Drain Chromium diagnostics without persisting paths or viewing data.
    child.stderr.resume()
    child.stdout.resume()
    child.on('exit',code=>{
      console.log('stage exit'+code)
      finish(3)
    })
    setTimeout(()=>finish(2),bench ? bench.duration+60000+bench.targets.length*9000 : capture ? 90000 : 45000)
  })
} else {
  const { app, BrowserWindow } = require('electron')
  app.commandLine.appendSwitch('autoplay-policy','no-user-gesture-required')
  app.whenReady().then(()=>server.listen(0,'127.0.0.1',()=>{
    // Avoid timer throttling when another window covers a smoke run.
    const win = new BrowserWindow({width:960,height:640,webPreferences:{backgroundThrottling:!smoke,sandbox:true,contextIsolation:true,nodeIntegration:false}})
    if (bench?.overlay) {
      win.setMenu(null)
      win.setContentSize(960,540)
    }
    win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
    win.webContents.on('will-navigate',event=>event.preventDefault())
    win.webContents.on('console-message',(_,level,msg)=>{
      if (msg.startsWith('LAB ')) {
        console.log(msg, 'ranges',ranges)
        if (smoke && /^LAB (PASS|FAIL)/.test(msg)) app.exit(msg.startsWith('LAB PASS') && ranges ? 0 : 1)
      } else if (level >= 3 && smoke) console.error(msg.slice(0,180))
    })
    if (smoke) setTimeout(()=>app.exit(2),bench ? bench.duration+60000+bench.targets.length*9000 : capture ? 90000 : 45000)
    win.loadURL(url())
  }))
  app.on('window-all-closed',()=>app.exit(smoke ? 1 : 0))
}

