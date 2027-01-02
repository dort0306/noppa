import { networkFetch } from './network.cjs'
import type {DatabaseSync} from 'node:sqlite'
import {localInput} from './enhance.ts'
import {scrape} from './artwork.ts'
import {checkedTitle,search,tmdbToken,type Provider} from './metadata.ts'
import {worker} from './jobs.ts'
import {atomic} from './schema.ts'

export type BatchProgress={supplemented?:number,corrected?:number,total:number,processed:number,matched:number,review:number,skipped:number,failed:number}
export function rules(db:DatabaseSync) {
  return db.prepare(`SELECT g.source,g.provider,g.until_ms,
    EXISTS(SELECT 1 FROM auto_scrape a WHERE a.source=g.source AND a.provider=g.provider) automatic
    FROM grants g`).all()
}

/** A manual grant alone never opts a source into background uploads. */
export function automatic(db:DatabaseSync,source:string,provider:Provider,enabled:boolean) {
  if (typeof enabled!=='boolean' || !db.prepare('SELECT 1 FROM grants WHERE source=? AND provider=?').get(source,provider))
    throw Error('Missing grant')
  if (enabled) db.prepare('INSERT OR IGNORE INTO auto_scrape VALUES(?,?)').run(source,provider)
  else db.prepare('DELETE FROM auto_scrape WHERE source=? AND provider=?').run(source,provider)
}

export function reviewState(db:DatabaseSync,item:string) {
  const reviewRows=db.prepare(`SELECT r.* FROM match_reviews r JOIN items i ON i.id=r.item AND i.revision=r.revision
    WHERE r.item=? AND (r.reason LIKE '复核 · %' OR NOT EXISTS(SELECT 1 FROM presentations p WHERE p.owner=coalesce(i.work,i.id)
      AND p.provider=r.provider)) ORDER BY r.rowid DESC`).all(item)
  return {localOnly:!!db.prepare('SELECT 1 FROM local_only WHERE item=?').get(item),
    reviews:reviewRows.map(review=>({...review,candidates:JSON.parse(String(review.candidates)).map((candidateId:string)=>
      db.prepare('SELECT id,title,external,reason FROM candidates WHERE id=? AND item=?')
        .get(candidateId,item)).filter(Boolean)}))}
}

/** A local-only choice is per playable item, never a change to a Work or history. */
export function setLocalOnly(db:DatabaseSync,item:string,revision:number,enabled:boolean) {
  atomic(db,()=>{
    if (typeof enabled!=='boolean' || !db.prepare('UPDATE items SET revision=revision+1 WHERE id=? AND revision=? AND archived=0').run(item,revision).changes)
      throw Error('Stale item')
    if (enabled) db.prepare('INSERT OR IGNORE INTO local_only VALUES(?)').run(item)
    else db.prepare('DELETE FROM local_only WHERE item=?').run(item)
  })
}

/** One serial source/provider pass. A committed presentation is the restart checkpoint.
 * Never change bindings, manual corrections, episode numbering or watch history. */
