import { networkFetch } from './network.cjs'
import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {atomic} from './schema.ts'
import {refresh} from './recognition.ts'
import {retryRead,tmdbToken,type Hit} from './metadata.ts'

type ArtworkImage={url:string,id:string,mime:string,bytes?:Buffer}
type Subject=Hit & {
  seasons?:{season_number:number,episode_count:number}[],number_of_seasons?:number,
  summary?:string,overview?:string,rating?:{score:number,total:number},
  vote_average?:number,vote_count?:number,images?:{large:string},poster_path?:string,backdrop_path?:string
}
const requestAgent={'User-Agent':'dort0306/noppa/1.0 (https://github.com/dort0306/noppa)'}
const cleanText=(value:unknown,maxLength:number)=>typeof value==='string'?value.trim().slice(0,maxLength):''
const tmdbImageUrl=(path:unknown,size:string)=>typeof path==='string' && /^\/[\w-]+\.(jpg|png)$/.test(path)
  ? 'https://image.tmdb.org/t/p/'+size+path : undefined

/** Enforce a decoded byte limit even for compressed or chunked responses. */
async function readLimitedBody(response:Response,byteLimit:number) {
  const bodyReader=response.body?.getReader()
  if (!bodyReader) throw Error('Empty response')
  const chunks:Uint8Array[]=[]
  let totalBytes=0
  for (;;) {
    const {value,done}=await bodyReader.read()
    if (done) break
    totalBytes+=value.length
    // The limit applies to decoded bytes, not to the compressed Content-Length.
    if (totalBytes>byteLimit) {await bodyReader.cancel();throw Error('Oversized response')}
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/** Presentation is separate from identity. Only an explicit Work can share it. */
export function presentation(db:DatabaseSync,item:string) {
  const rows=db.prepare(`SELECT p.id,p.provider,p.title,p.overview,p.released,p.score,p.votes,p.poster,p.backdrop,p.external,p.language
    FROM items i JOIN presentations p ON p.owner=coalesce(i.work,i.id)
    WHERE i.id=? AND i.archived=0 ORDER BY p.rowid DESC`).all(item)
  return {rows,poster:rows.find(row=>row.poster)?.poster || null,
    backdrop:rows.find(row=>row.backdrop)?.backdrop || null}
}

export function scrapeOptions(db:DatabaseSync,item:string) {
  const sourceRows=db.prepare(`SELECT DISTINCT s.id,s.root FROM bindings b JOIN locations l ON l.asset=b.asset
    JOIN sources s ON s.id=l.source WHERE b.item=?`).all(item)
  return sourceRows.map(source=>({id:source.id,root:source.root,
    grants:db.prepare('SELECT provider FROM grants WHERE source=?').all(source.id)
      .map(grant=>grant.provider)}))
}

/** Only an automatic pass can publish a verified display suggestion. A manual
 * metadata selection never changes the parser result, locks or playback anchors.
 * Revalidate the original source, user selection and grant after every network wait. */
export async function scrape(db:DatabaseSync,itemId:string,candidateId:string,expectedRevision:number,
  previousPresentationId:string,request=networkFetch,signal?:AbortSignal,eligible?:()=>boolean,
  verifyTitle?:(subject:Subject)=>{title:string,local:string}|undefined) {
  const resolveSelection=()=>db.prepare(`SELECT c.provider,c.external,c.language,c.title,e.source,coalesce(i.work,i.id) owner,
      g.token,(SELECT id FROM presentations WHERE owner=coalesce(i.work,i.id) AND provider=c.provider) prior
    FROM candidates c JOIN items i ON c.item=i.id JOIN evidence e ON c.evidence=e.id
    JOIN bindings b ON b.asset=e.asset AND b.item=i.id JOIN locations l USING(source,path,asset)
    JOIN grants g ON g.source=e.source AND g.provider=c.provider
    WHERE c.id=? AND i.id=? AND i.revision=? AND i.archived=0 AND g.until_ms<=?`)
    .get(candidateId,itemId,expectedRevision,Date.now())
  const initialSelection=resolveSelection()
  if (!initialSelection || (initialSelection.prior || '')!==previousPresentationId) throw Error('Stale selection')
  const {provider,external,language,owner,token}=initialSelection
  const isBangumi=provider==='bangumi'
  const externalMatch=(isBangumi?/^subject:([1-9]\d*)$/:/^(?:tv|movie):([1-9]\d*)$/).exec(String(external))
  if (!externalMatch || (!isBangumi && provider!=='tmdb')) throw Error('Invalid candidate')
  const assertSelection=()=>{
    const currentSelection=resolveSelection()
    if (signal?.aborted || (eligible && !eligible()) || !currentSelection ||
        currentSelection.owner!==owner || currentSelection.token!==token ||
        currentSelection.prior!==initialSelection.prior || currentSelection.external!==external)
      throw Error('Stale selection')
  }
  async function fetchResource(url:string,isApiRequest:boolean) {
    assertSelection()
    const headers:Record<string,string>={...requestAgent}
    // TMDB image hosts do not accept the API bearer token. Sending it only to
    // API origins keeps credentials out of image requests and their redirects.
    if (isApiRequest && !isBangumi) {
      const tmdbCredential=tmdbToken(db)
      if (!tmdbCredential) throw Error('Missing TMDB credential')
      headers.Authorization='Bearer '+tmdbCredential
    }
    const response=await retryRead(assertSelection,()=>{
      const timeout=AbortSignal.timeout(15000)
      return request(url,{headers,redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout})
    },signal)
    assertSelection()
    if (isApiRequest && [401,429].includes(response.status)) {
      const retryAfter=response.headers.get('retry-after') || '60'
      const pauseUntil=/^\d+$/.test(retryAfter)?Date.now()+Number(retryAfter)*1000:Date.parse(retryAfter)
      db.prepare('UPDATE grants SET until_ms=? WHERE token=?').run(
        response.status===401?Number.MAX_SAFE_INTEGER:pauseUntil || Date.now()+60000,token)
    }
    if (!response.ok) throw Error('Provider status '+response.status)
    // Metadata JSON is capped at 2 MiB; cached artwork may be up to 8 MiB.
    return readLimitedBody(response,isApiRequest?2*1024*1024:8*1024*1024)
  }
  const resourceUrl=isBangumi?'https://api.bgm.tv/v0/subjects/'+externalMatch[1]:
    'https://api.themoviedb.org/3/'+String(external).replace(':','/')+'?language='+encodeURIComponent(String(language))
  const subject:Subject=JSON.parse((await fetchResource(resourceUrl,true)).toString())
  if (String(subject.id)!==externalMatch[1]) throw Error('Wrong provider object')
  const titleCorrection=verifyTitle?.(subject)
  const bangumiCover=subject.images?.large
  const posterUrl=isBangumi ? (typeof bangumiCover==='string' &&
    /^https:\/\/lain\.bgm\.tv\/pic\/cover\/[a-zA-Z0-9_/-]+\.(jpg|png)$/.test(bangumiCover)?bangumiCover:undefined)
    : tmdbImageUrl(subject.poster_path,'w500')
  const backdropUrl=isBangumi?undefined:tmdbImageUrl(subject.backdrop_path,'w1280')
  const failedImageKinds:string[]=[]
  async function downloadImage(url:string|undefined,kind:string):Promise<ArtworkImage|undefined> {
    if (!url) return
    const cachedArtwork=db.prepare('SELECT id,mime FROM artwork WHERE url=?').get(url)
    if (cachedArtwork) return {url,id:String(cachedArtwork.id),mime:String(cachedArtwork.mime)}
    try {
      const imageBytes=await fetchResource(url,false)
      // Only JPEG and PNG signatures are accepted; decoding itself stays in the
      // browser, and an unrecognized payload is never cached.
      const imageMime=imageBytes.subarray(0,3).toString('hex')==='ffd8ff'?'image/jpeg':
        imageBytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'image/png':null
      if (!imageMime) throw Error('Invalid image')
      return {url,id:randomUUID(),mime:imageMime,bytes:imageBytes}
    } catch { failedImageKinds.push(kind);return }
  }
  const [posterImage,backdropImage]=await Promise.all([
    downloadImage(posterUrl,'poster'),downloadImage(backdropUrl,'backdrop')])
  return atomic(db,()=>{
    assertSelection()
    // Keep the previous image only when refreshing the same provider object.
    const previousPresentation=db.prepare('SELECT * FROM presentations WHERE id=? AND external=?')
      .get(previousPresentationId,external)
    function saveImage(image:ArtworkImage|undefined) {
      if (!image) return null
      if (image.bytes) db.prepare('INSERT OR IGNORE INTO artwork VALUES(?,?,?,?)').run(image.id,image.url,image.mime,image.bytes)
      return db.prepare('SELECT id FROM artwork WHERE url=?').get(image.url)!.id
    }
    const ratingValue=isBangumi?subject.rating?.score:subject.vote_average
    const voteCount=isBangumi?subject.rating?.total:subject.vote_count
    const score=typeof ratingValue==='number' && ratingValue>0 && ratingValue<=10 && voteCount!==0 ? ratingValue:null
    const displayTitle=cleanText(isBangumi && language==='zh-CN' && subject.name_cn ||
      subject.name || subject.title,500)
    if (!displayTitle) throw Error('Missing title')
    const overview=cleanText(isBangumi?subject.summary:subject.overview,12000)
    db.prepare('INSERT OR REPLACE INTO presentations VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
      randomUUID(),owner,provider,external,language,displayTitle,overview || previousPresentation?.overview || null,
      cleanText(subject.date || subject.first_air_date || subject.release_date,10),score,
      typeof voteCount==='number' && Number.isSafeInteger(voteCount) && voteCount>=0?voteCount:null,
      saveImage(posterImage) || previousPresentation?.poster || null,
      saveImage(backdropImage) || previousPresentation?.backdrop || null)
    // A new explicit selection resolves outstanding checks for this provider.
    db.prepare('DELETE FROM match_reviews WHERE item=? AND provider=?').run(itemId,provider)
    if (titleCorrection) {
      // Keep provenance separate from the original parse. Publication and display
      // refresh share the same transaction and the final grant/revision check.
      db.prepare(`INSERT INTO candidates SELECT ?,item,evidence,'verified',external,language,?,
        NULL,NULL,?,revision FROM candidates WHERE id=?`).run(randomUUID(),titleCorrection.title,
          JSON.stringify([titleCorrection.local,provider]),candidateId)
      refresh(db,itemId)
    }
    return {failed:failedImageKinds}
  })
}
