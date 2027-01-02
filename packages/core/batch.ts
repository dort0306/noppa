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
  const rows=db.prepare(`SELECT r.* FROM match_reviews r JOIN items i ON i.id=r.item AND i.revision=r.revision
    WHERE r.item=? AND (r.reason LIKE '复核 · %' OR NOT EXISTS(SELECT 1 FROM presentations p WHERE p.owner=coalesce(i.work,i.id)
      AND p.provider=r.provider)) ORDER BY r.rowid DESC`).all(item)
  return {localOnly:!!db.prepare('SELECT 1 FROM local_only WHERE item=?').get(item),
    reviews:rows.map(r=>({...r,candidates:JSON.parse(String(r.candidates)).map((id:string)=>
      db.prepare('SELECT id,title,external,reason FROM candidates WHERE id=? AND item=?').get(id,item)).filter(Boolean)}))}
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
  const grant=()=>db.prepare('SELECT token FROM grants WHERE source=? AND provider=? AND until_ms<=?').get(source,provider,Date.now())?.token
  const token=grant()
  if (!token || (provider==='tmdb' && !tmdbToken(db))) throw Error('Provider unavailable')
  await worker(db,signal,source)
  const items=db.prepare(`SELECT DISTINCT i.id,i.revision,i.title,i.episode,i.season,i.work FROM items i
    JOIN bindings b ON b.item=i.id JOIN locations l ON l.asset=b.asset JOIN sources s ON s.id=l.source
    WHERE l.source=? AND s.state='online' AND l.state='available' AND i.archived=0
    ORDER BY i.title,i.season,i.episode,i.id`).all(source)
    .filter(row=>!selection || selection.get(String(row.id))===row.revision)
  const state={total:items.length,processed:0,matched:0,review:0,skipped:0,failed:0}
  progress({...state})
  // Adjacent episodes commonly select the same subject. Only retain one response
  // within this grant, and never cache failures, credentials or arbitrary bodies.
  let previous:{url:string,response:Response}|undefined
  const fetchDetail:typeof fetch=async(url,options)=>{
    const target=String(url)
    if (!/^https:\/\/(api\.bgm\.tv\/v0\/subjects|api\.themoviedb\.org\/3\/(tv|movie))\//.test(target)) return request(url,options)
    if (previous?.url===target) return previous.response.clone()
    const response=await request(url,options)
    if (response.ok) previous={url:target,response:response.clone()}
    return response
  }
  const eligible=db.prepare(`SELECT 1 FROM items i WHERE i.id=? AND i.revision=? AND i.archived=0
    AND NOT EXISTS(SELECT 1 FROM items member WHERE member.archived=0 AND (member.id=i.id OR member.work=i.work)
      AND (EXISTS(SELECT 1 FROM local_only WHERE item=member.id)
        OR EXISTS(SELECT 1 FROM locks WHERE item=member.id)))
    AND NOT EXISTS(SELECT 1 FROM presentations p WHERE p.owner=coalesce(i.work,i.id) AND p.provider=?)
    AND EXISTS(SELECT 1 FROM bindings b JOIN locations l ON b.asset=l.asset
      WHERE b.item=i.id AND l.source=? AND l.state='available')`)
  for (const row of items) {
    if (signal.aborted) break
    if (grant()!==token) throw Error('Grant changed')
    const item=String(row.id),revision=Number(row.revision)
    const current=()=>!signal.aborted && grant()===token && !!eligible.get(item,revision,provider,source)
    const hold=(reason:string,ids:string[]=[],failed=false)=>{
      if (!current()) return
      db.prepare('INSERT OR REPLACE INTO match_reviews VALUES(?,?,?,?,?,?)')
        .run(item,source,provider,revision,reason,JSON.stringify(ids))
      if (failed) state.failed++
      else state.review++
    }
    try {
      if (!current()) {state.skipped++;continue}
      const input=localInput(db,item,source)
      if (!input || !input.title) {hold('缺少可靠片名');continue}
      const parsed=JSON.parse(String(input.parsed))
      const fields=parsed.fields as {kind:string,value:string}[]
      if (fields.some(f=>f.kind==='through') || input.episode!==row.episode || input.season!==row.season ||
          Number(db.prepare('SELECT count(*) n FROM bindings WHERE item=?').get(item)?.n)!==1) {
        hold('季集或文件范围需核对');continue
      }
      // Validate the same title that was actually searched, including a local
      // model suggestion. Disabling the model invalidates outstanding results.
      const generation=()=>db.prepare('SELECT token FROM inference_grant').get()?.token
      const model=generation()
      let query=String(input.title)
      const ids=await search(db,item,source,provider,'zh-CN',row.episode==null?'movie':'tv',
        fetchDetail,!!selection,signal,undefined,undefined,title=>{query=title})
      if (!current()) continue
      const candidates=ids.map(id=>db.prepare('SELECT id,reason FROM candidates WHERE item=? AND id=?').get(item,id)!)
      const exact=candidates.filter(c=>!/(title differs|year conflict|year unknown)/.test(String(c.reason)))
      if (exact.length!==1 || (row.episode==null && !fields.some(f=>f.kind==='year'))) {
        hold(!ids.length?'未匹配':exact.length>1?'同名候选不唯一':!exact.length?'片名或年份不一致':'电影缺少年份',ids)
        continue
      }
      // A sibling can be locked while artwork is in flight. Recheck inside publication.
      class Conflict extends Error {}
      const live=()=>current() && generation()===model && localInput(db,item,source)?.id===input.id
      try {
        await scrape(db,item,String(exact[0].id),revision,'',fetchDetail,signal,live,subject=>{
          // Recheck the live detail even when the search came from an older cache.
          const year=fields.find(f=>f.kind==='year')?.value
          const date=subject.date || subject.first_air_date || subject.release_date
          if (year && !date?.startsWith(year)) throw new Conflict('详情年份不符或缺失')
          if (provider==='tmdb' && row.season!=null && row.episode!=null) {
            const season=subject.seasons?.find(s=>s.season_number===row.season)
            if ((subject.number_of_seasons!=null && Number(row.season)>subject.number_of_seasons) ||
                (season && season.episode_count>0 && Number(row.episode)>season.episode_count))
              throw new Conflict('季集超出 TMDB 收录范围')
          }
          const title=checkedTitle(subject,query,parsed)
          if (!title) throw new Conflict('详情片名与本地证据不符')
          if (title!==input.title) return {title,local:String(input.id)}
        })
      } catch (error) {
        if (!(error instanceof Conflict)) throw error
        if (live()) hold(error.message,ids)
        continue
      }
      state.matched++
    } catch {
      if (!signal.aborted && grant()!==token) throw Error('Grant changed')
      hold('资料请求失败，请重试',[],true)
    } finally {
      state.processed++
      progress({...state})
      await new Promise(resolve=>setImmediate(resolve))
    }
  }
  return state
}
