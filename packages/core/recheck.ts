import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {atomic} from './schema.ts'
import {enhance,localInput} from './enhance.ts'
import {checkedTitle,detailKey,search,tmdbToken,type Hit,type Provider} from './metadata.ts'
import {refresh} from './recognition.ts'
import {worker} from './jobs.ts'
import type {BatchProgress} from './batch.ts'

/** Source-scoped aliases only. Never use the query itself as evidence of a match. */
function aliases(db:DatabaseSync,source:string,provider:Provider) {
  const byId=new Map<string,{names:Set<string>,years:Set<string>}>()
  for (const row of db.prepare(`SELECT key,hits FROM search_cache
    WHERE json_extract(key,'$[0]')=? AND json_extract(key,'$[1]')=?`).iterate(source,provider)) {
    const category=provider==='bangumi'?'subject':JSON.parse(String(row.key))[2]
    for (const hit of JSON.parse(String(row.hits)) as Hit[]) {
      const id=category+':'+hit.id
      const entry=byId.get(id)??{names:new Set<string>(),years:new Set<string>()}
      const date=hit.date || hit.first_air_date || hit.release_date
      if (typeof date==='string' && /^\d{4}/.test(date)) entry.years.add(date.slice(0,4))
      for (const name of [hit.name,hit.title,hit.name_cn,hit.original_name,hit.original_title])
        if (typeof name==='string') entry.names.add(name)
      byId.set(id,entry)
    }
  }
  return byId
}

/** Use cached evidence first, then request only the existing provider ID. Never replace
 * a chosen provider object or change work membership, numbering or history. */
