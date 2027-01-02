import { networkFetch } from './network.cjs'
import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {atomic} from './schema.ts'
import {refresh} from './recognition.ts'
import {retryRead,tmdbToken,type Hit} from './metadata.ts'

type ImageData={url:string,id:string,mime:string,bytes?:Buffer}
type Subject=Hit & {
  seasons?:{season_number:number,episode_count:number}[],number_of_seasons?:number,
  summary?:string,overview?:string,rating?:{score:number,total:number},
  vote_average?:number,vote_count?:number,images?:{large:string},poster_path?:string,backdrop_path?:string
}
const agent={'User-Agent':'dort0306/noppa/1.0 (https://github.com/dort0306/noppa)'}
const clean=(value:unknown,max:number)=>typeof value==='string'?value.trim().slice(0,max):''
const imagePath=(path:unknown,size:string)=>typeof path==='string' && /^\/[\w-]+\.(jpg|png)$/.test(path)
  ? 'https://image.tmdb.org/t/p/'+size+path : undefined

/** Enforce a decoded byte limit even for compressed or chunked responses. */
async function read(response:Response,limit:number) {
  const reader=response.body?.getReader()
  if (!reader) throw Error('Empty response')
  const parts:Uint8Array[]=[]
  let length=0
  for (;;) {
    const {value,done}=await reader.read()
    if (done) break
    length+=value.length
    if (length>limit) {await reader.cancel();throw Error('Oversized response')}
    parts.push(value)
  }
  return Buffer.concat(parts)
}

/** Presentation is separate from identity. Only an explicit Work can share it. */
export function presentation(db:DatabaseSync,item:string) {
  const rows=db.prepare(`SELECT p.id,p.provider,p.title,p.overview,p.released,p.score,p.votes,p.poster,p.backdrop,p.external,p.language
    FROM items i JOIN presentations p ON p.owner=coalesce(i.work,i.id)
    WHERE i.id=? AND i.archived=0 ORDER BY p.rowid DESC`).all(item)
  return {rows,poster:rows.find(r=>r.poster)?.poster || null,backdrop:rows.find(r=>r.backdrop)?.backdrop || null}
}

export function scrapeOptions(db:DatabaseSync,item:string) {
  const sources=db.prepare(`SELECT DISTINCT s.id,s.root FROM bindings b JOIN locations l ON l.asset=b.asset
    JOIN sources s ON s.id=l.source WHERE b.item=?`).all(item)
  return sources.map(s=>({id:s.id,root:s.root,grants:db.prepare('SELECT provider FROM grants WHERE source=?').all(s.id).map(g=>g.provider)}))
}

/** Only an automatic pass can publish a verified display suggestion. A manual
 * metadata selection never changes the parser result, locks or playback anchors.
 * Revalidate the original source, user selection and grant after every network wait. */
