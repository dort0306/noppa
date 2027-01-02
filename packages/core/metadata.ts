import {extname} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import { networkFetch } from './network.cjs'
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { atomic } from './schema.ts'
import { enhance, localInput } from './enhance.ts'
import type { Reviewer } from './inference.ts'

/** Retry read-only operations only. Each attempt rechecks ownership and gets
 * its own timeout. Authentication and rate limits belong to the grant. */
export async function retryRead(verifyCurrent:()=>void,sendRequest:()=>Promise<Response>,
  signal?:AbortSignal,maxAttempts=3) {
  for (let attempt=1;;attempt++) {
    signal?.throwIfAborted()
    verifyCurrent()
    try {
      const response=await sendRequest()
      // Reuse the response only for transient read failures. A 4xx (other than
      // 408) is a final answer and must reach the caller's grant handling.
      if (attempt>=maxAttempts || ![408,500,502,503,504].includes(response.status)) return response
      await response.body?.cancel()
    } catch {
      if (attempt>=maxAttempts) throw Error('Metadata unavailable')
    }
    await wait(250*2**(attempt-1),undefined,{signal})
  }
}

export type Provider = 'bangumi'|'tmdb'
// Desktop credentials live only in memory. The CLI retains its environment fallback.
const credentialsByDatabase=new WeakMap<DatabaseSync,string>()
export function tmdbToken(db:DatabaseSync) {
  return credentialsByDatabase.get(db) || process.env.NOPPA_TMDB_TOKEN
}
export function setTmdbToken(db:DatabaseSync,tokenValue:string) {
  if (tokenValue) credentialsByDatabase.set(db,tokenValue)
  else credentialsByDatabase.delete(db)
  // Invalidate outstanding replies and release only authentication failures, not 429s.
  db.prepare(`UPDATE grants SET token=lower(hex(randomblob(16))),
    until_ms=CASE WHEN until_ms=? THEN 0 ELSE until_ms END WHERE provider='tmdb'`).run(Number.MAX_SAFE_INTEGER)
}

/** Test only the current credential. No library identifiers or titles are sent. */
export async function validateTmdbToken(db:DatabaseSync,request=networkFetch) {
  const tokenValue=tmdbToken(db)
  if (!tokenValue) return 'missing'
  try {
    const response=await request('https://api.themoviedb.org/3/authentication',{
      headers:{Authorization:'Bearer '+tokenValue},signal:AbortSignal.timeout(12000),redirect:'error'
    })
    // A concurrent credential replacement invalidates this validation result.
    if (tmdbToken(db)!==tokenValue) return 'changed'
    if (response.status===401 || response.status===403) return 'invalid'
    if (response.status===429) return 'limited'
    if (response.ok && (await response.json() as {success?:boolean}).success===true) return 'valid'
  } catch (error) {
    // Only expose a coarse failure category, never proxy URLs or request headers.
    const errorCode=(error as NodeJS.ErrnoException)?.code
    if (errorCode==='NOPPA_PROXY_LOOKUP') return 'proxyLookup'
    if (errorCode==='NOPPA_PROXY_REQUEST') return 'proxyRequest'
  }
  return 'unavailable'
}
export function authorize(db:DatabaseSync,source:string,provider:Provider,enable:boolean) {
  if (!['bangumi','tmdb'].includes(provider) || typeof enable!=='boolean') throw Error('Invalid grant')
  // Rotate the grant even on reauthorization to discard all earlier responses.
  if (enable) db.prepare(`INSERT INTO grants VALUES(?,?,?,0) ON CONFLICT(source,provider)
    DO UPDATE SET token=excluded.token,until_ms=0`).run(source,provider,randomUUID())
  else db.prepare('DELETE FROM grants WHERE source=? AND provider=?').run(source,provider)
  return {source,provider,enable}
}

export function localized(db:DatabaseSync,item:string,language:string) {
  const localizedRow = db.prepare(`SELECT i.id,coalesce(json_extract(t.value,'$'),m.title,i.title) title
    FROM items i LEFT JOIN locks t ON t.item=i.id AND t.field='title'
    LEFT JOIN locks l ON l.item=i.id AND l.field='match'
    LEFT JOIN candidates c ON c.id=json_extract(l.value,'$')
    LEFT JOIN metadata m ON m.provider=c.provider AND m.external=c.external AND m.language=?
    WHERE i.id=?`).get(language,item)
  if (!localizedRow) throw Error('Unknown item')
  return localizedRow
}

