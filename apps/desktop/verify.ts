// Executed only inside the opt-in hidden Electron integration window.
import type { Tracks } from './controls.ts'
const get=(id:string)=>document.getElementById(id)!
const key=(code:string)=>window.dispatchEvent(new KeyboardEvent('keydown',{code,cancelable:true}))
function upload(id:string,name:string,text:string) {
  const data=new DataTransfer()
  data.items.add(new File([text],name))
  const input=get(id) as HTMLInputElement
  input.files=data.files
  input.dispatchEvent(new Event('change'))
}
async function check(label:string, condition:()=>boolean) {
  const deadline=performance.now()+4000
  while (!condition()) {
    if (performance.now()>deadline) { console.log('CHECK failed '+label); throw Error('Assertion failed') }
    await new Promise(resolve=>setTimeout(resolve,50))
  }
  console.log('CHECK '+label)
}
export async function verify(player:Tracks) {
  const subs=get('subs') as HTMLSelectElement
  const audio=get('audio') as HTMLSelectElement
  const canvas=get('comments') as HTMLCanvasElement
  await check('playing',()=>Number(player.currentTime)>400)
  await check('streams',()=>audio.length===2 && subs.length===2)
  const initial=player.getSelectedAudioStreamId()
  key('KeyA')
  await check('audio',()=>player.getSelectedAudioStreamId()!==initial && Number(audio.value)===player.getSelectedAudioStreamId())
  key('KeyS')
  await check('embedded',()=>subs.value!=='off' && Number(subs.value)===player.getSelectedSubtitleStreamId())
  await check('embedded text',()=>get('video').innerText.includes('Embedded test'))
  upload('subFile','external.srt','1\n00:00:00,100 --> 00:00:19,000\nExternal test\n\n')
  await check('external',()=>subs.length===3 && subs.selectedIndex===2 && Number(subs.value)===player.getSelectedSubtitleStreamId())
  await check('external text',()=>get('video').innerText.includes('External test'))
  key('KeyS')
  await check('subtitles off',()=>subs.value==='off')
  await check('text cleared',()=>!get('video').innerText.includes('External test'))
  upload('subFile','external.ass',`[Script Info]
ScriptType: v4.00+
PlayResX: 320
PlayResY: 180

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,18,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.10,0:00:19.00,Default,,0,0,0,,ASS test
`)
  await check('ass text',()=>subs.length===4 && get('video').innerText.includes('ASS test'))
  upload('xmlFile','test.xml','<i><d p="'+Number(player.currentTime)/1000+',5,24,16777215">Test</d></i>')
  await check('overlay pixels',()=>!canvas.hidden && canvas.getContext('2d')!.getImageData(0,0,canvas.width,60).data.some(x=>x>0))
  key('KeyD')
  await check('overlay off',()=>!!canvas.hidden)
  key('KeyD')
  key('Space')
  await check('pause',()=>get('pause').textContent==='继续')
  key('Space')
  await check('resume',()=>get('pause').textContent==='暂停')
  const start=Number(player.currentTime)
  key('ArrowRight')
  await check('seek',()=>Number(player.currentTime)>start+4200)
  await check('overlay expired',()=>!canvas.hidden && !canvas.getContext('2d')!.getImageData(0,0,canvas.width,60).data.some(x=>x>0))
  key('ArrowLeft')
  await check('overlay restored',()=>Number(player.currentTime)<start+2000 && canvas.getContext('2d')!.getImageData(0,0,canvas.width,60).data.some(x=>x>0))
  key('ArrowRight')
  await check('seek again',()=>Number(player.currentTime)>start+4200)
  key('ArrowUp')
  await check('volume',()=> (get('volume') as HTMLInputElement).value==='85')
  get('stop').click()
}
