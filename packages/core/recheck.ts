import {randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import {atomic} from './schema.ts'
import {enhance,localInput} from './enhance.ts'
import {checkedTitle,type Hit,type Provider} from './metadata.ts'
import {refresh} from './recognition.ts'
import {worker} from './jobs.ts'
import type {BatchProgress} from './batch.ts'

/** Source-scoped aliases only. Never use the query itself as evidence of a match. */
function aliases(db:DatabaseSync,source:string,provider:Provider) {
  const byId=new Map<string,Set<string>>()
  for (const row of db.prepare(`SELECT key,hits FROM search_cache
    WHERE json_extract(key,'$[0]')=? AND json_extract(key,'$[1]')=?`).iterate(source,provider)) {
    const category=provider==='bangumi'?'subject':JSON.parse(String(row.key))[2]
    for (const hit of JSON.parse(String(row.hits)) as Hit[]) {
      const id=category+':'+hit.id
      const names=byId.get(id)??new Set<string>()
      for (const name of [hit.name,hit.title,hit.name_cn,hit.original_name,hit.original_title])
        if (typeof name==='string') names.add(name)
      byId.set(id,names)
    }
  }
  return byId
}

/** Revalidate existing presentations without a network capability. Never replace
 * a chosen provider object or change work membership, numbering or history. */
export async function recheck(db:DatabaseSync,source:string,provider:Provider,signal:AbortSignal,
  progress:(state:BatchProgress)=>void,selection?:ReadonlyMap<string,number>) {
  await worker(db,signal,source)
  const rows=db.prepare(`SELECT i.id,i.revision,i.title,i.episode,i.season,p.id presentation,
      p.external,p.language,p.title name,p.released FROM items i JOIN presentations p ON p.owner=coalesce(i.work,i.id)
    WHERE i.archived=0 AND p.provider=? AND EXISTS(SELECT 1 FROM bindings b JOIN locations l ON b.asset=l.asset
      WHERE b.item=i.id AND l.source=?)`).all(provider,source)
    .filter(r=>!selection || selection.get(String(r.id))===r.revision)
  const names=aliases(db,source,provider)
  const state={total:rows.length,processed:0,matched:0,corrected:0,skipped:0,review:0,failed:0}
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
      const options=[String(row.name),...names.get(String(row.external))??[]]
      const match=(value:string)=>options.map(name=>checkedTitle({id:0,name},value,parsed)).find(Boolean)
      let reason=''
      if (fields.some(f=>f.kind==='through') || row.episode!==input.episode || row.season!==input.season)
        reason='季集或文件范围需核对'
      else if (year && !String(row.released).startsWith(year)) reason='年份不符或缺失'
      // Spend a model invocation only if the cached aliases cannot verify the base parse.
      // A prior verified title remains valid after disabling or renewing Qwen.
      let title=match(String(input.title))
      if (!title && row.title!==input.title && db.prepare(`SELECT 1 FROM candidates WHERE item=?
          AND provider='verified' AND title=? AND external=? AND json_extract(reason,'$[0]')=?
          AND json_extract(reason,'$[1]')=?`).get(item,row.title,row.external,input.id,provider))
        title=match(String(row.title))
      if (!reason && !title && token) {
        const suggestion=await enhance(db,item,source,signal,undefined,true)
        if (suggestion.title) title=match(suggestion.title)
      }
      if (!title && !reason) reason='缓存片名与本地证据不符'
      atomic(db,()=>{
        if (!current()) {state.skipped++;return}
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
  return state
}
