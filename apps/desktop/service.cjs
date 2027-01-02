const {networkFetch,networkScope}=require('../../packages/core/network.cjs')
// Keep token-bearing roots in Electron's main process. Never follow redirects
// or let a search result replace the configured origin.
function serviceRoot(address) {
  const url=new URL(address.trim())
  const local=networkScope(url)==='loopback'
  if ((url.protocol!=='https:' && !(local && url.protocol==='http:')) ||
      url.username || url.password || url.search || url.hash) throw Error('Invalid service root')
  url.pathname=url.pathname.replace(/\/+$/,'')+'/'
  return url.href
}

const validId=value=> (typeof value==='string' || Number.isSafeInteger(value)) && /^[1-9]\d{0,18}$/.test(String(value))
async function danmu(settings,action,data,request=networkFetch) {
  if (!settings.address || (action==='auto' && !settings.auto)) return null
  const root=serviceRoot(settings.address)
  async function read(route,body) {
    const response=await request(new URL('api/v2/'+route,root),{
      redirect:'error',signal:AbortSignal.timeout(12000),
      ...(body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {})
    })
    if (!response.ok) throw Error('Unavailable')
    let length=0
    const chunks=[]
    for await (const chunk of response.body) {
      length+=chunk.byteLength
      if (length>8*1024*1024) throw Error('Response too large')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  const load=id=>read('comment/'+id+'?format=xml')
  if (action==='load' && validId(data.id)) return load(data.id)
  const title=typeof data.title==='string' ? data.title.trim() : ''
  if (!title || title.length>256 || /[\\/]/.test(title)) throw Error('Invalid title')
  const {season,episode}=data
  const numbered=Number.isSafeInteger(episode) && episode>=0
  if (action==='search' || (action==='auto' && numbered && season==null)) {
    const query=new URLSearchParams({anime:title})
    if (numbered) query.set('episode',String(episode))
    const result=JSON.parse(await read('search/episodes?'+query))
    const rows=[]
    for (const anime of result.animes) {
      for (const entry of anime.episodes || []) {
        if (validId(entry.episodeId)) rows.push({id:String(entry.episodeId),title:String(anime.animeTitle || ''),label:String(entry.episodeTitle || '')})
        if (rows.length>=10000) break
      }
      if (rows.length>=10000) break
    }
    if (action==='search') return rows
    const key=s=>s.normalize('NFKC').trim().toLowerCase()
    const ids=new Set(rows.filter(row=>key(row.title)===key(title)).map(row=>row.id))
    return ids.size===1 ? load([...ids][0]) : null
  }
  if (action!=='auto') throw Error('Unknown operation')
  const pad=n=>String(n).padStart(2,'0')
  const fileName=numbered && Number.isSafeInteger(season) ? title+' S'+pad(season)+'E'+pad(episode) : title
  const result=JSON.parse(await read('match',{fileName}))
  const id=result.matches?.[0]?.episodeId
  return result.success===true && result.isMatched===true && result.matches.length===1 && validId(id) ? load(id) : null
}
module.exports={serviceRoot,danmu}
