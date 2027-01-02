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
  const deadline=performance.now()+(['?providers','?batch'].includes(location.search)?80000:4000)
  while (!condition()) {
    if (performance.now()>deadline) { console.log('CHECK failed '+label); throw Error('Assertion failed') }
    await new Promise(resolve=>setTimeout(resolve,50))
  }
  console.log('CHECK '+label)
}
export async function verifyDetail() {
  const click=(selector:string)=>document.querySelector<HTMLElement>(selector)!.click()
  const image=(selector:string)=>(document.querySelector<HTMLImageElement>(selector)?.naturalWidth || 0)>0
  await check('thumbnail',()=>image('#poster img') && image('#backdrop img'))
  click('#seasons button:last-child')
  await check('season two',()=>get('episodeLabel').textContent?.startsWith('第 2 季')===true && get('episodes').children.length===1)
  // Import an original in-memory poster through the actual file input.
  const canvas=document.createElement('canvas')
  canvas.width=480
  canvas.height=720
  const ctx=canvas.getContext('2d')!
  const sky=ctx.createLinearGradient(0,0,0,720)
  sky.addColorStop(0,'#101836')
  sky.addColorStop(.7,'#376795')
  sky.addColorStop(1,'#ffa06b')
  ctx.fillStyle=sky
  ctx.fillRect(0,0,480,720)
  ctx.fillStyle='#ffdb92'
  ctx.beginPath()
  ctx.arc(320,256,95,0,Math.PI*2)
  ctx.fill()
  ctx.fillStyle='white'
  for (let i=1;i<=150;i++) ctx.fillRect(i*71%480,i*i*17%500,2,2)
  ctx.font='bold 66px sans-serif'
  ctx.fillText('星海航线',48,575)
  const blob=await new Promise<Blob>(resolve=>canvas.toBlob(result=>resolve(result!)))
  const data=new DataTransfer()
  data.items.add(new File([blob],'cover.png',{type:'image/png'}))
  const file=get('coverFile') as HTMLInputElement
  file.files=data.files
  file.dispatchEvent(new Event('change'))
  await check('custom poster',()=>image('#poster img[src^="data:"]'))
  click('#seasons button:first-child')
  await check('season one',()=>get('episodes').children.length===3)
  click('#episodes button:nth-child(2)')
  await check('episode two',()=>get('episodeLabel').textContent?.endsWith('第 2 集')===true && image('#poster img[src^="data:"]') && image('#episodes img'))
  await new Promise(resolve=>setTimeout(resolve,300))
  console.log('test-detail')
  await new Promise(resolve=>setTimeout(resolve,650))
}

export async function verify(player:Tracks) {
  const subtitleSelect=get('subs') as HTMLSelectElement
  const audioSelect=get('audio') as HTMLSelectElement
  const canvas=get('comments') as HTMLCanvasElement
  await check('playing',()=>Number(player.currentTime)>400)
  if (location.search==='?details') {
    console.log('test-dock')
    await check('controls hidden',()=>getComputedStyle(get('dock')).opacity==='0')
    get('screen').dispatchEvent(new PointerEvent('pointermove'))
    await check('controls visible',()=>getComputedStyle(get('dock')).opacity==='1')
    console.log('test-fullscreen')
    await check('fullscreen controls',()=>document.fullscreenElement===get('screen') && get('dock').getBoundingClientRect().bottom<=innerHeight)
    key('KeyF')
    await check('exit fullscreen',()=>!document.fullscreenElement)
  }
  await check('streams',()=>audioSelect.length===2 && subtitleSelect.length===2)
  const initial=player.getSelectedAudioStreamId()
  key('KeyA')
  await check('audio',()=>player.getSelectedAudioStreamId()!==initial && Number(audioSelect.value)===player.getSelectedAudioStreamId())
  key('KeyS')
  await check('embedded',()=>subtitleSelect.value!=='off' && Number(subtitleSelect.value)===player.getSelectedSubtitleStreamId())
  await check('embedded text',()=>get('video').innerText.includes('Embedded test'))
  upload('subFile','external.srt','1\n00:00:00,100 --> 00:00:19,000\nExternal test\n\n')
  await check('external',()=>subtitleSelect.length===3 && subtitleSelect.selectedIndex===2 && Number(subtitleSelect.value)===player.getSelectedSubtitleStreamId())
  await check('external text',()=>get('video').innerText.includes('External test'))
  key('KeyS')
  await check('subtitles off',()=>subtitleSelect.value==='off')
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
  await check('ass text',()=>subtitleSelect.length===4 && get('video').innerText.includes('ASS test'))
  upload('xmlFile','test.xml','<i><d p="'+Number(player.currentTime)/1000+',5,24,16777215">Test</d></i>')
  await check('overlay pixels',()=>!canvas.hidden && canvas.getContext('2d')!.getImageData(0,0,canvas.width,60).data.some(channel=>channel>0))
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
  await check('overlay expired',()=>!canvas.hidden && !canvas.getContext('2d')!.getImageData(0,0,canvas.width,60).data.some(channel=>channel>0))
  key('ArrowLeft')
  await check('overlay restored',()=>Number(player.currentTime)<start+2000 && canvas.getContext('2d')!.getImageData(0,0,canvas.width,60).data.some(channel=>channel>0))
  key('ArrowRight')
  await check('seek again',()=>Number(player.currentTime)>start+4200)
  key('ArrowUp')
  await check('volume',()=> (get('volume') as HTMLInputElement).value==='85')
  get('stop').click()
  if (location.search==='?details') {
    await check('resume card',()=>get('screen').hidden===true && get('play').textContent?.includes('继续播放')===true)
    get('back').click()
    await check('gallery cover',()=>document.querySelectorAll('#list .art img[src^="data:"]').length===4)
    console.log('desktop-pass')
  }
}

