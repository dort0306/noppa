import { invoke,type Media } from './online.ts'
import {metadata,type Metadata} from './scrape.ts'

type Art={id:string,work:string|null,thumbnail:string|null,poster?:string|null}
type Episode=Media & Art & {workTitle:string|null,position_ms:number|null,watched:number}
type FileInfo={name:string,available:boolean,picture:string,audio:number,subs:number}
type Details=Metadata & {members:{id:string,title:string,work:string,name:string,target:string}[],files:FileInfo[],cuts:{id:string,label:string}[]}
type Selected=(episode:Episode,label:string)=>void
const get=(id:string)=>document.getElementById(id)!
const button=(id:string)=>get(id) as HTMLButtonElement
const cut=get('cut') as HTMLSelectElement
const file=get('coverFile') as HTMLInputElement
let generation=0
let current:Episode|undefined
let notify:Selected

/** Display user artwork first, then the analysis thumbnail, then the text fallback. */
export async function cover(frame:HTMLElement,row:Art) {
  const key=row.work || row.id
  const ticket=crypto.randomUUID()
  frame.dataset.key=ticket
  const url=await invoke<string|null>('cover',{id:key}).catch(()=>null)
  if (frame.dataset.key!==ticket) return
  // The renderer only reads locally cached bytes. User covers always win.
  const choices=[url,row.poster && 'art?id='+row.poster,row.thumbnail].filter(Boolean) as string[]
  if (!choices.length) return
  const img=new Image()
  img.alt=''
  img.loading='lazy'
  img.onerror=()=>{if (choices.length) img.src=choices.shift()!;else img.remove()}
  img.src=choices.shift()!
  frame.prepend(img)
}

function episodeName(row:Episode) {
  return row.episode==null ? row.title || '未分集' : '第 '+row.episode+' 集'
}
function seasonName(value:number|null) {
  return value==null?'未标季':value===0?'特别篇':'第 '+value+' 季'
}
function state(row:Episode) {
  if (row.watched) return '已看完'
  const ms=row.position_ms || 0
  return ms>0 ? '续播 '+Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0') : '未观看'
}
async function request<T>(route:string,id:string):Promise<T> {
  const response=await fetch(route+'?item='+encodeURIComponent(id))
  if (!response.ok) throw Error('Unavailable')
  return response.json()
}

