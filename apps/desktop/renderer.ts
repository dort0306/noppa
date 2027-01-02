/// <reference lib="dom" />
import { showDetail, refreshDetail } from './detail.ts'
import { attach, type Tracks } from './controls.ts'
import { gallery } from './gallery.ts'
import type { Media } from './online.ts'
let media:Media
let detach: (()=>void) | undefined
type Load = {key:string,media:string,resumeMs:number,startMs?:number,endMs?:number}
type Player = Tracks & {
  currentTime:bigint
  load(url:string):Promise<void>
  play():Promise<void>
  pause():Promise<void>
  getDuration():bigint
  on(event:string,handler:()=>void):void
  destroy():Promise<void>
}
type Constructor = new (options:object)=>Player
const globals = window as unknown as Record<string,Constructor & {default?:Constructor}>
const playerLibrary = globals.AVPlayer || globals.avplayer
const get = (id:string)=>document.getElementById(id)!
const button = (id:string)=>get(id) as HTMLButtonElement
const cut = get('cut') as HTMLSelectElement
const seek = get('seek') as HTMLInputElement
const smoke = ['?smoke','?tracks','?details','?providers','?offline'].includes(location.search)
let selected = '', busy = false, paused = false
let active:Player | undefined
let load:Load | undefined
let timer:number | undefined
let sequence = Promise.resolve()
let retiring:Promise<void> = Promise.resolve()
let previousKey = ''

