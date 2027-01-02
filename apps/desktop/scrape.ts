type Provider='tmdb'|'bangumi'
type Profile={id:string,provider:Provider,title:string,external:string,overview:string|null,score:number|null,votes:number|null,released:string,language:string,poster:string|null}
export type Metadata={
  titleLocked:boolean
  profile:{rows:Profile[],poster:string|null,backdrop:string|null}
  sources:{id:string,name:string,grants:Provider[]}[]
  revision:number,tmdb:boolean,localOnly:boolean,reviews:{provider:Provider,source:string,reason:string,candidates:Candidate[]}[]
}
type Candidate={id:string,title:string,external:string,reason:string}
const get=(id:string)=>document.getElementById(id)!
const button=(id:string)=>get(id) as HTMLButtonElement
const field=(id:string)=>get(id) as HTMLInputElement
const dialog=get('scraper') as HTMLDialogElement
const names={tmdb:'TMDB',bangumi:'Bangumi'}

export function metadata(row:{id:string,title:string,work:string|null,workTitle:string|null,recognition:string,episode:number|null},
  details:Metadata,refresh:()=>Promise<void>,displayPoster:(poster:string|null)=>void) {
  const {profile,sources,revision}=details
  const ratings=get('ratings')
  ratings.replaceChildren()
  // Browsing an alternate cached source is transient. It must never change the
  // chosen display defaults for the rest of the library or trigger a network call.
  function show(intro:Profile) {
    get('synopsis').textContent=intro.overview || '暂无简介'
    get('credit').textContent=[intro.title,intro.released,names[intro.provider],intro.external,intro.language].filter(Boolean).join(' · ')
    for (const child of Array.from(ratings.children))
      child.setAttribute('aria-pressed',String(child.id===intro.provider+'Rating'))
    displayPoster(intro.poster || profile.poster)
  }
  for (const profileEntry of profile.rows) {
    const badge=document.createElement('button')
    badge.id=profileEntry.provider+'Rating'
    badge.textContent=names[profileEntry.provider]+(profileEntry.score ? '  ★ '+profileEntry.score.toFixed(1) : ' · 暂无评分')
    badge.title='查看 '+profileEntry.title+' · '+profileEntry.external+(profileEntry.votes ? ' · '+profileEntry.votes+' 人评分':'')
    badge.onclick=()=>show(profileEntry)
    ratings.append(badge)
  }
  const intro=profile.rows.find(profileEntry=>profileEntry.overview) || profile.rows[0]
  get('overview').hidden=!intro
  if (intro) show(intro)
  else displayPoster(null)
  const pending=details.reviews[0]
  get('reviewNote').textContent=details.localOnly?'已保留本地信息，自动匹配会跳过此条目。':
    pending?'待确认 · '+pending.reason+'　点击核对候选查看详情。':''
  button('scrape').textContent=pending && !details.localOnly?'核对候选':'刮削资料'
  button('scrape').disabled=!sources.length
  button('scrape').onclick=()=>{
    const source=get('librarySource') as HTMLSelectElement
    source.replaceChildren(...sources.map(sourceEntry=>new Option(sourceEntry.name+' · '+sourceEntry.id.slice(0,6),sourceEntry.id)))
    if (pending && sources.some(sourceEntry=>sourceEntry.id===pending.source)) {
      source.value=pending.source
      field('provider').value=pending.provider
    }
    const results=get('candidates'),message=get('message')
    const selected=()=>sources[source.selectedIndex]
    const provider=()=>field('provider').value as Provider
    const prior=()=>profile.rows.find(profileEntry=>profileEntry.provider===provider())
    const allowed=()=>selected().grants.includes(provider())
    field('localTitle').value=row.title || ''
    button('unlockTitle').hidden=!details.titleLocked
    field('queryTitle').value=(details.titleLocked && row.title) || row.workTitle || (row.recognition!=='unknown'?row.title:'') || ''
    field('category').value=row.episode==null?'movie':'tv'
    get('scope').textContent=(row.work?'应用到已关联作品的所有分集':'仅应用到当前条目')+'，不改变匹配、手工标题或观看进度。'
    function reset() {
      results.replaceChildren()
      const missing=provider()==='tmdb' && !details.tmdb
      field('category').hidden=provider()==='bangumi'
      button('grant').textContent=allowed()?'撤销此源授权':'授权此源使用 '+names[provider()]
      get('permission').textContent=(allowed()?'已授权':'未授权')+(missing?' · 请先在设置中保存 TMDB 令牌':'')
      button('reload').disabled=!allowed() || missing
      message.textContent=prior()?'当前资料 · '+prior()!.title+' · '+prior()!.external:''
    }
    async function run<T>(action:string,extra:object,done:(result:T)=>Promise<void>|void) {
      const form=get('scrapeForm') as HTMLFieldSetElement
      if (form.disabled) return
      // Lock the form and suppress Escape while a mutation is in flight so the user
      // cannot submit another action or dismiss the dialog mid-request; always
      // release the lock in finally.
      form.disabled=button('dismiss').disabled=button('keepLocal').disabled=true
      dialog.oncancel=event=>event.preventDefault()
      message.textContent=action==='apply'?'正在下载资料和图片…':'正在处理…'
      try {
        const response=await fetch('scrape',{method:'POST',body:JSON.stringify({
          action,item:row.id,source:selected().id,provider:provider(),revision,...extra
        })})
        if (!response.ok) throw Error()
        await done(await response.json())
      } catch {
        message.textContent='请求失败。请检查来源授权、网络和凭据，或重新进入详情后再试。'
      } finally {
        form.disabled=button('dismiss').disabled=button('keepLocal').disabled=false
        dialog.oncancel=null
      }
    }
    function changeTitle(title:string|null) {
      if (title==='') {message.textContent='标题不能为空。';return}
      void run('title',{title},async()=>{
        dialog.close()
        await refresh()
        get('status').textContent=title===null?'已恢复识别标题。':'已保存本集标题。'
      })
    }
    button('saveTitle').onclick=()=>changeTitle(field('localTitle').value.trim())
    button('unlockTitle').onclick=()=>changeTitle(null)
    button('keepLocal').textContent=details.localOnly?'恢复自动匹配资格':'自动匹配跳过此条目'
    button('keepLocal').onclick=()=>run('local',{enable:!details.localOnly},async()=>{
      dialog.close()
      await refresh()
    })
    button('grant').onclick=()=>{
      const enable=!allowed()
      void run('grant',{enable},()=>{
        const sourceEntry=selected()
        sourceEntry.grants=enable?[...sourceEntry.grants,provider()]:sourceEntry.grants.filter(grant=>grant!==provider())
        reset()
      })
    }
    function find(force:boolean) {
      const title=field('queryTitle').value.trim()
      if (!title) {message.textContent='请先输入作品名。';return}
      results.replaceChildren()
      void run('search',{title,category:field('category').value,language:field('language').value,refresh:force},(hits:Candidate[])=>{
        message.textContent=hits.length?'请核对作品和编号。应用会替换当前服务的旧资料。':'没有找到候选。'
        showCandidates(hits)
      })
    }
    function showCandidates(hits:Candidate[]) {
        for (const hit of hits) {
          const line=document.createElement('div'),label=document.createElement('span')
          label.textContent=hit.title
          const note=document.createElement('small')
          const released=hit.reason.match(/released (\d{4})/)?.[1]
          note.textContent=[hit.external,released,hit.reason.includes('year conflict')?'年份冲突':'',
            hit.reason.includes('title differs')?'片名不同':'',hit.reason.includes('numbering')?'季集未核实':''].filter(Boolean).join(' · ')
          label.append(note)
          const apply=document.createElement('button')
          apply.textContent=prior()?.external===hit.external?'更新资料':'应用资料'
          apply.disabled=!allowed() || (provider()==='tmdb' && !details.tmdb)
          apply.onclick=()=>run('apply',{candidate:hit.id,previous:prior()?.id || ''},async({failed}:{failed:string[]})=>{
            dialog.close()
            await refresh()
            get('status').textContent=failed.length?'文字资料已更新，部分图片下载失败。':'已保存 '+names[provider()]+' 资料，可离线查看。'
          })
          line.append(label,apply)
          results.append(line)
        }
    }
    for (const id of ['librarySource','provider','category','language','queryTitle']) get(id).oninput=reset
    button('find').onclick=()=>find(false)
    button('reload').onclick=()=>find(true)
    field('queryTitle').onkeydown=event=>{if (event.key==='Enter' && !event.isComposing) find(false)}
    reset()
    if (pending && !details.localOnly && pending.source===source.value) {
      message.textContent=pending.reason
      showCandidates(pending.candidates)
    }
    dialog.showModal()
  }
}
