import {online,type Media} from './online.ts'
import { draw, parseXml, type Cue } from './danmaku.ts'

export type Tracks = {
  currentTime:bigint
  seek(ms:bigint):Promise<void>
  getStreams():{id:number,codecparProxy:{codecType:number},metadata?:Record<string,string>}[]
  getSelectedAudioStreamId():number
  getSelectedSubtitleStreamId():number
  selectAudio(id:number):Promise<void>
  selectSubtitle(id:number):Promise<void>
  setSubtitleEnable(enabled:boolean):void
  loadExternalSubtitle(options:{source:File,title:string}):Promise<number>
  setVolume(value:number):void
}

const get=(id:string)=>document.getElementById(id)!
const input=(id:string)=>get(id) as HTMLInputElement
const hint='空格 暂停  ·  ← → 5 秒  ·  ↑ ↓ 音量  ·  A 音轨  ·  S 字幕  ·  D 弹幕  ·  F 全屏'

/** All file objects and event listeners belong to one load, even across part changes. */
export function attach(player:Tracks,media:Media) {
  const audio=get('audio') as HTMLSelectElement
  const subs=get('subs') as HTMLSelectElement
  const canvas=get('comments') as HTMLCanvasElement
  const toggle=get('toggle')
  const status=get('hint')
  const volume=input('volume')
  let enabled=false, frame=0
  let cues:Cue[]=[]
  let subtitle='off'
  const controller=new AbortController()
  const listen=(id:string,event:string,handler:()=>void)=>get(id).addEventListener(event,handler,{signal:controller.signal})
  get('tools').hidden=false
  status.textContent=hint
  player.setVolume(Number(volume.value)/100)
  player.setSubtitleEnable(false)

  function refresh() {
    audio.replaceChildren()
    subs.replaceChildren(new Option('字幕关闭','off'))
    for (const stream of player.getStreams()) {
      const type=stream.codecparProxy.codecType
      const label=[stream.metadata?.language,stream.metadata?.title].filter(Boolean).join(' · ') || String(stream.id)
      if (type===1) audio.add(new Option('音轨 '+label,String(stream.id)))
      if (type===3) subs.add(new Option('字幕 '+label,String(stream.id)))
    }
    if (!audio.length) audio.add(new Option('无音轨',''))
    else audio.value=String(player.getSelectedAudioStreamId())
    audio.disabled=audio.length<2
    subs.value=subtitle
  }
  refresh()

  // libmedia rejects simultaneous changes. Serialize the user's selections and
  // restore the actual stream IDs on failure without stopping playback.
  let queue=Promise.resolve()
  function change(task:()=>Promise<void>) {
    queue=queue.then(async()=>{
      if (controller.signal.aborted) return
      try {
        await task()
        if (!controller.signal.aborted) status.textContent=hint
      } catch {
        if (!controller.signal.aborted) status.textContent='切换失败，请检查轨道或文件格式。'
      } finally {
        if (!controller.signal.aborted) refresh()
      }
    })
  }
  // The clock may already show the target while the decoder is still seeking.
  // Serialize with stream changes and coalesce repeated key presses.
  let pending:bigint | undefined
  listen('seek','change',()=>{
    const target=BigInt(input('seek').value)
    pending=target
    change(async()=>{
      if (pending!==target) return
      try { await player.seek(target) }
      finally { if (pending===target) pending=undefined }
    })
  })
  async function select(id:string) {
    if (id!=='off') {
      await player.selectSubtitle(Number(id))
      if (controller.signal.aborted) return
      if (player.getSelectedSubtitleStreamId()!==Number(id)) throw Error('Subtitle unavailable')
    }
    player.setSubtitleEnable(id!=='off')
    subtitle=id
  }
  listen('audio','change',()=>{
    const id=Number(audio.value)
    change(async()=>{
      await player.selectAudio(id)
      if (player.getSelectedAudioStreamId()!==id) throw Error('Audio unavailable')
    })
  })
  listen('subs','change',()=>{
    const id=subs.value
    change(()=>select(id))
  })
  listen('addSub','click',()=>input('subFile').click())
  listen('subFile','change',()=>{
    const file=input('subFile').files?.[0]
    input('subFile').value=''
    if (!file) return
    change(async()=>{
      if (!/\.(srt|ass|ssa|vtt)$/i.test(file.name) || file.size>16*1024*1024) throw Error('Unsupported subtitle')
      const ids=new Set(player.getStreams().map(s=>s.id))
      await player.loadExternalSubtitle({source:file,title:'外挂 · '+file.name})
      if (controller.signal.aborted) return
      const added=player.getStreams().find(s=>s.codecparProxy.codecType===3 && !ids.has(s.id))
      if (!added) throw Error('Missing stream')
      await select(String(added.id))
    })
  })

  let lastMs=-1
  function repaint() {
    if (!enabled) return
    const ms=Number(player.currentTime)
    if (ms!==lastMs || canvas.width!==canvas.clientWidth || canvas.height!==canvas.clientHeight) {
      draw(canvas,cues,ms)
      lastMs=ms
    }
    frame=requestAnimationFrame(repaint)
  }
  function show(value:boolean) {
    cancelAnimationFrame(frame)
    enabled=value
    lastMs=-1
    toggle.textContent=value?'弹幕开':'弹幕关'
    toggle.setAttribute('aria-pressed',String(value))
    canvas.hidden=!value
    repaint()
  }
  show(false)
  const manual=online(media,controller.signal,xml=>{
    cues=parseXml(xml)
    show(true)
  })
  listen('addXml','click',()=>input('xmlFile').click())
  listen('xmlFile','change',()=>{
    const file=input('xmlFile').files?.[0]
    input('xmlFile').value=''
    if (file) manual()
    if (!file) return
    change(async()=>{
      if (file.size>8*1024*1024) throw Error('XML too large')
      const xml=await file.text()
      if (controller.signal.aborted) return
      cues=parseXml(xml)
      show(true)
    })
  })
  listen('toggle','click',()=>cues.length ? show(!enabled) : input('xmlFile').click())
  listen('volume','input',()=>player.setVolume(Number(volume.value)/100))

  // Preserve native select navigation. Return focus to the stage after a mouse
  // action so Space never reopens a file picker or repeats a previous stop.
  const screen=get('screen')
  const dock=get('dock')
  let idle=0
  // Keep the controls reachable while paused, using a menu, or navigating by keyboard.
  function reveal() {
    screen.classList.remove('quiet')
    clearTimeout(idle)
    idle=window.setTimeout(()=>{
      if (dock.matches(':hover,:focus-within') || document.querySelector('dialog[open]') ||
          get('pause').textContent==='继续') return
      screen.classList.add('quiet')
    },2400)
  }
  for (const event of ['pointermove','pointerdown','focusin']) listen('screen',event,reveal)
  window.addEventListener('keydown',reveal,{signal:controller.signal})
  listen('pause','click',reveal)
  reveal()
  screen.tabIndex=-1
  for (const id of ['audio','subs']) listen(id,'change',()=>screen.focus())
  screen.focus()
  screen.addEventListener('click',event=>{if (!dock.contains(event.target as Node)) screen.focus()},{signal:controller.signal})
  screen.addEventListener('dblclick',event=>{if (!dock.contains(event.target as Node)) get('full').click()},{signal:controller.signal})
  document.addEventListener('click',event=>{
    if (event.detail && event.target instanceof HTMLButtonElement) screen.focus()
  },{signal:controller.signal})
  window.addEventListener('keydown',event=>{
    if (document.querySelector('dialog[open]') || event.altKey || event.ctrlKey || event.metaKey || event.isComposing ||
        event.target instanceof HTMLSelectElement || (event.target instanceof HTMLButtonElement && event.code==='Space')) return
    const code=event.code
    if (!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Space','KeyF','KeyA','KeyS','KeyD'].includes(code)) return
    event.preventDefault()
    if (code.startsWith('Arrow')) {
      const horizontal=code==='ArrowLeft'||code==='ArrowRight'
      const field=horizontal ? input('seek') : volume
      const direction=code==='ArrowLeft'||code==='ArrowDown' ? -1 : 1
      field.value=String((horizontal ? Number(pending ?? player.currentTime) : Number(field.value))+direction*(horizontal?5000:5))
      field.dispatchEvent(new Event(horizontal?'change':'input'))
    } else if (!event.repeat) {
      if (code==='KeyA'||code==='KeyS') {
        const menu=code==='KeyA'?audio:subs
        if (menu.disabled) return
        menu.selectedIndex=(menu.selectedIndex+1)%menu.length
        menu.dispatchEvent(new Event('change'))
      } else get(code==='Space'?'pause':code==='KeyD'?'toggle':'full').click()
    }
  },{signal:controller.signal})
  return ()=>{
    clearTimeout(idle)
    screen.classList.remove('quiet')
    controller.abort()
    show(false)
    get('tools').hidden=true
  }
}