export async function recheck(db:DatabaseSync,source:string,provider:Provider,signal:AbortSignal,
  progress:(state:BatchProgress)=>void,selection?:ReadonlyMap<string,number>,request?:typeof fetch) {
  await worker(db,signal,source)
  const rows=db.prepare(`SELECT i.id,i.revision,i.title,i.episode,i.season,p.id presentation,
      p.external,p.language,p.title name,p.released FROM items i JOIN presentations p ON p.owner=coalesce(i.work,i.id)
    WHERE i.archived=0 AND p.provider=? AND EXISTS(SELECT 1 FROM bindings b JOIN locations l ON b.asset=l.asset
      WHERE b.item=i.id AND l.source=?)`).all(provider,source)
    .filter(r=>!selection || selection.get(String(r.id))===r.revision)
  const cache=aliases(db,source,provider)
  const grant=()=>db.prepare('SELECT token,until_ms FROM grants WHERE source=? AND provider=?').get(source,provider)
  const auth=grant()?.token
  const credential=provider==='tmdb'?tmdbToken(db):undefined
  const authorized=()=>!!auth && grant()?.token===auth &&
    (provider!=='tmdb' || (!!credential && credential===tmdbToken(db)))
  const failures=new Set<string>()
  const direct=db.prepare('SELECT hits,fetched FROM search_cache WHERE key=?')
  const state:BatchProgress & {corrected:number}={total:rows.length,processed:0,matched:0,corrected:0,skipped:0,review:0,failed:0}
  progress({...state})
  const valid=db.prepare(`SELECT 1 FROM items i JOIN presentations p ON p.owner=coalesce(i.work,i.id)
    WHERE i.id=? AND i.revision=? AND i.archived=0 AND i.recognition!='manual' AND p.id=? AND i.title IS ?
      AND (SELECT count(*) FROM bindings WHERE item=i.id)=1
      AND NOT EXISTS(SELECT 1 FROM locks WHERE item=i.id)
      AND NOT EXISTS(SELECT 1 FROM local_only WHERE item=i.id)`)
  const generation=()=>db.prepare('SELECT token FROM inference_grant').get()?.token
  const token=generation()
  for (const row of rows) {
    if (signal.aborted) break
    const item=String(row.id)
    try {
      const input=localInput(db,item,source)
      const current=()=>!signal.aborted && !!valid.get(item,row.revision,row.presentation,row.title)
        && localInput(db,item,source)?.id===input?.id && generation()===token
      if (!input || !current()) {state.skipped++;continue}
      const parsed=JSON.parse(String(input.parsed))
      const fields=parsed.fields as {kind:string,value:string}[]
      const year=fields.find(f=>f.kind==='year')?.value
      const external=String(row.external)
      const saved=cache.get(external)
      const options=new Set([String(row.name),...saved?.names??[]])
      const match=(value:string)=>Array.from(options,n=>checkedTitle({id:0,name:n},value,parsed)).find(Boolean)
      const range=fields.some(f=>f.kind==='through') || row.episode!==input.episode || row.season!==input.season
      const cachedYear=saved?.years.size===1?[...saved.years][0]:''
      let released=String(row.released || cachedYear)
      let title=match(String(input.title))
      if (!title && row.title!==input.title && db.prepare(`SELECT 1 FROM candidates WHERE item=?
          AND provider='verified' AND title=? AND external=? AND json_extract(reason,'$[0]')=?
          AND json_extract(reason,'$[1]')=?`).get(item,row.title,row.external,input.id,provider))
        title=match(String(row.title))

      // Validate the stored namespace before using the direct lookup. A complete
      // but inconclusive response is reused for a day, including across restarts.
      const parts=(provider==='tmdb'?/^(tv|movie):([1-9]\d{0,9})$/:/^(subject):([1-9]\d{0,9})$/).exec(external)
      let online=false,detail=false
      if (!range && parts && (!title || (year && !released.startsWith(year)))) {
        const category=parts[1]==='movie'?'movie':'tv'
        const language=String(row.language || 'zh-CN')
        const id=Number(parts[2])
        const key=detailKey(source,provider,category,language,id)
        let record=direct.get(key)
        if (authorized() && (!record || Date.now()-Number(record.fetched)>86400000)) {
          if (Number(grant()?.until_ms)>Date.now()) throw Error('Provider paused')
          if (failures.has(key)) {state.failed++;continue}
          online=true
          try {
            await search(db,item,source,provider,language,category,request,true,signal,undefined,'#'+id,undefined,
              ()=>current() && authorized())
            record=direct.get(key)
            if (!record) throw Error('Missing provider detail')
            state.supplemented=(state.supplemented??0)+1
          } catch (error) {
            if (!current() || !authorized()) {state.skipped++;continue}
            failures.add(key)
            throw error
          }
        }
        if (record) {
          const hit=(JSON.parse(String(record.hits)) as Hit[]).find(h=>h.id===id)
          if (hit) {
            detail=true
            released=hit.date || hit.first_air_date || hit.release_date || released
            for (const name of [hit.name,hit.name_cn,hit.title,hit.original_name,hit.original_title])
              if (name) options.add(name)
            title??=match(String(input.title))
          }
        }
      }
      let reason=range?'季集或文件范围需核对':year && !released.startsWith(year)?'年份不符或缺失':''
      // Local inference is the last automated check against the combined aliases.
      if (!reason && !title && token) {
        const suggestion=await enhance(db,item,source,signal,undefined,true)
        if (suggestion.title) title=match(suggestion.title)
      }
      if (!title && !reason) reason=detail?'补查后片名仍与本地证据不符':'缓存片名与本地证据不符'
      atomic(db,()=>{
        if (!current() || (online && !authorized())) {state.skipped++;return}
        if (reason || !title) {
          db.prepare('INSERT OR REPLACE INTO match_reviews VALUES(?,?,?,?,?,?)')
            .run(item,source,provider,row.revision,'复核 · '+reason,'[]')
          state.review++
          return
        }
        db.prepare('DELETE FROM match_reviews WHERE item=? AND source=? AND provider=?').run(item,source,provider)
        if (title!==row.title) {
          db.prepare("INSERT INTO candidates VALUES(?,?,?,'verified',?,?,?,NULL,NULL,?,?)")
            .run(randomUUID(),item,input.evidence,row.external,row.language,title,JSON.stringify([input.id,provider]),row.revision)
          refresh(db,item)
          state.corrected++
        }
        state.matched++
      })
    } catch {if (!signal.aborted) state.failed++}
    finally {
      state.processed++
      progress({...state})
      await new Promise(resolve=>setImmediate(resolve))
    }
  }
  if (state.failed && !signal.aborted && authorized() && Number(grant()?.until_ms)>Date.now())
    throw Error('Provider paused')
  return state
}