export async function scrape(db:DatabaseSync,item:string,candidate:string,revision:number,previous:string,
  request=networkFetch,signal?:AbortSignal,eligible?:()=>boolean,verify?:(subject:Subject)=>{title:string,local:string}|undefined) {
  const resolve=()=>db.prepare(`SELECT c.provider,c.external,c.language,c.title,e.source,coalesce(i.work,i.id) owner,
      g.token,(SELECT id FROM presentations WHERE owner=coalesce(i.work,i.id) AND provider=c.provider) prior
    FROM candidates c JOIN items i ON c.item=i.id JOIN evidence e ON c.evidence=e.id
    JOIN bindings b ON b.asset=e.asset AND b.item=i.id JOIN locations l USING(source,path,asset)
    JOIN grants g ON g.source=e.source AND g.provider=c.provider
    WHERE c.id=? AND i.id=? AND i.revision=? AND i.archived=0 AND g.until_ms<=?`).get(candidate,item,revision,Date.now())
  const initial=resolve()
  if (!initial || (initial.prior || '')!==previous) throw Error('Stale selection')
  const {provider,external,language,owner,token}=initial
  const bgm=provider==='bangumi'
  const match=(bgm?/^subject:([1-9]\d*)$/:/^(?:tv|movie):([1-9]\d*)$/).exec(String(external))
  if (!match || (!bgm && provider!=='tmdb')) throw Error('Invalid candidate')
  const check=()=>{
    const current=resolve()
    if (signal?.aborted || (eligible && !eligible()) || !current || current.owner!==owner || current.token!==token ||
      current.prior!==initial.prior || current.external!==external) throw Error('Stale selection')
  }
  async function get(url:string,api:boolean) {
    check()
    const headers:Record<string,string>={...agent}
    if (api && !bgm) {
      const credential=tmdbToken(db)
      if (!credential) throw Error('Missing TMDB credential')
      headers.Authorization='Bearer '+credential
    }
    const response=await retryRead(check,()=>{
      const timeout=AbortSignal.timeout(15000)
      return request(url,{headers,redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout})
    },signal)
    check()
    if (api && [401,429].includes(response.status)) {
      const retry=response.headers.get('retry-after') || '60'
      const until=/^\d+$/.test(retry)?Date.now()+Number(retry)*1000:Date.parse(retry)
      db.prepare('UPDATE grants SET until_ms=? WHERE token=?').run(response.status===401?Number.MAX_SAFE_INTEGER:until || Date.now()+60000,token)
    }
    if (!response.ok) throw Error('Provider status '+response.status)
    return read(response,api?2*1024*1024:8*1024*1024)
  }
  const url=bgm?'https://api.bgm.tv/v0/subjects/'+match[1]:
    'https://api.themoviedb.org/3/'+String(external).replace(':','/')+'?language='+encodeURIComponent(String(language))
  const subject:Subject=JSON.parse((await get(url,true)).toString())
  if (String(subject.id)!==match[1]) throw Error('Wrong provider object')
  const correction=verify?.(subject)
  const cover=subject.images?.large
  const poster=bgm ? (typeof cover==='string' && /^https:\/\/lain\.bgm\.tv\/pic\/cover\/[a-zA-Z0-9_/-]+\.(jpg|png)$/.test(cover)?cover:undefined)
    : imagePath(subject.poster_path,'w500')
  const backdrop=bgm?undefined:imagePath(subject.backdrop_path,'w1280')
  const failed:string[]=[]
  async function download(url:string|undefined,kind:string):Promise<ImageData|undefined> {
    if (!url) return
    const cached=db.prepare('SELECT id,mime FROM artwork WHERE url=?').get(url)
    if (cached) return {url,id:String(cached.id),mime:String(cached.mime)}
    try {
      const bytes=await get(url,false)
      const mime=bytes.subarray(0,3).toString('hex')==='ffd8ff'?'image/jpeg':
        bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'image/png':null
      if (!mime) throw Error('Invalid image')
      return {url,id:randomUUID(),mime,bytes}
    } catch { failed.push(kind);return }
  }
  const [front,wide]=await Promise.all([download(poster,'poster'),download(backdrop,'backdrop')])
  return atomic(db,()=>{
    check()
    // Keep the previous image only when refreshing the same provider object.
    const old=db.prepare('SELECT * FROM presentations WHERE id=? AND external=?').get(previous,external)
    function save(image:ImageData|undefined) {
      if (!image) return null
      if (image.bytes) db.prepare('INSERT OR IGNORE INTO artwork VALUES(?,?,?,?)').run(image.id,image.url,image.mime,image.bytes)
      return db.prepare('SELECT id FROM artwork WHERE url=?').get(image.url)!.id
    }
    const rating=bgm?subject.rating?.score:subject.vote_average
    const votes=bgm?subject.rating?.total:subject.vote_count
    const score=typeof rating==='number' && rating>0 && rating<=10 && votes!==0 ? rating:null
    const title=clean(bgm && language==='zh-CN' && subject.name_cn || subject.name || subject.title,500)
    if (!title) throw Error('Missing title')
    const overview=clean(bgm?subject.summary:subject.overview,12000)
    db.prepare('INSERT OR REPLACE INTO presentations VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
      randomUUID(),owner,provider,external,language,title,overview || old?.overview || null,
      clean(subject.date || subject.first_air_date || subject.release_date,10),score,
      typeof votes==='number' && Number.isSafeInteger(votes) && votes>=0?votes:null,
      save(front) || old?.poster || null,save(wide) || old?.backdrop || null)
    // A new explicit selection resolves outstanding checks for this provider.
    db.prepare('DELETE FROM match_reviews WHERE item=? AND provider=?').run(item,provider)
    if (correction) {
      // Keep provenance separate from the original parse. Publication and display
      // refresh share the same transaction and the final grant/revision check.
      db.prepare(`INSERT INTO candidates SELECT ?,item,evidence,'verified',external,language,?,
        NULL,NULL,?,revision FROM candidates WHERE id=?`).run(randomUUID(),correction.title,
          JSON.stringify([correction.local,provider]),candidate)
      refresh(db,item)
    }
    return {failed}
  })
}