// Only submit a fixed public test title from the isolated media fixture.
export async function verifyProviders(offline:boolean) {
  const dialog=get('scraper') as HTMLDialogElement
  const form=get('scrapeForm') as HTMLFieldSetElement
  const ready=()=>!form.disabled
  const image=(id:string)=>(get(id).querySelector('img')?.naturalWidth || 0)>0
  if (!offline) {
    for (const [provider,external] of [['bangumi','subject:400602'],['tmdb','tv:209867']]) {
      get('scrape').click()
      const select=get('provider') as HTMLSelectElement
      select.value=provider
      select.dispatchEvent(new Event('input'))
      const query=get('queryTitle') as HTMLInputElement
      query.value='葬送のフリーレン'
      query.dispatchEvent(new Event('input'))
      ;(get('category') as HTMLSelectElement).value='tv'
      get('grant').click()
      await check(provider+' grant',()=>ready() && !get('reload').hasAttribute('disabled'))
      get('find').click()
      await check(provider+' candidates',()=>ready())
      const hit=Array.from(get('candidates').children).find(element=>element.textContent?.includes(external))
      if (!hit) {console.log('CHECK failed candidate');throw Error('No expected title')}
      hit.querySelector('button')!.click()
      await check(provider+' applied',()=>ready() && !dialog.open && image('poster'))
      get('scrape').click()
      get('grant').click()
      await check(provider+' revoked',()=>ready() && get('reload').hasAttribute('disabled'))
      dialog.close()
    }
  }
  await check('both ratings',()=>get('ratings').children.length===2 && (get('ratings').textContent?.split('★').length===3))
  await check('cached images',()=>image('poster') && image('backdrop') && get('poster').querySelector('img')!.src!==get('backdrop').querySelector('img')!.src)
  await check('overview',()=>(get('synopsis').innerText.length>30))
  const tmdb=get('poster').querySelector('img')!.src
  get('bangumiRating').click()
  await check('bangumi overview and cover',()=>get('credit').innerText.includes('Bangumi') && get('synopsis').innerText.length>30 && image('poster') && get('poster').querySelector('img')!.src!==tmdb)
  get('tmdbRating').click()
  await check('tmdb overview and cover',()=>get('credit').innerText.includes('TMDB') && image('poster') && get('poster').querySelector('img')!.src===tmdb)
  if (offline) {
    console.log('test-profile')
    await new Promise(resolve=>setTimeout(resolve,750))
  }
  get('back').click()
  await check('library artwork',()=>!!get('list').querySelector('mark') && (get('list').querySelector('img')?.naturalWidth || 0)>0)
  console.log('desktop-pass')
}

export async function verifyToken() {
  document.querySelector<HTMLElement>('#sections button:last-child')!.click()
  const status=()=>get('tokenState').textContent
  const input=get('tmdbToken') as HTMLInputElement
  if (location.search==='?tokenSave') {
    await check('no saved token',()=>status()==='未配置')
    input.value='Bearer noppa-fixture-only'
    get('saveToken').click()
    await check('encrypted token',()=>status()==='已加密保存' && !input.value)
  } else {
    await check('reopened token',()=>status()==='已加密保存' && !input.value)
    if (!(await (await fetch('credential')).json()).configured) throw Error('Not loaded')
    get('clearToken').click()
    await check('removed token',()=>status()==='未配置')
  }
  console.log('desktop-pass')
}

