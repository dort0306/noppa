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
export async function retryRead(check:()=>void,send:()=>Promise<Response>,signal?:AbortSignal,attempts=3) {
  for (let attempt=1;;attempt++) {
    signal?.throwIfAborted()
    check()
    try {
      const response=await send()
      if (attempt>=attempts || ![408,500,502,503,504].includes(response.status)) return response
      await response.body?.cancel()
    } catch {
      if (attempt>=attempts) throw Error('Metadata unavailable')
    }
    await wait(250*2**(attempt-1),undefined,{signal})
  }
}

export type Provider = 'bangumi'|'tmdb'
// Desktop credentials live only in memory. The CLI retains its environment fallback.
const credentials=new WeakMap<DatabaseSync,string>()
export function tmdbToken(db:DatabaseSync) {
  return credentials.get(db) || process.env.NOPPA_TMDB_TOKEN
}
export function setTmdbToken(db:DatabaseSync,value:string) {
  if (value) credentials.set(db,value)
  else credentials.delete(db)
  // Invalidate outstanding replies and release only authentication failures, not 429s.
  db.prepare(`UPDATE grants SET token=lower(hex(randomblob(16))),
    until_ms=CASE WHEN until_ms=? THEN 0 ELSE until_ms END WHERE provider='tmdb'`).run(Number.MAX_SAFE_INTEGER)
}

/** Test only the current credential. No library identifiers or titles are sent. */
export async function validateTmdbToken(db:DatabaseSync,request=networkFetch) {
  const token=tmdbToken(db)
  if (!token) return 'missing'
  try {
    const response=await request('https://api.themoviedb.org/3/authentication',{
      headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(12000),redirect:'error'
    })
    if (tmdbToken(db)!==token) return 'changed'
    if (response.status===401 || response.status===403) return 'invalid'
    if (response.status===429) return 'limited'
    if (response.ok && (await response.json() as {success?:boolean}).success===true) return 'valid'
  } catch (error) {
    // Only expose a coarse failure category, never proxy URLs or request headers.
    const code=(error as NodeJS.ErrnoException)?.code
    if (code==='NOPPA_PROXY_LOOKUP') return 'proxyLookup'
    if (code==='NOPPA_PROXY_REQUEST') return 'proxyRequest'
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
  const row = db.prepare(`SELECT i.id,coalesce(json_extract(t.value,'$'),m.title,i.title) title
    FROM items i LEFT JOIN locks t ON t.item=i.id AND t.field='title'
    LEFT JOIN locks l ON l.item=i.id AND l.field='match'
    LEFT JOIN candidates c ON c.id=json_extract(l.value,'$')
    LEFT JOIN metadata m ON m.provider=c.provider AND m.external=c.external AND m.language=?
    WHERE i.id=?`).get(language,item)
  if (!row) throw Error('Unknown item')
  return row
}

export type Hit = {id:number,name?:string,name_cn?:string,title?:string,original_name?:string,original_title?:string,date?:string,release_date?:string,first_air_date?:string}

type ParsedTitle={raw:string,fields:{kind:string,value:string,start:number,end:number}[]}

/** Compare only provider aliases with local evidence. Never send the raw stem or
 * remove digits, season markers or arbitrary punctuation to force a match. */
export function checkedTitle(hit:Hit,title:string,parsed:ParsedTitle):string|undefined {
  const names=[hit.name,hit.name_cn,hit.title,hit.original_name,hit.original_title]
    .filter((n):n is string=>typeof n==='string' && !!n.trim() && n.length<=160 && !/[\\/\x00-\x1f]/u.test(n))
  if (names.includes(title)) return title
  const key=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[\s._・·]+/gu,' ').trim()
  const normalized=key(title)
  if (!normalized) return
  const equivalent=names.find(n=>key(n)===normalized)
  if (equivalent) return equivalent

  // Expand only to the nearest classified fields around this span. The whole
  // remaining segment must match a provider alias, never just a substring.
  const span=parsed.fields.find(f=>f.kind==='title' && f.value===title)
  if (!span || parsed.raw.slice(span.start,span.end)!==title) return
  let start=0,end=parsed.raw.length-extname(parsed.raw).length
  for (const field of parsed.fields) {
    if (field===span) continue
    if (field.end<=span.start) start=Math.max(start,field.end)
    else if (field.start>=span.end) end=Math.min(end,field.start)
    else return
  }
  const segment=parsed.raw.slice(start,end).replace(/^[\s._[\]()-]+|[\s._[\]()-]+$/gu,'')
  if (segment.length>160 || segment.length<=title.length) return
  return names.find(n=>key(n)===key(segment))
}