async function api<T>(path:string,post=false):Promise<T> {
  const response = await fetch(path,{method:post?'POST':'GET'})
  if (!response.ok) throw Error('Desktop request failed')
  return response.json()
}
function fail() {
  get('status').textContent = '播放失败，请检查文件与运行库，或选择备用播放。'
  if (smoke) console.log('desktop-fail')
}
function controls() {
  button('play').disabled = button('native').disabled = !selected || busy
  button('back').disabled=busy
  cut.disabled = busy
  get('detailScroll').inert=busy
  button('chooseCover').disabled=busy
  button('pause').disabled = button('stop').disabled = seek.disabled = !active
  button('pause').textContent = paused ? '继续' : '暂停'
}
// Serialize reports so an earlier sample cannot arrive after a stop or backward seek.
function report(current:Load,kind:string,ms?:number) {
  const path = current.key+'?kind='+kind+(ms == null ? '' : '&ms='+ms)
  sequence = sequence.then(async()=>{ await api(path,true) })
  return sequence
}
function finish(kind:string) {
  if (!load) return retiring
  const current = load, player = active
  previousKey = current.key
  load = active = undefined
  detach?.()
  detach = undefined
  clearInterval(timer)
  controls()
  const ms = player ? Number(player.currentTime) : undefined
  // A premature decoder EOF must not fabricate completion of an explicit range.
  if (kind==='ended' && current.endMs != null && (ms == null || ms < current.endMs)) kind='error'
  retiring = (async()=>{
    try {
      await report(current,kind,kind==='ended' ? current.endMs ?? ms : ms)
    } finally {
      await player?.destroy()
      get('video').replaceChildren()
    }
    if (smoke && location.search!=='?details' && kind==='stopped') console.log('desktop-pass')
  })()
  return retiring
}
const codecs:Record<number,string> = {27:'h264',173:'hevc',225:'av1',226:'av1',86018:'aac',86028:'flac',86076:'opus',86019:'ac3',86056:'eac3'}
function clock(ms:number) {
  return Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')
}
async function open(current:Load) {
  load = current
  const PlayerClass = playerLibrary.default || playerLibrary
  const player = new PlayerClass({container:get('video'),getWasm(type:string,id:number){
    const name = type==='decoder' ? codecs[id] : type==='resampler' ? 'resample' : type==='stretchpitcher' ? 'stretchpitch' : type
    if (name) return new URL(name+'-simd.wasm',location.href).href
  }})
  active = player
  player.on('ended',()=>{ if (active===player) void finish('ended') })
  player.on('error',()=>{ if (active===player) void finish('error') })
  await player.load(new URL(current.media,location.href).href)
  seek.min = String(current.startMs || 0)
  seek.max = String(current.endMs ?? player.getDuration())
  if (current.resumeMs) await player.seek(BigInt(current.resumeMs))
  await player.play()
  if (active!==player) return
  await report(current,'started')
  paused = false
  controls()
  detach = attach(player,media)
  if (location.search==='?tracks' || location.search==='?details') {
    const {verify}=await import('./verify.ts')
    void verify(player).catch(fail)
  }
  timer = window.setInterval(()=>{
    if (paused || active!==player) return
    const ms = Number(player.currentTime)
    if (!Number.isSafeInteger(ms) || ms < Number(seek.min)) return
    if (current.endMs != null && ms>=current.endMs) return void finish('ended')
    if (!seek.matches(':active')) seek.value = String(ms)
    get('clock').textContent = clock(ms)+' / '+clock(Number(seek.max))
    void report(current,'progress',ms)
    if (location.search==='?smoke' && ms>current.resumeMs+500) void finish('stopped')
  },200)
}
async function play(native:boolean) {
  get('screen').hidden=native
  get('hint').textContent='正在加载…'
  seek.value=seek.min
  get('clock').textContent='00:00'
  busy = true
  controls()
  get('status').textContent = native ? '备用播放器运行中' : '正在加载…'
  try {
    if (!native && !playerLibrary) throw Error('Missing player')
    await api('play?'+new URLSearchParams({item:selected,timeline:cut.value,native:native?'1':'0'}),true)
    // Core can replace the active load at a part boundary without ending the session.
    while (true) {
      const state = await api<{busy:boolean,failed:boolean,load?:Load}>('state')
      if (state.failed) throw Error('Playback failed')
      if (!state.busy) break
      // A state response may predate the terminal event. Wait for decoder teardown
      // before reusing its container, even when Core already opened the next part.
      await retiring
      if (state.load && state.load.key!==previousKey && !load) {
        try { await open(state.load) }
        catch { await finish('error'); throw Error('Decode failed') }
      }
      await new Promise(resolve=>setTimeout(resolve,250))
    }
    get('status').textContent = '播放已结束'
  } catch { fail() }
  finally {
    if (document.fullscreenElement) await document.exitFullscreen().catch(()=>{})
    get('screen').hidden=true
    busy=false
    controls()
    await refreshDetail()
  }
}
button('play').onclick = ()=>play(false)
button('native').onclick = ()=>play(true)
button('stop').onclick = ()=>finish('stopped')
button('pause').onclick = async()=>{
  if (!active || !load) return
  const player = active
  if (paused) await player.play()
  else await player.pause()
  if (active!==player) return
  paused = !paused
  await report(load,paused?'paused':'started',Number(player.currentTime))
  controls()
}
button('full').onclick = ()=>document.fullscreenElement ? document.exitFullscreen() : get('screen').requestFullscreen()
window.onunhandledrejection = fail
gallery(smoke,async(row)=>{
  selected=''
  controls()
  get('status').textContent=''
  get('detailScroll').scrollTop=0
  try {
    await showDetail(row.id,(episode,label)=>{
      media=episode
      selected=episode.id
      get('title').textContent=label
      controls()
    })
    if (location.search==='?details') await (await import('./verify.ts')).verifyDetail()
    if (location.search==='?providers' || location.search==='?offline') {
      await (await import('./verify.ts')).verifyProviders(location.search==='?offline')
      return
    }
    if (smoke) await play(false)
  } catch { fail() }
})

if (location.search==='?tokenSave' || location.search==='?tokenRead') {
  void import('./verify.ts').then(verifyModule=>verifyModule.verifyToken()).catch(()=>console.log('desktop-fail'))
}

if (location.search==='?batch') {
  void import('./verify.ts').then(verifyModule=>verifyModule.verifyBatch()).catch(()=>console.log('desktop-fail'))
}