export async function batch(db:DatabaseSync,source:string,provider:Provider,signal:AbortSignal,
  progress:(state:BatchProgress)=>void,request=networkFetch,selection?:ReadonlyMap<string,number>) {
  const readGrantToken=()=>db.prepare('SELECT token FROM grants WHERE source=? AND provider=? AND until_ms<=?')
    .get(source,provider,Date.now())?.token
  const batchToken=readGrantToken()
  if (!batchToken || (provider==='tmdb' && !tmdbToken(db))) throw Error('Provider unavailable')
  await worker(db,signal,source)
  const selectedItems=db.prepare(`SELECT DISTINCT i.id,i.revision,i.title,i.episode,i.season,i.work FROM items i
    JOIN bindings b ON b.item=i.id JOIN locations l ON l.asset=b.asset JOIN sources s ON s.id=l.source
    WHERE l.source=? AND s.state='online' AND l.state='available' AND i.archived=0
    ORDER BY i.title,i.season,i.episode,i.id`).all(source)
    .filter(itemRow=>!selection || selection.get(String(itemRow.id))===itemRow.revision)
  const state={total:selectedItems.length,processed:0,matched:0,review:0,skipped:0,failed:0}
  progress({...state})
  // Adjacent episodes commonly select the same subject. Only retain one response
  // within this grant, and never cache failures, credentials or arbitrary bodies.
  let previousDetailResponse:{url:string,response:Response}|undefined
  const fetchDetail:typeof fetch=async(url,options)=>{
    const requestUrl=String(url)
    if (!/^https:\/\/(api\.bgm\.tv\/v0\/subjects|api\.themoviedb\.org\/3\/(tv|movie))\//.test(requestUrl))
      return request(url,options)
    // Reuse a successful detail response only within this serial pass. Clones
    // keep each consumer's body stream independent; failures are never retained.
    if (previousDetailResponse?.url===requestUrl) return previousDetailResponse.response.clone()
    const response=await request(url,options)
    if (response.ok) previousDetailResponse={url:requestUrl,response:response.clone()}
    return response
  }
  const isEligible=db.prepare(`SELECT 1 FROM items i WHERE i.id=? AND i.revision=? AND i.archived=0
    AND NOT EXISTS(SELECT 1 FROM items member WHERE member.archived=0 AND (member.id=i.id OR member.work=i.work)
      AND (EXISTS(SELECT 1 FROM local_only WHERE item=member.id)
        OR EXISTS(SELECT 1 FROM locks WHERE item=member.id)))
    AND NOT EXISTS(SELECT 1 FROM presentations p WHERE p.owner=coalesce(i.work,i.id) AND p.provider=?)
    AND EXISTS(SELECT 1 FROM bindings b JOIN locations l ON b.asset=l.asset
      WHERE b.item=i.id AND l.source=? AND l.state='available')`)
  for (const itemRow of selectedItems) {
    if (signal.aborted) break
    if (readGrantToken()!==batchToken) throw Error('Grant changed')
    const itemId=String(itemRow.id),itemRevision=Number(itemRow.revision)
    const selectionIsCurrent=()=>!signal.aborted && readGrantToken()===batchToken &&
      !!isEligible.get(itemId,itemRevision,provider,source)
    const holdForReview=(reason:string,candidateIds:string[]=[],failed=false)=>{
      if (!selectionIsCurrent()) return
      db.prepare('INSERT OR REPLACE INTO match_reviews VALUES(?,?,?,?,?,?)')
        .run(itemId,source,provider,itemRevision,reason,JSON.stringify(candidateIds))
      if (failed) state.failed++
      else state.review++
    }
    try {
      if (!selectionIsCurrent()) {state.skipped++;continue}
      const localCandidate=localInput(db,itemId,source)
      if (!localCandidate || !localCandidate.title) {holdForReview('缺少可靠片名');continue}
      const parsedFilename=JSON.parse(String(localCandidate.parsed))
      const parsedFields=parsedFilename.fields as {kind:string,value:string}[]
      // Automatic numbering is accepted only for one unambiguous binding with no
      // range marker and a parse that still matches the item's current episode.
      if (parsedFields.some(field=>field.kind==='through') || localCandidate.episode!==itemRow.episode ||
          localCandidate.season!==itemRow.season ||
          Number(db.prepare('SELECT count(*) n FROM bindings WHERE item=?').get(itemId)?.n)!==1) {
        holdForReview('季集或文件范围需核对');continue
      }
      // Validate the same title that was actually searched, including a local
      // model suggestion. Disabling the model invalidates outstanding results.
      const inferenceGeneration=()=>db.prepare('SELECT token FROM inference_grant').get()?.token
      const inferenceToken=inferenceGeneration()
      let searchedTitle=String(localCandidate.title)
      const candidateIds=await search(db,itemId,source,provider,'zh-CN',itemRow.episode==null?'movie':'tv',
        fetchDetail,!!selection,signal,undefined,undefined,reportedTitle=>{searchedTitle=reportedTitle})
      if (!selectionIsCurrent()) continue
      const candidateRows=candidateIds.map(candidateId=>db.prepare('SELECT id,reason FROM candidates WHERE item=? AND id=?')
        .get(itemId,candidateId)!)
      const exactCandidates=candidateRows.filter(candidateRow=>
        !/(title differs|year conflict|year unknown)/.test(String(candidateRow.reason)))
      if (exactCandidates.length!==1 || (itemRow.episode==null &&
          !parsedFields.some(field=>field.kind==='year'))) {
        holdForReview(!candidateIds.length?'未匹配':exactCandidates.length>1?'同名候选不唯一':
          !exactCandidates.length?'片名或年份不一致':'电影缺少年份',candidateIds)
        continue
      }
      // A sibling can be locked while artwork is in flight. Recheck inside publication.
      class Conflict extends Error {}
      const canPublish=()=>selectionIsCurrent() && inferenceGeneration()===inferenceToken &&
        localInput(db,itemId,source)?.id===localCandidate.id
      try {
        await scrape(db,itemId,String(exactCandidates[0].id),itemRevision,'',fetchDetail,signal,canPublish,subject=>{
          // Recheck the live detail even when the search came from an older cache.
          const parsedYear=parsedFields.find(field=>field.kind==='year')?.value
          const releaseDate=subject.date || subject.first_air_date || subject.release_date
          if (parsedYear && !releaseDate?.startsWith(parsedYear)) throw new Conflict('详情年份不符或缺失')
          if (provider==='tmdb' && itemRow.season!=null && itemRow.episode!=null) {
            const subjectSeason=subject.seasons?.find(season=>season.season_number===itemRow.season)
            if ((subject.number_of_seasons!=null && Number(itemRow.season)>subject.number_of_seasons) ||
                (subjectSeason && subjectSeason.episode_count>0 &&
                  Number(itemRow.episode)>subjectSeason.episode_count))
              throw new Conflict('季集超出 TMDB 收录范围')
          }
          const verifiedTitle=checkedTitle(subject,searchedTitle,parsedFilename)
          if (!verifiedTitle) throw new Conflict('详情片名与本地证据不符')
          if (verifiedTitle!==localCandidate.title) return {title:verifiedTitle,local:String(localCandidate.id)}
        })
      } catch (error) {
        if (!(error instanceof Conflict)) throw error
        if (canPublish()) holdForReview(error.message,candidateIds)
        continue
      }
      state.matched++
    } catch {
      if (!signal.aborted && readGrantToken()!==batchToken) throw Error('Grant changed')
      holdForReview('资料请求失败，请重试',[],true)
    } finally {
      state.processed++
      progress({...state})
      await new Promise(resolve=>setImmediate(resolve))
    }
  }
  return state
}
