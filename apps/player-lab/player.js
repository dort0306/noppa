const $ = id => document.getElementById(id)
const query = new URLSearchParams(location.search)
const smoke = query.get('smoke') === '1'
const report = message => {
  document.querySelector('output').textContent = message
  console.log('LAB ' + message)
  if (query.get('edge') === '1') fetch('result',{method:'POST',body:message})
}
const fail = error => report('FAIL ' + String(error).slice(0,160))
window.onunhandledrejection = event => fail(event.reason)
window.onerror = fail

// Use the decoder IDs and SIMD binaries from the original playback matrix.
const Player = window.AVPlayer || window.avplayer
const player = new (Player.default || Player)({
  container: $('video'),
  getWasm(type,id) {
    const name = type === 'decoder'
      ? ({27:'h264',173:'hevc',225:'av1',226:'av1',86018:'aac',86028:'flac',86076:'opus',86019:'ac3',86056:'eac3'})[id]
      : ({resampler:'resample',stretchpitcher:'stretchpitch'})[type] || type
    if (name) return new URL(name+'-simd.wasm',location.href).href
  }
})
const position = () => Number(player.currentTime)
let paused = false
let renderer
if (smoke) report('stage load')
await player.load(new URL(query.get('media'),location.href).href)
if (smoke) report('stage tracks')
player.setSubtitleEnable(false)
$('seek').max = String(player.getDuration())
$('subs').add(new Option('Subtitles off','off'))
const manifest = await (await fetch('manifest.json')).json()
const testing = manifest.points.length > 0
if (manifest.bench?.overlay) {
  $('stage').style.height='100vh'
  document.querySelector('nav').hidden=true
  document.body.style.overflow='hidden'
}
const assTracks = new Map(manifest.tracks.map(track=>[track.ordinal,track]))
let ordinal = 0
for (const stream of player.getStreams()) {
  const type = stream.codecparProxy.codecType
  if (type === 1) $('audio').add(new Option('Audio '+stream.id,stream.id))
  if (type === 3) {
    const track = assTracks.get(ordinal++)
    if (!track) $('subs').add(new Option('Embedded '+stream.id,stream.id))
  }
}
$('audio').value = String(player.getSelectedAudioStreamId())
$('audio').onchange = () => player.selectAudio(Number($('audio').value))

// Preload font bytes before initializing libass, including attachments above
// libmedia's 20 MiB limit. A failed request must not silently substitute a font.
async function bytes(key) {
  const response = await fetch(key)
  if (!response.ok) throw Error('Subtitle asset unavailable')
  return new Uint8Array(await response.arrayBuffer())
}
const sources = new Map()
if (query.get('ass') === '1') sources.set('track.ass','External ASS')
for (const track of manifest.tracks)
  sources.set(track.key,'ASS '+(track.ordinal+1)+' · '+track.language)
for (const [key,label] of sources) $('subs').add(new Option(label,key))
let active = ''
let version = 0
const canvas = $('sub')
const decode = data => new TextDecoder().decode(data)
if (sources.size) {
  const {default:JASSUB} = await import('./jassub.es.js')
  active = sources.keys().next().value
  // Preserve font ordering and limit concurrent HTTP requests. Shared buffers
  // avoid another full clone when JASSUB posts its initialization to the worker.
  const fonts = []
  const batch = manifest.tuned ? 4 : 1
  for (let i=0;i<manifest.fonts.length;i+=batch) {
    fonts.push(...await Promise.all(manifest.fonts.slice(i,i+batch).map(async font=>{
      const data = await bytes(font.key)
      if (font.size && data.length !== font.size) throw Error('Truncated attachment')
      if (!manifest.tuned || !crossOriginIsolated || data.length<65536) return data
      const shared = new Uint8Array(new SharedArrayBuffer(data.length))
      shared.set(data)
      return shared
    })))
  }
  if (query.get('font') === '1') fonts.push(await bytes('fallback.ttc'))
  if (smoke) report('assets '+manifest.tracks.length+' '+manifest.fonts.length+' '+Math.max(0,...manifest.fonts.map(f=>f.size)))
  renderer = new JASSUB({canvas,subContent:decode(await bytes(active)),fonts,
    workerUrl:'jassub-worker.js',wasmUrl:'jassub-worker.wasm',offscreenRender:false,
    useLocalFonts:false,asyncRender:false,onDemandRender:false,blendMode:'wasm'})
  await new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>reject(Error('Subtitle worker timeout')),25000)
    renderer.addEventListener('ready',()=>{clearTimeout(timer);resolve()},{once:true})
    renderer.addEventListener('error',()=>{clearTimeout(timer);reject(Error('Subtitle worker failed'))},{once:true})
  })
  $('subs').value = active
  const video = player.getStreams().find(s=>s.codecparProxy.codecType === 0).codecparProxy
  // Use the encoded dimensions for pixel comparisons, the visible picture in the UI.
  if (testing) renderer.resize(1920,1080)
  else new ResizeObserver(()=>{
    const {clientWidth:w,clientHeight:h} = $('stage')
    const scale = Math.min(w/video.width,h/video.height)
    const width = Math.round(video.width*scale), height = Math.round(video.height*scale)
    Object.assign(canvas.style,{width:width+'px',height:height+'px'})
    renderer.resize(width,height,(h-height)/2,(w-width)/2)
  }).observe($('stage'))
}

