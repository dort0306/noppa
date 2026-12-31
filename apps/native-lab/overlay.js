// Shared Vue controls. The host only accepts a fixed command vocabulary.
// All synthetic comments use media time, including paused and backward seeks.
window.mountOverlay = send => {
  const host = document.createElement('div')
  document.body.append(host)
  const state = Vue.reactive({time:0,duration:0,paused:false,enabled:true,volume:50})
  const style = document.createElement('style')
  style.textContent = `
    #danmu{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:10}
    #bar{position:fixed;bottom:14px;left:3%;right:3%;display:flex;align-items:center;
      gap:10px;padding:10px 14px;border-radius:12px;background:#121923;color:white;
      font:14px system-ui;z-index:11;font-variant-numeric:tabular-nums}
    #bar button{border:0;padding:7px;background:#283647;color:white;border-radius:6px;cursor:pointer}
    #bar input{accent-color:#58dfbe;min-width:30px}
    #bar button.on{color:#58dfbe}
    #bar.idle:not(:hover){opacity:0;pointer-events:none}
  `
  document.head.append(style)
  const fmt = ms => Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')
  Vue.createApp({setup:()=>({state,send,fmt}),template:`
    <canvas id="danmu"></canvas>
    <div id="bar">
      <button id="pauseButton" @click="send('pause')">{{state.paused?'播放':'暂停'}}</button>
      <span>{{fmt(state.time)}}</span>
      <input style="flex:1" aria-label="进度" type="range" min="0" :max="state.duration" :value="state.time" @change="send('seek',+$event.target.value)">
      <span>{{fmt(state.duration)}}</span>
      <input style="width:8%" aria-label="音量" type="range" min="0" max="100" v-model.number="state.volume" @input="send('volume',+$event.target.value)">
      <button @click="send('audio')">音轨</button><button @click="send('sub')">字幕</button>
      <button id="comments" :class="{on:state.enabled}" @click="state.enabled=!state.enabled">弹幕</button>
      <button @click="send('full')">全屏</button>
    </div>`}).mount(host)
  const canvas = document.getElementById('danmu')
  const ctx = canvas.getContext('2d')
  // Leave the lower subtitle region visible during uninterrupted playback.
  const bar = document.getElementById('bar')
  let idleTimer
  function wake() {
    bar.classList.remove('idle')
    clearTimeout(idleTimer)
    if (!state.paused) idleTimer=setTimeout(()=>bar.classList.add('idle'),2200)
  }
  for (const event of ['pointermove','pointerdown','keydown']) document.addEventListener(event,wake)
  Vue.watch(()=>state.paused,wake)
  wake()
  // Rasterize glyphs once. Repeatable 12-lane load avoids network dependencies.
  const stamps = Array.from({length:12},(_,i)=>{
    const stamp = document.createElement('canvas')
    stamp.width=260;stamp.height=30
    const c=stamp.getContext('2d')
    c.font='bold 18px Microsoft YaHei, sans-serif'
    c.lineWidth=3
    c.strokeStyle='#111827'
    c.fillStyle=['#ffffff','#7dfadd','#ffe780'][i%3]
    const label=['这一幕好漂亮！','Noppa · 弹幕同步','ここ好き！','再看一遍'][i%4]+'  '+(i+1)
    c.strokeText(label,3,22);c.fillText(label,3,22)
    return stamp
  })
  let received=performance.now(),frames=0,total=0,last=-1,gaps=0
  function draw(now) {
    requestAnimationFrame(draw)
    // Limit raster work on high-refresh displays without decoupling the media clock.
    if (last>=0 && now-last<15) return
    const w=innerWidth,h=innerHeight
    if (canvas.width!==w || canvas.height!==h) { canvas.width=w;canvas.height=h }
    ctx.clearRect(0,0,w,h)
    if (!state.enabled) { last=-1;return }
    const time=state.time+(state.paused?0:Math.min(100,now-received))
    for(let i=0;i<12;i++){
      const x=w-((time+i*1597)%(7000+i*137))/(7000+i*137)*(w+260)
      ctx.drawImage(stamps[i],Math.round(x),Math.round(i*h*0.052+6))
    }
    if (last>=0 && now-last>50) gaps++
    last=now
    frames++;total++
  }
  requestAnimationFrame(draw)
  document.addEventListener('keydown',e=>{
    if (e.target.tagName==='INPUT' || e.target.tagName==='BUTTON') return
    if (e.code==='Space') send('pause')
    if (e.code==='KeyF') send('full')
    if (e.code==='KeyD') state.enabled=!state.enabled
    if (e.code==='ArrowLeft'||e.code==='ArrowRight') send('seek',Math.max(0,Math.min(state.duration,state.time+(e.code==='ArrowLeft'?-5000:5000))))
  })
  return {
    update(s){ Object.assign(state,s);received=performance.now() },
    reset(){frames=gaps=0;last=-1},
    stats(){return {frames,gaps,total,enabled:state.enabled}}
  }
}
if(window.chrome?.webview){
  const bridge=window.chrome.webview
  const ui=mountOverlay((cmd,value)=>bridge.postMessage({cmd,value}))
  bridge.addEventListener('message',({data})=>{
    if(data.cmd==='reset') ui.reset()
    else if(data.cmd==='stats') bridge.postMessage({cmd:'stats',...ui.stats()})
    else ui.update(data)
  })
  bridge.postMessage({cmd:'ready'})
}