/** Share direct-ID lookups with revalidation, scoped to the authorized source. */
export function detailKey(source:string,provider:Provider,category:string,language:string,id:number) {
  return JSON.stringify([source,provider,category,language,'#'+id,null,'id'])
}

/** Search with validated filename evidence or an explicitly submitted title.
 * Scanning and browsing never trigger a provider request. */
export async function search(db:DatabaseSync,item:string,source:string,provider:Provider,
  language:string,category:'tv'|'movie'='tv',request=networkFetch,refresh=false,signal?:AbortSignal,review?:Reviewer,manual?:string,onQuery?:(title:string)=>void,eligible?:()=>boolean) {
  if (!['zh-CN','ja-JP','en-US'].includes(language) || !['tv','movie'].includes(category)) throw Error('Invalid filters')
  const grant = () => db.prepare('SELECT * FROM grants WHERE source=? AND provider=? AND until_ms<=?')
    .get(source,provider,Date.now())
  if (!['bangumi','tmdb'].includes(provider) || typeof refresh!=='boolean') throw Error('Invalid search')
  // An explicitly typed query needs a current binding, but not a completed parser job.
  // Never substitute the raw filename if the user leaves the field blank.
  const readInput=()=>manual===undefined ? localInput(db,item,source) :
    db.prepare(`SELECT e.id,e.id evidence,i.revision currentRevision,i.season,i.episode
      FROM items i JOIN bindings b ON i.id=b.item JOIN evidence e ON e.asset=b.asset
      JOIN locations l USING(source,path,asset) WHERE i.id=? AND i.archived=0 AND e.source=?
      ORDER BY e.id LIMIT 1`).get(item,source)
  const input=readInput()
  if (!input) throw Error('No title evidence')
  const generation=()=>db.prepare('SELECT token FROM inference_grant').get()?.token
  const tokenAtStart=generation()
  const originalGrant=grant()?.token
  const decision=tokenAtStart && manual===undefined ? await enhance(db,item,source,signal,review) : undefined
  // A pending review cannot be bypassed by a concurrent cache lookup or a second search.
  const checkCurrent=()=>{
    const current=readInput()
    if (signal?.aborted || (eligible && !eligible()) || generation()!==tokenAtStart || current?.id!==input.id ||
        current?.currentRevision!==input.currentRevision) throw Error('Stale metadata')
  }
  checkCurrent()
  if (decision && ['running','stale','cancelled','conflict','invalid'].includes(decision.status))
    throw Error('Title review required')
  const parsed:ParsedTitle=manual===undefined?JSON.parse(String(input.parsed)):{raw:'',fields:[]}
  const fields=parsed.fields
  const title = manual?.trim() ?? decision?.title ?? String(input.title)
  onQuery?.(title)
  const year = fields.find(f=>f.kind==='year')?.value
  if (!title || title.length>160 || /[\\/\0]/.test(title) || (manual===undefined && (title.includes(':') ||
      (!decision?.title && !fields.some(f=>f.kind==='title' && f.value===title))))) throw Error('Unsafe title')
  // Keep search results source-local, never infer shared identity from a query.
  // A numeric title is still a title. Only explicit manual #IDs use the detail endpoint.
  const direct=manual!==undefined && /^#[1-9]\d{0,9}$/.test(title) ? Number(title.slice(1)):null
  const key=direct?detailKey(source,provider,category,language,direct):JSON.stringify([source,provider,category,language,title,year])
  const cached=refresh?undefined:db.prepare('SELECT * FROM search_cache WHERE key=?').get(key)
  const auth = grant()
  if (!cached && (!auth || auth.token!==originalGrant)) throw Error('Provider disabled or paused')
  const bgm = provider==='bangumi'
  const token = tmdbToken(db)
  if (!cached && !bgm && !token) throw Error('Missing TMDB credential')
  const headers:Record<string,string> = {'User-Agent':'dort0306/noppa/1.0 (https://github.com/dort0306/noppa)',
    'Content-Type':'application/json'}
  if (!bgm) headers.Authorization='Bearer '+token
  async function call(url:string,body?:string) {
    // The Windows proxy can deliver a successful Bangumi search after the old
    // 15-second deadline. Give that POST longer but cap the number of attempts.
    const slowSearch=process.platform==='win32' && bgm && !!body
    const response=await retryRead(()=>{
      checkCurrent()
      if (grant()?.token!==auth!.token) throw Error('Grant expired')
    },()=>{
      const timeout=AbortSignal.timeout(slowSearch?30000:15000)
      return request(url,{method:body?'POST':'GET',body,headers,redirect:'error',
        signal:signal?AbortSignal.any([signal,timeout]):timeout})
    },signal,slowSearch?2:3)
    if ([401,429].includes(response.status)) {
      const retry = response.headers.get('retry-after') || '60'
      const until = /^\d+$/.test(retry) ? Date.now()+Number(retry)*1000 : Date.parse(retry)
      db.prepare('UPDATE grants SET until_ms=? WHERE token=?').run(
        response.status===401?Number.MAX_SAFE_INTEGER:until || Date.now()+60000,auth!.token)
    }
    if (!response.ok) throw Error('Provider status '+response.status)
    return await response.json() as Hit & {data:Hit[],results:Hit[]}
  }
  const query = new URLSearchParams({query:title,language})
  const result = cached ? undefined : direct ? await call(bgm?'https://api.bgm.tv/v0/subjects/'+direct :
    'https://api.themoviedb.org/3/'+category+'/'+direct+'?language='+language) : bgm ? await call('https://api.bgm.tv/v0/search/subjects?limit=5',
    JSON.stringify({keyword:title,filter:{type:[2]}})) :
    await call('https://api.themoviedb.org/3/search/'+category+'?'+query)
  if (!cached && direct && result?.id!==direct) throw Error('Wrong provider object')
  const hits:Hit[] = cached ? JSON.parse(String(cached.hits)) : direct ? [result!] : (bgm?result!.data:result!.results).slice(0,5)
  const unique = new Map(hits.filter(h=>Number.isSafeInteger(h.id)&&h.id>0).map(h=>[h.id,h]))
  // Manual lookup defers the detail request until the user applies a candidate.
  if (manual===undefined && !cached && unique.size===1) {
    const id = [...unique.keys()][0]
    const detail = await call(bgm?'https://api.bgm.tv/v0/subjects/'+id :
      'https://api.themoviedb.org/3/'+category+'/'+id+'?language='+language)
    if (detail.id!==id) throw Error('Wrong provider object')
    unique.set(id,detail)
  }
  return atomic(db,()=>{
    checkCurrent()
    if ((!cached && grant()?.token!==auth!.token) || !db.prepare(`SELECT 1 FROM items i JOIN bindings b ON i.id=b.item
      JOIN evidence e ON e.asset=b.asset JOIN locations l USING(source,path,asset)
      WHERE i.id=? AND i.revision=? AND e.id=?`).get(item,input.currentRevision,input.evidence)) throw Error('Stale metadata')
    // Save only fields needed to recompute per-item conflicts. Do not cache empty results.
    if (!cached && unique.size) {
      const compact=Array.from(unique.values(),({id,name,name_cn,title,original_name,original_title,date,first_air_date,release_date})=>
        ({id,name,name_cn,title,original_name,original_title,date,first_air_date,release_date}))
      db.prepare('INSERT OR REPLACE INTO search_cache VALUES(?,?,?)').run(key,JSON.stringify(compact),Date.now())
    }
    const ids:string[]=[]
    for (const hit of unique.values()) {
      const name = bgm && language==='zh-CN' && hit.name_cn || hit.name || hit.title
      if (typeof name!=='string' || !name.trim()) continue
      const external = (bgm?'subject':category)+':'+hit.id
      const date = hit.date || hit.first_air_date || hit.release_date
      const reasons = [unique.size>1?'ambiguous':'review']
      if (date && /^\d{4}/.test(date)) reasons.push('released '+date.slice(0,4))
      if (year && date && !date.startsWith(year)) reasons.push('year conflict')
      if (year && !date) reasons.push('year unknown')
      if (!checkedTitle(hit,title,parsed)) reasons.push('title differs')
      if (input.season!=null || input.episode!=null) reasons.push('numbering unverified')
      const existing=cached && db.prepare(`SELECT id FROM candidates WHERE item=? AND evidence=? AND
        provider=? AND external=? AND language=? AND title=? AND reason=? ORDER BY rowid DESC`)
        .get(item,input.evidence,provider,external,language,name,JSON.stringify(reasons))
      if (existing) { ids.push(String(existing.id)); continue }
      const id = randomUUID()
      db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,item,input.evidence,provider,
        external,language,name,null,null,JSON.stringify(reasons),input.currentRevision)
      if (!cached) db.prepare('INSERT OR REPLACE INTO metadata VALUES(?,?,?,?,?)').run(provider,external,language,name,Date.now())
      ids.push(id)
    }
    return ids
  })
}