// The latest selection wins even if a prior subtitle fetch finishes later.
async function select(id) {
  const request = ++version
  canvas.hidden = true
  player.setSubtitleEnable(false)
  if (sources.has(id)) {
    if (id !== active) {
      const text = decode(await bytes(id))
      if (request !== version) return
      renderer.setTrack(text)
      active = id
    }
    renderer.setCurrentTime(paused,position()/1000,1)
    canvas.hidden = false
  } else if (id !== 'off') {
    await player.selectSubtitle(Number(id))
    if (request === version) player.setSubtitleEnable(true)
  }
}
$('subs').onchange = () => select($('subs').value)

// Freeze the ASS clock at mpv's actual frame PTS, independent of Web video seek rounding.
if (testing) {
  paused = true
  for (const [index,[track,ms]] of manifest.points.entries()) {
    const key = assTracks.get(track)?.key
    if (!key) throw Error('Expected embedded ASS')
    await select(key)
    renderer.setCurrentTime(true,ms/1000,1)
    await new Promise(resolve=>setTimeout(resolve,500))
    if (canvas.width !== 1920 || canvas.height !== 1080) throw Error('Unexpected canvas size')
    const body = await new Promise(resolve=>canvas.toBlob(resolve))
    if (!(await fetch('frame-'+index,{method:'POST',body})).ok) throw Error('Capture failed')
  }
  report('PASS captures '+manifest.points.length)
}
$('toggle').onclick = async () => {
  if (paused) await player.play()
  else await player.pause()
  paused = !paused
  $('toggle').textContent = paused ? 'Play' : 'Pause'
}
$('seek').onchange = () => player.seek(BigInt($('seek').value))
$('full').onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()
window.addEventListener('pagehide',()=>renderer?.destroy(),{once:true})
if (!testing) {
  let overlay
  if (manifest.bench?.overlay) {
    for (const src of ['vue.global.prod.js','overlay.js']) {
      await new Promise((ok,fail)=>{
        const script = document.createElement('script')
        script.src=src;script.onload=ok;script.onerror=fail
        document.head.append(script)
      })
    }
    overlay = window.mountOverlay((cmd,value)=>{
      if (cmd==='pause') $('toggle').click()
      if (cmd==='full') $('full').click()
      if (cmd==='volume') player.setVolume(value/100)
      if (cmd==='seek') player.seek(BigInt(value))
      if (cmd==='audio' || cmd==='sub') {
        const menu=$(cmd==='audio'?'audio':'subs')
        if (menu.options.length) {
          menu.selectedIndex=(menu.selectedIndex+1)%menu.options.length
          menu.dispatchEvent(new Event('change'))
        }
      }
    })
    setInterval(()=>overlay.update({time:position(),duration:Number(player.getDuration()),paused}),50)
  }
  if (smoke) player.setVolume(0)
  if (smoke) report('stage play')
  await player.play()
  if (smoke) report('stage clock')
  // Benchmark a continuous interval separately from discontinuities caused by seeks.
  if (manifest.bench) {
    const sleep = ms=>new Promise(resolve=>setTimeout(resolve,ms))
    const counts = ()=>{
      const stats = player.getStats()
      return [Number(stats.videoFrameRenderCount),Number(stats.videoFrameDropCount)]
    }
    const waitFrame = async (prior,target)=>{
      const start = performance.now()
      while (counts()[0]<=prior || Math.abs(position()-target)>1500) {
        if (performance.now()-start>8000) throw Error('No frame near target')
        await sleep(16)
      }
    }
    await waitFrame(0,0)
    const first = Date.now()-manifest.bench.start
    const times = []
    const sync = setInterval(()=>renderer?.setCurrentTime(false,position()/1000,1),50)
    for (const target of manifest.bench.targets) {
      const prior = counts()[0]
      const start = performance.now()
      await player.seek(BigInt(target))
      await waitFrame(prior,target)
      times.push(Math.round(performance.now()-start))
      if (times.length%10===0) report('stage seek'+times.length)
      await sleep(250)
    }
    const [frames,drops] = counts()
    const at = position()
    report('stage continuous')
    overlay?.reset()
    await sleep(manifest.bench.duration)
    clearInterval(sync)
    const [end,lost] = counts()
    const delta = position()-at
    report((delta>=manifest.bench.duration*0.9 && end>frames?'PASS ':'FAIL ')+JSON.stringify({
      first,extract:manifest.bench.extract,times,frames:end-frames,drops:lost-drops,delta,mse:player.isMSE(),ass:!!renderer,
      overlayFrames:overlay?.stats().frames,gaps:overlay?.stats().gaps
    }))
  } else {
    let jumped = false
    let seekVerified = false
    const target = Number(query.get('target'))
    let before = 0
    let seekStart = 0
    let seekMs = 0
    let cue = false
    const clock = setInterval(async () => {
      const ms = position()
      if (!$('seek').matches(':active')) $('seek').value = String(ms)
      if (!canvas.hidden) renderer?.setCurrentTime(paused,ms/1000,1)
      const s = player.getStats()
      const status = (ms/1000).toFixed(2)+' s · rendered '+s.videoFrameRenderCount+' · dropped '+s.videoFrameDropCount
      document.querySelector('output').textContent = status
      // Real files have arbitrary track counts. Require new frames after the seek,
      // and sample ASS alpha during a known dialogue rather than at a fixed timestamp.
      if (smoke && target) {
        if (!jumped && ms >= 1000 && Number(s.videoFrameRenderCount)>0) {
          jumped = true
          before = Number(s.videoFrameRenderCount)
          report('stage seek')
          seekStart = performance.now()
          await player.seek(BigInt(target))
          report('stage verify')
          seekVerified = true
        }
        if (!seekVerified) return
        if (!seekMs && Number(s.videoFrameRenderCount)>before && Math.abs(ms-target)<1000)
          seekMs = Math.round(performance.now()-seekStart)
        if (renderer && !cue && ms>=target+300) {
          const canvas = $('sub')
          cue = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data.some(v=>v)
        }
        if (ms >= target+2000) {
          clearInterval(clock)
          const frames = Number(s.videoFrameRenderCount)-before
          const audio = Number(s.audioFrameDecodeCount)
          const ok = seekMs && frames>=10 && audio>0 && (!renderer || cue)
          report((ok?'PASS ':'FAIL ')+JSON.stringify({seekMs,frames,audio,drops:Number(s.videoFrameDropCount),cue}))
        }
        return
      }
      // The generated 12 s clips have two audio tracks and a keyframe near 8 s.
      if (smoke && !jumped && ms >= 1500) {
        jumped = true
        report('switch '+status)
        await player.selectAudio(Number($('audio').options[1].value))
        await player.seek(8000n)
        report('seek '+position())
        if (Math.abs(position()-8000) > 500) return fail('seek')
        seekVerified = true
      }
      if (smoke && seekVerified && ms >= 10000 && Number(s.videoFrameRenderCount)>20 &&
          String(player.getSelectedAudioStreamId()) === $('audio').options[1].value) {
        clearInterval(clock)
        const canvas = $('sub')
        const pixels = renderer && canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data
        if (!renderer || !pixels.some(v=>v)) return fail('empty ASS canvas')
        // The moving cue should be near 67% of the picture width at 10 seconds.
        let left = canvas.width, right = 0
        for (let i=3;i<pixels.length;i+=4) {
          if (!pixels[i]) continue
          const x = ((i-3)/4)%canvas.width
          left = Math.min(left,x)
          right = Math.max(right,x)
        }
        const center = (left+right)/(2*canvas.width)
        if (Math.abs(center-0.67)>0.05) return fail('ASS position '+center)
        report('cue center '+center.toFixed(3))
        report('PASS '+status+' · ASS '+!!renderer)
      }
    },50)
  }
}