export type Hit = {id:number,name?:string,name_cn?:string,title?:string,original_name?:string,original_title?:string,date?:string,release_date?:string,first_air_date?:string}

type ParsedTitle={raw:string,fields:{kind:string,value:string,start:number,end:number}[]}

/** Compare only provider aliases with local evidence. Never send the raw stem or
 * remove digits, season markers or arbitrary punctuation to force a match. */
export function checkedTitle(hit:Hit,title:string,parsed:ParsedTitle):string|undefined {
  const providerAliases=[hit.name,hit.name_cn,hit.title,hit.original_name,hit.original_title]
    .filter((alias):alias is string=>typeof alias==='string' && !!alias.trim() && alias.length<=160 &&
      !/[\\/\x00-\x1f]/u.test(alias))
  if (providerAliases.includes(title)) return title
  const normalizationKey=(value:string)=>value.normalize('NFKC').toLowerCase()
    .replace(/[\s._・·]+/gu,' ').trim()
  const normalizedTitle=normalizationKey(title)
  if (!normalizedTitle) return
  const equivalent=providerAliases.find(alias=>normalizationKey(alias)===normalizedTitle)
  if (equivalent) return equivalent

  // Expand only to the nearest classified fields around this span. The whole
  // remaining segment must match a provider alias, never just a substring.
  const titleSpan=parsed.fields.find(field=>field.kind==='title' && field.value===title)
  if (!titleSpan || parsed.raw.slice(titleSpan.start,titleSpan.end)!==title) return
  // Start with the full stem and shrink toward the candidate span, stopping at
  // any classified field that would make the remaining segment ambiguous.
  let expandedStart=0,end=parsed.raw.length-extname(parsed.raw).length
  for (const field of parsed.fields) {
    if (field===titleSpan) continue
    if (field.end<=titleSpan.start) expandedStart=Math.max(expandedStart,field.end)
    else if (field.start>=titleSpan.end) end=Math.min(end,field.start)
    else return
  }
  const expandedSegment=parsed.raw.slice(expandedStart,end).replace(/^[\s._[\]()-]+|[\s._[\]()-]+$/gu,'')
  if (expandedSegment.length>160 || expandedSegment.length<=title.length) return
  return providerAliases.find(alias=>normalizationKey(alias)===normalizationKey(expandedSegment))
}

/** Share direct-ID lookups with revalidation, scoped to the authorized source. */
export function detailKey(sourceId:string,provider:Provider,category:string,language:string,providerId:number) {
  return JSON.stringify([sourceId,provider,category,language,'#'+providerId,null,'id'])
}

/** Search with validated filename evidence or an explicitly submitted title.
 * Scanning and browsing never trigger a provider request. */
