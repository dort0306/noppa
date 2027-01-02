export type Media={recognition:string,title:string,season:number|null,episode:number|null}
type Config={configured:boolean,auto:boolean,unreadable:boolean}
type Match={id:string,title:string,label:string}
const get=(id:string)=>document.getElementById(id)!
const input=(id:string)=>get(id) as HTMLInputElement

export async function invoke<T>(action:string,data?:unknown):Promise<T> {
  const bridge=(window as unknown as {desktop:{invoke:(action:string,data:unknown)=>Promise<any>}}).desktop
  const response=await bridge.invoke(action,data)
  if (response?.failed) throw Error('Unavailable')
  return response
}

export async function settings() {
  const token=input('tmdbToken')
  async function configure(action:string) {
    const value=token.value.trim()
    if (action==='saveToken' && !value) { get('tokenState').textContent='请输入令牌。';return }
    token.value=''
    input('saveToken').disabled=input('clearToken').disabled=input('validateToken').disabled=true
    try {
      if (action==='validate') {
        get('tokenState').textContent='验证中…'
        const state:string=await (await fetch('validate-token',{method:'POST'})).json()
        get('tokenState').textContent=({valid:'验证通过',invalid:'令牌无效或已过期',limited:'请求受限，请稍后重试',
          proxyLookup:'无法读取 Windows 系统代理，请检查代理设置。',
          proxyRequest:'通过系统代理连接 TMDB 失败，请检查代理服务和线路。',
          changed:'令牌已更换，请重试',missing:'未配置'} as Record<string,string>)[state] || '无法连接 TMDB'
        return
      }
      const state=await invoke<{saved:boolean,configured:boolean,tokenError:boolean}>(action,action==='saveToken'?{value}:{})
      get('tokenState').textContent=state.tokenError?'读取令牌失败，请重新保存。':state.saved?'已加密保存':state.configured?'使用环境变量':'未配置'
    } catch {get('tokenState').textContent='保存或加载失败，请检查令牌及系统加密服务。'}
    finally {input('saveToken').disabled=input('clearToken').disabled=input('validateToken').disabled=false}
  }
  get('saveToken').onclick=()=>configure('saveToken')
  get('validateToken').onclick=()=>{
    if (token.value.trim()) {get('tokenState').textContent='请先保存新令牌。';return}
    void configure('validate')
  }
  get('clearToken').onclick=()=>configure('clearToken')
  await configure('token')
  const address=input('address'),auto=input('auto')
  async function update(action:string,clear=false) {
    try {
      const result=await invoke<Config>(action,{address:address.value.trim(),auto:auto.checked,clear})
      address.value=''
      address.placeholder=result.configured?'地址已加密保存，留空保持不变':'https://example.com/token'
      auto.checked=result.auto
      get('config').textContent=result.unreadable?'无法解密已保存的配置':result.configured?'已配置':'未配置'
    } catch { get('config').textContent='保存失败，请检查地址和系统加密服务。' }
  }
  get('save').onclick=()=>update('save')
  get('clear').onclick=()=>update('save',true)
  await update('settings')
}

/** One selection epoch per load. Local files and explicit searches override late matches. */
export function online(media:Media,signal:AbortSignal,apply:(xml:string)=>void) {
  const picker=get('picker') as HTMLDialogElement
  const keyword=input('keyword')
  const feedback=get('feedback')
  const results=get('results')
  let epoch=0
  const invalidate=()=>{epoch++}
  signal.addEventListener('abort',()=>{invalidate();picker.close();results.replaceChildren()})
  picker.addEventListener('close',invalidate,{signal})
  get('online').addEventListener('click',async()=>{
    invalidate()
    keyword.value=media.recognition==='unknown' ? '' : media.title || ''
    results.replaceChildren()
    input('lookup').disabled=true
    feedback.textContent='正在读取服务配置…'
    picker.showModal()
    const config=await invoke<Config>('settings')
    if (signal.aborted) return
    input('lookup').disabled=!config.configured
    feedback.textContent=config.configured?'搜索会把输入的片名发送到已配置的服务。':'请先返回媒体库，在设置中保存弹幕服务地址。'
  },{signal})
  get('lookup').addEventListener('click',async()=>{
    const title=keyword.value.trim()
    if (!title) return
    const current=++epoch
    results.replaceChildren()
    feedback.textContent='搜索中…'
    try {
      const rows=await invoke<Match[]>('search',{title})
      if (current!==epoch) return
      feedback.textContent=rows.length?'选择要加载的剧集。':'没有找到剧集。'
      for (const row of rows) {
        const button=document.createElement('button')
        button.textContent=row.title+' · '+row.label
        button.onclick=async()=>{
          const request=++epoch
          feedback.textContent='正在加载…'
          try {
            const xml=await invoke<string>('load',{id:row.id})
            if (request!==epoch) return
            apply(xml)
            picker.close()
          } catch { if (request===epoch) feedback.textContent='加载失败，原有弹幕已保留。' }
        }
        results.append(button)
      }
    } catch { if (current===epoch) feedback.textContent='搜索失败，请检查服务配置。' }
  },{signal})
  // An unparsed item can have its raw filename as its display title.
  if (media.title && media.recognition!=='unknown') {
    const {title,season,episode}=media
    void invoke<string|null>('auto',{title,season,episode}).then(xml=>{
      if (xml && !epoch) apply(xml)
    }).catch(()=>{if (!epoch) get('hint').textContent='自动弹幕加载失败，可手动搜索或加载本地 XML。'})
  }
  return invalidate
}