// Each selected episode owns its version list. Never reuse an edition ID or
// resume checkpoint from the previous episode during a slow response.
export async function showDetail(id:string,selected:Selected) {
  const version=++generation
  const previousCut=current?.id===id ? cut.value : ''
  notify=selected
  current=undefined
  for (const buttonId of ['play','native','chooseCover','scrape']) button(buttonId).disabled=true
  cut.hidden=true
  get('franchises').replaceChildren()
  get('episodes').replaceChildren()
  get('seasons').replaceChildren()
  const [rows,details]=await Promise.all([request<Episode[]>('episodes',id),request<Details>('details',id)])
  if (generation!==version) return
  const row=rows.find(item=>item.id===id)
  if (!row) throw Error('Missing item')
  current=row
  const title=(details.titleLocked && row.title) || row.workTitle || row.title || '未命名'
  const label=row.episode==null ? (row.workTitle ? episodeName(row):'电影 / 未分集') :
    [row.season==null?'':seasonName(row.season),episodeName(row)].filter(Boolean).join(' · ')
  get('workTitle').textContent=title
  get('episodeLabel').textContent=label
  get('meta').textContent=[state(row),details.cuts.length+' 个版本',details.files.length+' 个文件'].join('　·　')
  get('files').replaceChildren()
  for (const info of details.files) {
    const line=document.createElement('div')
    line.textContent=[info.name,info.picture,info.picture ? info.audio+' 音轨 · '+info.subs+' 字幕':'',info.available?'':'不可用'].filter(Boolean).join('　')
    line.title=line.textContent
    get('files').append(line)
  }
  const poster=get('poster'),backdrop=get('backdrop')
  backdrop.replaceChildren()
  const preview=row.thumbnail || (row.work && rows.find(episode=>episode.thumbnail)?.thumbnail) || null
  metadata(row,details,async()=>{await refreshDetail()},id=>{
    poster.textContent=Array.from(title)[0]
    void cover(poster,{...row,poster:id,thumbnail:preview})
  })
  const wide=details.profile.backdrop
  backdrop.dataset.key=''
  if (wide || preview || details.profile.poster) {
    const image=new Image()
    image.src=wide?'art?id='+wide:preview || 'art?id='+details.profile.poster
    image.alt=''
    image.onerror=()=>image.remove()
    backdrop.append(image)
  } else void cover(backdrop,row)
  cut.replaceChildren(...details.cuts.map(cutOption=>new Option(cutOption.label,cutOption.id)))
  if (previousCut && details.cuts.some(cutOption=>cutOption.id===previousCut)) cut.value=previousCut
  cut.hidden=details.cuts.length<2
  button('play').textContent=row.watched?'▶　重新播放':row.position_ms?'▶　继续播放':'▶　播放'
  button('chooseCover').disabled=false
  // Switching works reloads the complete detail instead of sharing episode or playback state.
  let group='',bar=get('franchises')
  for (const member of details.members) {
    if (group!==member.id) {
      group=member.id
      bar=document.createElement('nav')
      get('franchises').append(bar)
      const name=document.createElement('strong')
      name.textContent=member.title
      bar.append(name)
    }
    const tab=document.createElement('button')
    tab.textContent=member.name
    tab.setAttribute('aria-pressed',String(member.work===row.work))
    tab.onclick=()=>choose(member.target)
    bar.append(tab)
  }
  get('series').hidden=rows.length<2 && row.episode==null
  get('groupLabel').textContent=row.work?'分集':rows.length>1?'关联分集候选':'分集'
  if (!get('series').hidden) {
    for (const season of new Set(rows.map(episode=>episode.season))) {
      const tab=document.createElement('button')
      tab.textContent=seasonName(season)
      tab.setAttribute('aria-pressed',String(row.season===season))
      tab.onclick=()=>choose(rows.find(episode=>episode.season===season)!.id)
      get('seasons').append(tab)
    }
    for (const item of rows.filter(episode=>episode.season===row.season)) {
      const tile=document.createElement('button')
      tile.setAttribute('aria-current',String(item.id===id))
      const frame=document.createElement('span')
      frame.textContent=item.episode==null?'▶':String(item.episode).padStart(2,'0')
      if (item.thumbnail) {
        const img=new Image()
        img.loading='lazy'
        img.alt=''
        img.onerror=()=>img.remove()
        img.src=item.thumbnail
        frame.append(img)
      }
      const name=document.createElement('b'),caption=document.createElement('small')
      name.textContent=episodeName(item)
      caption.textContent=state(item)
      tile.append(frame,name,caption)
      tile.title=item.title+' · '+name.textContent
      tile.onclick=()=>choose(item.id)
      get('episodes').append(tile)
    }
  }
  selected(row,title+' · '+label)
}
function choose(id:string) {
  get('status').textContent=''
  void showDetail(id,notify).catch(()=>{get('status').textContent='无法读取分集。'})
}
export function refreshDetail() {
  if (current) return showDetail(current.id,notify)
}

button('chooseCover').onclick=()=>file.click()
file.onchange=async()=>{
  const source=file.files?.[0],row=current
  file.value=''
  if (!source || !row) return
  try {
    // Re-encode the center crop locally, dropping embedded metadata and source paths.
    if (source.size>16*1024*1024 || !['image/jpeg','image/png','image/webp'].includes(source.type)) throw Error()
    const image=await createImageBitmap(source)
    const canvas=document.createElement('canvas')
    canvas.width=480
    canvas.height=720
    const scale=Math.max(480/image.width,720/image.height)
    const scaledWidth=image.width*scale,scaledHeight=image.height*scale
    canvas.getContext('2d')!.drawImage(image,(480-scaledWidth)/2,(720-scaledHeight)/2,scaledWidth,scaledHeight)
    image.close()
    await invoke('saveCover',{id:row.work || row.id,url:canvas.toDataURL('image/jpeg',0.9)})
    // A slow save must not refresh a detail view that now belongs to another episode.
    if (current===row) await refreshDetail()
  } catch {get('status').textContent='无法保存封面，请选择 16 MiB 以内的 JPG、PNG 或 WebP。'}
}
