const {networkFetch,networkScope}=require('../../packages/core/network.cjs')
// Keep token-bearing roots in Electron's main process. Never follow redirects
// or let a search result replace the configured origin.
function serviceRoot(addressInput) {
  const serviceUrl=new URL(addressInput.trim())
  const isLoopback=networkScope(serviceUrl)==='loopback'
  // Plain HTTP is tolerated only for loopback. Credentials in the URL, query
  // strings and fragments are rejected so they cannot bypass this check or leak.
  if ((serviceUrl.protocol!=='https:' && !(isLoopback && serviceUrl.protocol==='http:')) ||
      serviceUrl.username || serviceUrl.password || serviceUrl.search || serviceUrl.hash)
    throw Error('Invalid service root')
  serviceUrl.pathname=serviceUrl.pathname.replace(/\/+$/,'')+'/'
  return serviceUrl.href
}

const isValidProviderId=value=> (typeof value==='string' || Number.isSafeInteger(value)) &&
  /^[1-9]\d{0,18}$/.test(String(value))
async function danmu(serviceSettings,action,data,request=networkFetch) {
  if (!serviceSettings.address || (action==='auto' && !serviceSettings.auto)) return null
  const serviceOrigin=serviceRoot(serviceSettings.address)
  async function readResponse(route,body) {
    const response=await request(new URL('api/v2/'+route,serviceOrigin),{
      redirect:'error',signal:AbortSignal.timeout(12000),
      ...(body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {})
    })
    if (!response.ok) throw Error('Unavailable')
    let receivedBytes=0
    const chunks=[]
    for await (const chunk of response.body) {
      receivedBytes+=chunk.byteLength
      if (receivedBytes>8*1024*1024) throw Error('Response too large')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  const loadEpisodeComments=episodeId=>readResponse('comment/'+episodeId+'?format=xml')
  if (action==='load' && isValidProviderId(data.id)) return loadEpisodeComments(data.id)
  const title=typeof data.title==='string' ? data.title.trim() : ''
  if (!title || title.length>256 || /[\\/]/.test(title)) throw Error('Invalid title')
  const {season,episode}=data
  const hasEpisode=Number.isSafeInteger(episode) && episode>=0
  if (action==='search' || (action==='auto' && hasEpisode && season==null)) {
    const query=new URLSearchParams({anime:title})
    if (hasEpisode) query.set('episode',String(episode))
    const result=JSON.parse(await readResponse('search/episodes?'+query))
    const episodeRows=[]
    for (const anime of result.animes) {
      for (const episodeEntry of anime.episodes || []) {
        if (isValidProviderId(episodeEntry.episodeId))
          episodeRows.push({id:String(episodeEntry.episodeId),
            title:String(anime.animeTitle || ''),label:String(episodeEntry.episodeTitle || '')})
        if (episodeRows.length>=10000) break
      }
      if (episodeRows.length>=10000) break
    }
    if (action==='search') return episodeRows
    // Automatic seasonless matching requires one unique normalized title and
    // returns nothing for ambiguous results; the caller then falls back to manual selection.
    const normalizeTitle=value=>value.normalize('NFKC').trim().toLowerCase()
    const matchingIds=new Set(episodeRows.filter(row=>
      normalizeTitle(row.title)===normalizeTitle(title)).map(row=>row.id))
    return matchingIds.size===1 ? loadEpisodeComments([...matchingIds][0]) : null
  }
  if (action!=='auto') throw Error('Unknown operation')
  const zeroPad=value=>String(value).padStart(2,'0')
  const fileName=hasEpisode && Number.isSafeInteger(season)
    ? title+' S'+zeroPad(season)+'E'+zeroPad(episode) : title
  const result=JSON.parse(await readResponse('match',{fileName}))
  const episodeId=result.matches?.[0]?.episodeId
  return result.success===true && result.isMatched===true && result.matches.length===1 &&
    isValidProviderId(episodeId) ? loadEpisodeComments(episodeId) : null
}
module.exports={serviceRoot,danmu}
