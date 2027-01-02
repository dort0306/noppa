type ProviderState={
  provider:string,allowed:boolean,automatic:boolean,paused:boolean,missing:boolean,state?:string,
  progress?:{supplemented?:number,corrected?:number,total:number,processed:number,matched:number,review:number,failed:number,skipped:number}
}
type Source={id:string,name:string,state:string,providers:ProviderState[]}
const states:Record<string,string>={online:'在线',offline:'离线',new:'未扫描',failed:'失败，请检查授权、令牌和网络',
  waiting:'限流中，到期自动重试',queued:'排队中',running:'匹配中',complete:'完成',cancelled:'已取消',partial:'部分目录不可访问'}

/** Poll only while a visible task is active. Never infer opt-in from a saved token. */
export async function sourceCards(list:HTMLElement,valid:()=>boolean,jobs:boolean) {
  const notice=document.getElementById('notice')!
  let serial=0
  async function update() {
    // Only the latest request may replace the cards; an older response can arrive
    // after a section switch and must not overwrite the new view.
    const version=++serial
    const response=await fetch('sources')
    if (!response.ok) throw Error()
    const sources:Source[]=await response.json()
    if (!valid() || version!==serial) return
    const fragment=document.createDocumentFragment()
    let active=false
    function node(parent:Node,tag:string,text:string) {
      const child=document.createElement(tag)
      child.textContent=text
      parent.appendChild(child)
      return child
    }
    if (!jobs) node(fragment,'p','每个媒体源单独授权。批量匹配会发送解析出的片名和类型。开启自动匹配会立即运行，此后每次完整扫描结束再运行。复核已刮削时先查缓存，资料不足时向已授权服务按作品编号补查，跳过人工更正。')
    if (!jobs && !sources.length) node(fragment,'p','请先添加媒体源。')
    for (const source of sources) {
      if (jobs && !source.providers.some(provider=>provider.state)) continue
      const card=node(fragment,'article','')
      card.className='panel sourceCard'
      const head=node(card,'header','')
      node(head,'strong',source.name+' · '+source.id.slice(0,6)+'　'+(states[source.state] || source.state))
      function action(parent:HTMLElement,provider:string,key:string,label:string,disabled=false) {
        const button=node(parent,'button',label) as HTMLButtonElement
        button.dataset.action=key
        button.disabled=disabled
        button.onclick=async()=>{
          button.disabled=true
          try {
            const result=await fetch('batch?'+new URLSearchParams({source:source.id,provider,action:key}),{method:'POST'})
            if (!result.ok) throw Error()
            const report=await result.json()
            notice.textContent=key==='scan'?'扫描 · '+(states[report.state] || report.state):''
            await update()
          } catch {notice.textContent='操作失败，请检查授权、令牌或稍后重试。';button.disabled=false}
        }
      }
      if (!jobs) action(head,'tmdb','scan','重新扫描')
      for (const provider of source.providers) {
        if (jobs && !provider.state) continue
        const busy=provider.state==='waiting'||provider.state==='running'||provider.state==='queued'
        active ||= busy
        const group=node(card,'div','')
        group.dataset.provider=provider.provider
        const bar=node(group,'nav','')
        node(bar,'strong',provider.provider==='bangumi'?'Bangumi':'TMDB')
        if (!jobs) {
          action(bar,provider.provider,provider.allowed?'revoke':'grant',provider.allowed?'撤销授权':'允许联网')
          action(bar,provider.provider,provider.automatic?'manual':'auto',provider.automatic?'关闭自动匹配':'开启自动匹配',!provider.automatic && (!provider.allowed||provider.missing||provider.paused||busy))
        }
        if (busy) action(bar,provider.provider,'stop','取消任务')
        else {
          action(bar,provider.provider,'run','批量匹配',!provider.allowed||provider.missing||provider.paused)
          action(bar,provider.provider,'recheck','复核已刮削')
        }
        const progress=provider.progress
        const text=[provider.missing?'请在设置中保存 TMDB 令牌':provider.paused?'授权暂停，请检查令牌或稍后重试':'',
          provider.state?states[provider.state]:'',progress?progress.processed+'/'+progress.total+(progress.corrected==null?'　已匹配 '+progress.matched:'　已核对 '+progress.matched+'　已更正 '+progress.corrected+'　联网补查 '+(progress.supplemented??0))+'　待确认 '+progress.review+'　跳过 '+progress.skipped+'　失败 '+progress.failed:''].filter(Boolean)
        node(group,'small',text.join(' · '))
      }
    }
    list.querySelector('.batchCards')?.remove()
    const wrapper=document.createElement('section')
    wrapper.className='batchCards'
    wrapper.append(fragment)
    list.prepend(wrapper)
    if (active) setTimeout(()=>{if (valid() && version===serial) void update().catch(()=>{notice.textContent='无法获取匹配进度。'})},900)
  }
  await update()
}