// The live fixture has two works and three movies, two of which must stay local.
export async function verifyBatch() {
  const find=(selector:string)=>document.querySelector<HTMLElement>(selector)
  const nav=(name:string)=>Array.from(get('sections').querySelectorAll('button')).find(button=>button.textContent===name)!.click()
  const tmdb='[data-provider="tmdb"] '
  nav('待确认')
  await check('initial queue',()=>document.querySelectorAll('.reviewItem').length===5)
  for (const cell of Array.from(document.querySelectorAll('.reviewItem'))) {
    if (cell.textContent?.includes('Local')) cell.querySelector('input')!.click()
  }
  find('.reviewActions button:last-of-type')!.click()
  await check('batch local only',()=>document.querySelectorAll('.reviewItem').length===3)
  nav('设置')
  await check('model initially disabled',()=>get('modelState').innerText.includes('已关闭') && !(get('qwen') as HTMLInputElement).checked)
  if (get('modelState').innerText.includes('已安装')) {
    get('qwen').click()
    await check('model enabled',()=>get('modelState').innerText.includes('剩余 100'))
    get('qwen').click()
    await check('model disabled',()=>get('modelState').innerText.includes('已关闭'))
  }
  await check('credential available',()=>get('tokenState').textContent==='使用环境变量')
  get('validateToken').click()
  await check('credential accepted',()=>get('tokenState').textContent==='验证通过')
  nav('媒体源')
  await check('authorization offered',()=>!!find(tmdb+'[data-action="grant"]'))
  find(tmdb+'[data-action="grant"]')!.click()
  await check('automatic opt in',()=>!!find(tmdb+'[data-action="auto"]:enabled'))
  find(tmdb+'[data-action="auto"]')!.click()
  await check('automatic completed',()=>!!find(tmdb+'small')?.innerText.includes('完成'))
  if (!find(tmdb+'small')?.innerText.includes('已匹配 2')) {
    console.log('CHECK unexpected totals')
    throw Error('Unexpected matches')
  }
  find('[data-action="scan"]')!.click()
  await check('scan skipped existing',()=>!!find(tmdb+'small')?.innerText.includes('跳过 4'))
  nav('剧集')
  await check('one series',()=>document.querySelectorAll('#list .tile').length===1 && !!find('#list .tile small')?.innerText.includes('2 集'))
  find('#list .tile')!.click()
  await check('franchise tabs',()=>get('franchises').innerText.includes('Demo series') && get('episodes').children.length===1)
  find('#franchises button:last-child')!.click()
  await check('switch work',()=>get('workTitle').innerText==='Part 2')
  get('scrape').click()
  const title=get('localTitle') as HTMLInputElement
  title.value='16bit的感动 ANOTHER LAYER'
  get('saveTitle').click()
  await check('manual title',()=>get('workTitle').innerText.startsWith('16bit'))
  get('scrape').click()
  get('unlockTitle').click()
  await check('unlock title',()=>get('workTitle').innerText==='Part 2')
  get('back').click()
  nav('待确认')
  await check('review queue',()=>!!find('#list .tile small')?.innerText.includes('年份'))
  find('.reviewActions button')!.click()
  find('.reviewActions button:nth-of-type(2)')!.click()
  await check('retry selected',()=>get('notice').textContent?.includes('待确认 1')===true)
  find('#list .tile')!.click()
  await check('review reason',()=>get('scrape').textContent==='核对候选')
  get('scrape').click()
  const query=get('queryTitle') as HTMLInputElement
  query.value='#27205'
  query.dispatchEvent(new Event('input'))
  get('find').click()
  await check('manual id lookup',()=>get('candidates').innerText.includes('movie:27205') && !(get('scrapeForm') as HTMLFieldSetElement).disabled)
  const hit=Array.from(get('candidates').children).find(element=>element.textContent?.includes('movie:27205'))
  if (!hit) throw Error('Missing movie')
  hit.querySelector('button')!.click()
  await check('manual movie confirmation',()=>!get('scraper').hasAttribute('open') && get('credit').innerText.includes('movie:27205'))
  get('back').click()
  await check('review resolved',()=>get('list').innerText.includes('没有内容'))
  nav('媒体源')
  await check('manual run available',()=>!!find(tmdb+'[data-action="run"]:enabled'))
  find(tmdb+'[data-action="run"]')!.click()
  await check('batch skipped all',()=>!!find(tmdb+'small')?.innerText.includes('跳过 5'))
  find(tmdb+'[data-action="revoke"]')!.click()
  await check('automatic revoked',()=>!!find(tmdb+'[data-action="grant"]'))
  find(tmdb+'[data-action="recheck"]')!.click()
  await check('offline recheck',()=>!!find(tmdb+'small')?.innerText.includes('已核对 3'))
  console.log('desktop-pass')
}