export async function search(db:DatabaseSync,itemId:string,sourceId:string,provider:Provider,
  language:string,category:'tv'|'movie'='tv',request=networkFetch,refresh=false,
  signal?:AbortSignal,reviewer?:Reviewer,manualTitle?:string,onQuery?:(title:string)=>void,
  eligible?:()=>boolean) {
  if (!['zh-CN','ja-JP','en-US'].includes(language) || !['tv','movie'].includes(category))
    throw Error('Invalid filters')
  const readGrant = () => db.prepare('SELECT * FROM grants WHERE source=? AND provider=? AND until_ms<=?')
    .get(sourceId,provider,Date.now())
  if (!['bangumi','tmdb'].includes(provider) || typeof refresh!=='boolean') throw Error('Invalid search')
  // An explicitly typed query needs a current binding, but not a completed parser job.
  // Never substitute the raw filename if the user leaves the field blank.
  const readCurrentInput=()=>manualTitle===undefined ? localInput(db,itemId,sourceId) :
    db.prepare(`SELECT e.id,e.id evidence,i.revision currentRevision,i.season,i.episode
      FROM items i JOIN bindings b ON i.id=b.item JOIN evidence e ON e.asset=b.asset
      JOIN locations l USING(source,path,asset) WHERE i.id=? AND i.archived=0 AND e.source=?
      ORDER BY e.id LIMIT 1`).get(itemId,sourceId)
  const searchInput=readCurrentInput()
  if (!searchInput) throw Error('No title evidence')
  const inferenceGeneration=()=>db.prepare('SELECT token FROM inference_grant').get()?.token
  const inferenceTokenAtStart=inferenceGeneration()
  const grantTokenAtStart=readGrant()?.token
  const titleDecision=inferenceTokenAtStart && manualTitle===undefined
    ? await enhance(db,itemId,sourceId,signal,reviewer) : undefined
  // A pending review cannot be bypassed by a concurrent cache lookup or a second search.
  const assertCurrent=()=>{
    const currentInput=readCurrentInput()
    if (signal?.aborted || (eligible && !eligible()) || inferenceGeneration()!==inferenceTokenAtStart ||
        currentInput?.id!==searchInput.id ||
        currentInput?.currentRevision!==searchInput.currentRevision) throw Error('Stale metadata')
  }
  assertCurrent()
  if (titleDecision && ['running','stale','cancelled','conflict','invalid'].includes(titleDecision.status))
    throw Error('Title review required')
  const parsedFilename:ParsedTitle=manualTitle===undefined?JSON.parse(String(searchInput.parsed)):{raw:'',fields:[]}
  const parsedFields=parsedFilename.fields
  const searchTitle = manualTitle?.trim() ?? titleDecision?.title ?? String(searchInput.title)
  onQuery?.(searchTitle)
  const parsedYear = parsedFields.find(field=>field.kind==='year')?.value
  if (!searchTitle || searchTitle.length>160 || /[\\/\0]/.test(searchTitle) ||
      (manualTitle===undefined && (searchTitle.includes(':') ||
        (!titleDecision?.title && !parsedFields.some(field=>field.kind==='title' && field.value===searchTitle)))))
    throw Error('Unsafe title')
  // Keep search results source-local, never infer shared identity from a query.
  // A numeric title is still a title. Only explicit manual #IDs use the detail endpoint.
  const directProviderId=manualTitle!==undefined && /^#[1-9]\d{0,9}$/.test(searchTitle)
    ? Number(searchTitle.slice(1)):null
  const cacheKey=directProviderId?detailKey(sourceId,provider,category,language,directProviderId)
    :JSON.stringify([sourceId,provider,category,language,searchTitle,parsedYear])
  const cachedSearch=refresh?undefined:db.prepare('SELECT * FROM search_cache WHERE key=?').get(cacheKey)
  const activeGrant=readGrant()
  if (!cachedSearch && (!activeGrant || activeGrant.token!==grantTokenAtStart))
    throw Error('Provider disabled or paused')
  const isBangumi = provider==='bangumi'
  const tmdbCredential = tmdbToken(db)
  if (!cachedSearch && !isBangumi && !tmdbCredential) throw Error('Missing TMDB credential')
  const headers:Record<string,string> = {'User-Agent':'dort0306/noppa/1.0 (https://github.com/dort0306/noppa)',
    'Content-Type':'application/json'}
  if (!isBangumi) headers.Authorization='Bearer '+tmdbCredential
  async function requestProvider(url:string,body?:string) {
    // The Windows proxy can deliver a successful Bangumi search after the old
    // 15-second deadline. Give that POST longer but cap the number of attempts.
    const slowBangumiSearch=process.platform==='win32' && isBangumi && !!body
    const response=await retryRead(()=>{
      assertCurrent()
      if (readGrant()?.token!==activeGrant!.token) throw Error('Grant expired')
    },()=>{
      const timeout=AbortSignal.timeout(slowBangumiSearch?30000:15000)
      return request(url,{method:body?'POST':'GET',body,headers,redirect:'error',
        signal:signal?AbortSignal.any([signal,timeout]):timeout})
    },signal,slowBangumiSearch?2:3)
    // Authentication pauses the grant indefinitely; rate limiting honors
    // Retry-After (seconds or HTTP date) with a conservative one-minute fallback.
    if ([401,429].includes(response.status)) {
      const retryAfter = response.headers.get('retry-after') || '60'
      const pauseUntil = /^\d+$/.test(retryAfter) ? Date.now()+Number(retryAfter)*1000 : Date.parse(retryAfter)
      db.prepare('UPDATE grants SET until_ms=? WHERE token=?').run(
        response.status===401?Number.MAX_SAFE_INTEGER:pauseUntil || Date.now()+60000,activeGrant!.token)
    }
    if (!response.ok) throw Error('Provider status '+response.status)
    return await response.json() as Hit & {data:Hit[],results:Hit[]}
  }
  const queryParameters = new URLSearchParams({query:searchTitle,language})
  const providerResult = cachedSearch ? undefined : directProviderId
    ? await requestProvider(isBangumi?'https://api.bgm.tv/v0/subjects/'+directProviderId :
      'https://api.themoviedb.org/3/'+category+'/'+directProviderId+'?language='+language)
    : isBangumi ? await requestProvider('https://api.bgm.tv/v0/search/subjects?limit=5',
      JSON.stringify({keyword:searchTitle,filter:{type:[2]}})) :
      await requestProvider('https://api.themoviedb.org/3/search/'+category+'?'+queryParameters)
  if (!cachedSearch && directProviderId && providerResult?.id!==directProviderId) throw Error('Wrong provider object')
  const hits:Hit[] = cachedSearch ? JSON.parse(String(cachedSearch.hits))
    : directProviderId ? [providerResult!] : (isBangumi?providerResult!.data:providerResult!.results).slice(0,5)
  const uniqueHitsByProviderId = new Map(hits.filter(hit=>Number.isSafeInteger(hit.id)&&hit.id>0)
    .map(hit=>[hit.id,hit]))
  // Manual lookup defers the detail request until the user applies a candidate.
  if (manualTitle===undefined && !cachedSearch && uniqueHitsByProviderId.size===1) {
    const providerId = [...uniqueHitsByProviderId.keys()][0]
    const providerDetail = await requestProvider(isBangumi?'https://api.bgm.tv/v0/subjects/'+providerId :
      'https://api.themoviedb.org/3/'+category+'/'+providerId+'?language='+language)
    if (providerDetail.id!==providerId) throw Error('Wrong provider object')
    uniqueHitsByProviderId.set(providerId,providerDetail)
  }
  return atomic(db,()=>{
    assertCurrent()
    // Recheck the grant, item revision and exact evidence inside the write
    // transaction; a response obtained before any of them changed is discarded.
    if ((!cachedSearch && readGrant()?.token!==activeGrant!.token) ||
        !db.prepare(`SELECT 1 FROM items i JOIN bindings b ON i.id=b.item
      JOIN evidence e ON e.asset=b.asset JOIN locations l USING(source,path,asset)
      WHERE i.id=? AND i.revision=? AND e.id=?`).get(itemId,searchInput.currentRevision,searchInput.evidence))
      throw Error('Stale metadata')
    // Save only fields needed to recompute per-item conflicts. Do not cache empty results.
    if (!cachedSearch && uniqueHitsByProviderId.size) {
      const compactHits=Array.from(uniqueHitsByProviderId.values(),
        ({id,name,name_cn,title,original_name,original_title,date,first_air_date,release_date})=>
        ({id,name,name_cn,title,original_name,original_title,date,first_air_date,release_date}))
      db.prepare('INSERT OR REPLACE INTO search_cache VALUES(?,?,?)')
        .run(cacheKey,JSON.stringify(compactHits),Date.now())
    }
    const candidateIds:string[]=[]
    for (const hit of uniqueHitsByProviderId.values()) {
      const candidateTitle = isBangumi && language==='zh-CN' && hit.name_cn || hit.name || hit.title
      if (typeof candidateTitle!=='string' || !candidateTitle.trim()) continue
      const externalId = (isBangumi?'subject':category)+':'+hit.id
      const releaseDate = hit.date || hit.first_air_date || hit.release_date
      const reviewReasons = [uniqueHitsByProviderId.size>1?'ambiguous':'review']
      if (releaseDate && /^\d{4}/.test(releaseDate)) reviewReasons.push('released '+releaseDate.slice(0,4))
      if (parsedYear && releaseDate && !releaseDate.startsWith(parsedYear)) reviewReasons.push('year conflict')
      if (parsedYear && !releaseDate) reviewReasons.push('year unknown')
      if (!checkedTitle(hit,searchTitle,parsedFilename)) reviewReasons.push('title differs')
      if (searchInput.season!=null || searchInput.episode!=null) reviewReasons.push('numbering unverified')
      const existingCandidate=cachedSearch && db.prepare(`SELECT id FROM candidates WHERE item=? AND evidence=? AND
        provider=? AND external=? AND language=? AND title=? AND reason=? ORDER BY rowid DESC`)
        .get(itemId,searchInput.evidence,provider,externalId,language,candidateTitle,
          JSON.stringify(reviewReasons))
      if (existingCandidate) { candidateIds.push(String(existingCandidate.id)); continue }
      const candidateId = randomUUID()
      db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
        candidateId,itemId,searchInput.evidence,provider,externalId,language,candidateTitle,null,null,
        JSON.stringify(reviewReasons),searchInput.currentRevision)
      if (!cachedSearch) db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?,?,?,?)')
        .run(provider,externalId,language,candidateTitle,Date.now())
      candidateIds.push(candidateId)
    }
    return candidateIds
  })
}
