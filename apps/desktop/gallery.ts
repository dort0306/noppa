import {sourceCards} from './sources.ts'
import { cover } from './detail.ts'
import { invoke, settings, type Media } from './online.ts'

const sections=[
  ['home','首页','M3 10L12 3L21 10V21H15V14H9V21H3Z'],
  ['continue','继续观看','M12 3A9 9 0 1 0 12.01 3M12 7V12L16 14'],
  ['movies','电影','M3 4H21V20H3ZM7 4V20M17 4V20M3 9H7M3 15H7M17 9H21M17 15H21'],
  ['series','剧集','M3 6H21V19H3ZM8 2L12 6L16 2M8 22H16'],
  ['files','文件','M2 5H10L12 8H22V20H2Z'],
  ['review','待确认','M12 3A9 9 0 1 0 12.01 3M9 9Q12 4 15 9Q16 11 12 13V14M12 17V17.2'],
  ['excluded','已排除','M3 3L21 21M10 6Q16 4 22 12L19 16M5 8L2 12Q8 21 16 18'],
  ['sources','媒体源','M3 14L6 5H18L21 14V20H3ZM3 14H21M16 17H18'],
  ['jobs','任务','M2 12H7L10 3L14 21L17 12H22'],
  ['settings','设置','M3 7H10M14 7H21M3 17H5M9 17H21M10 5H14V9H10ZM5 15H9V19H5Z']
]
const get=(id:string)=>document.getElementById(id)!
const button=(id:string)=>get(id) as HTMLButtonElement
const search=get('search') as HTMLInputElement
const list=get('list')
type Row=Media & {id:string,revision:number,franchise:string|null,workTitle:string|null,issue:string|null,episodeCount:number,work:string|null,filename:string,continuing:number,position_ms:number,watched:number,thumbnail:string,score:number|null,poster:string|null}
function element(tag:string,text:string,parent:HTMLElement,className='') {
  const child=document.createElement(tag)
  child.textContent=text
  child.className=className
  parent.append(child)
  return child
}
async function data<T>(url:string):Promise<T> {
  const response=await fetch(url)
  if (!response.ok) throw Error('Unavailable')
  return response.json()
}
export function gallery(smoke:boolean,select:(row:Row,label:string)=>Promise<void>) {
  let page=0,section='home',generation=0,rows=false
  const sidebar=document.querySelector('aside')!
  function view(player:boolean) {
    sidebar.hidden=get('gallery').hidden=player
    get('player').hidden=!player
  }
  function panel(title:string,description:string) {
    const container=element('div','',list,'panel')
    element('h3',title,container)
    element('p',description,container)
  }
  async function render() {
    // A newer render invalidates older responses; each async continuation checks
    // the ticket before mutating the DOM so stale sections cannot overwrite it.
    const version=++generation
    button('prev').disabled=button('next').disabled=true
    const query=search.value.trim()
    const browse=!['jobs','sources','settings','excluded'].includes(section)
    search.hidden=button('layout').hidden=!browse
    get('settings').hidden=section!=='settings'
    get('pages').hidden=true
    list.classList.toggle('rows',rows)
    get('content').scrollTop=0
    list.replaceChildren()
    if (section==='settings') return settings()
    if (section==='excluded') return panel('已排除','当前媒体库尚未提供排除管理。')
    if (!browse) {
      await sourceCards(list,()=>version===generation,section==='jobs')
      if (section==='sources' || version!==generation) return
      const results=await data<{name:string,state:string}[]>(section)
      if (version!==generation) return
      for (const row of results) panel(row.name,String(row.state))
      if (!results.length) panel(section==='jobs'?'暂无任务':'暂无媒体源','可通过左下角添加媒体源。')
      return
    }
    const items=await data<Row[]>('items?'+new URLSearchParams({section,q:query,offset:String(page*48)}))
    if (version!==generation) return
    if (!items.length) panel(query?'没有匹配的条目':'这里还没有内容',query?'请尝试其他关键词。':'可添加媒体源，或切换到其他分类。')
    const boxes=new Map<Row,HTMLInputElement>()
    const chosen=()=>Array.from(boxes).filter(([,box])=>box.checked).map(([{id,revision}])=>({id,revision}))
    let update=()=>{}
    if (section==='review' && items.length) {
      const sources=await data<{id:string,name:string,providers:{provider:string,allowed:boolean,paused:boolean,missing:boolean}[]}[]>('sources')
      if (version!==generation) return
      const bar=element('nav','',list,'reviewActions')
      const all=element('button','全选本页',bar)
      const scope=element('select','',bar) as HTMLSelectElement
      scope.setAttribute('aria-label','重试媒体源与资料源')
      for (const source of sources) for (const provider of source.providers) {
        if (provider.allowed && !provider.paused && !provider.missing)
          scope.add(new Option(source.name+' · '+source.id.slice(0,6)+' · '+provider.provider,source.id+':'+provider.provider))
      }
      if (!scope.length) scope.add(new Option('请先在媒体源授权',''))
      const retry=element('button','重试所选',bar) as HTMLButtonElement
      const local=element('button','仅保留本地信息',bar) as HTMLButtonElement
      const note=element('small','',bar)
      let busy=false
      update=()=>{
        const selectedCount=chosen().length
        all.textContent=selectedCount===boxes.size?'取消全选':'全选本页'
        retry.disabled=busy || !selectedCount || !scope.value
        local.disabled=busy || !selectedCount
        note.textContent=busy?'处理中…':'已选 '+selectedCount+' 项 · 只重试指定媒体源内的条目'
      }
      all.onclick=()=>{
        const select=chosen().length!==boxes.size
        for (const box of boxes.values()) box.checked=select
        update()
      }
      async function submit(action:string) {
        const rows=chosen(),[source,provider]=scope.value.split(':')
        busy=true
        update()
        try {
          const response=await fetch('scrape',{method:'POST',body:JSON.stringify({action,source,provider,rows})})
          if (!response.ok) throw Error()
          const result=await response.json()
          if (version!==generation) return
          // Resolving every item on a later page would leave that page empty.
          if (rows.length===items.length && page) page--
          await render()
          get('notice').textContent=action==='localSelection'?'已保留本地信息 · '+rows.length+' 项':
            '已匹配 '+result.matched+' · 待确认 '+result.review+' · 失败 '+result.failed+' · 跳过 '+(result.skipped+rows.length-result.total)
        } catch {
          busy=false
          update()
          note.textContent='处理失败，请核对授权并刷新待确认列表。'
        }
      }
      retry.onclick=()=>void submit('retrySelection')
      local.onclick=()=>void submit('localSelection')
    }
    let group='',grid=list
    for (const row of items.slice(0,48)) {
      const heading=section==='home' ? query ? '搜索结果' : row.continuing ? '继续观看':'最近添加' : '媒体条目'
      if (group!==heading) {
        group=heading
        if (section==='home') element('h3',group,list)
        grid=element('div','',list,'grid')
      }
      const title=(section==='files' && row.filename) || row.franchise || (section==='series' && row.workTitle) || row.title || row.filename || '未命名'
      const label=row.episode==null ? '电影 / 未分集' : (row.season==null?'':'S'+row.season+' · ')+'第 '+row.episode+' 集'
      const cell=section==='review'?element('div','',grid,'reviewItem'):grid
      if (section==='review') {
        const box=element('input','',cell) as HTMLInputElement
        box.type='checkbox'
        box.setAttribute('aria-label','选择 '+title+' '+label)
        box.onchange=()=>update()
        boxes.set(row,box)
      }
      const entry=element('button','',cell,'tile')
      const art=element('span',Array.from(title)[0],entry,'art')
      void cover(art,row)
      if (row.score) element('mark','★ '+row.score.toFixed(1),art)
      if (row.continuing || row.watched) element('em',row.watched?'已看':'续播 '+Math.floor(row.position_ms/60000)+':'+String(Math.floor(row.position_ms/1000)%60).padStart(2,'0'),art)
      element('b',title,entry)
      element('small',section==='review' ? row.issue || '尚未匹配' :
        section==='series' && row.episodeCount>1 ? row.episodeCount+' 集 · '+label : label,entry)
      entry.title=title+' · '+label
      entry.onclick=async()=>{
        if (!entry.isConnected) return
        view(true)
        await select(row,entry.title)
      }
    }
    update()
    get('pages').hidden=!page && items.length<=48
    button('prev').disabled=page===0
    button('next').disabled=items.length<=48
    get('number').textContent=String(page+1)
    if (smoke && version===1) list.querySelector('button')?.click()
  }
  function refresh() {
    void render().catch(()=>{
      get('notice').textContent='无法读取媒体库。'
      if (smoke) console.log('desktop-fail')
    })
  }
  for (const [key,label,path] of sections) {
    const item=element('button','',get('sections'))
    item.innerHTML='<svg viewBox="0 0 24 24"><path d="'+path+'"/></svg>'
    item.append(label)
    if (key===section) item.className='active'
    item.onclick=()=>{
      get('sections').querySelector('.active')?.classList.remove('active')
      item.className='active'
      section=key
      rows=key==='files' || key==='review'
      button('layout').textContent=rows?'海报视图':'列表视图'
      get('heading').textContent=label
      page=0
      search.value=''
      refresh()
    }
  }
  button('prev').onclick=()=>{page--;refresh()}
  button('next').onclick=()=>{page++;refresh()}
  button('layout').onclick=()=>{
    rows=!rows
    button('layout').textContent=rows?'海报视图':'列表视图'
    refresh()
  }
  search.oninput=()=>{page=0;refresh()}
  button('back').onclick=()=>{view(false);refresh()}
  button('add').onclick=async()=>{
    button('add').disabled=true
    get('notice').textContent='请选择目录，确认后将扫描该媒体源。'
    try {
      const report=await invoke<false | {state:string,directories:number}>('folder')
      get('notice').textContent=report ? '扫描目录 '+report.directories+' · '+({complete:'完成',offline:'源离线',partial:'部分目录不可访问',cancelled:'已取消'}[report.state] || '扫描失败') : ''
      refresh()
    } catch { get('notice').textContent='无法添加或扫描媒体源。' }
    finally {button('add').disabled=false}
  }
  refresh()
}
