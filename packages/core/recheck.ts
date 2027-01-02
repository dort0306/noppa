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
  const byProviderId=new Map<string,{aliases:Set<string>,years:Set<string>}>()
  for (const cacheRow of db.prepare(`SELECT key,hits FROM search_cache
    WHERE json_extract(key,'$[0]')=? AND json_extract(key,'$[1]')=?`).iterate(source,provider)) {
    // The cache key owns the category namespace; provider IDs are only unique
    // within a category, so never compare bare numeric IDs across providers.
    const category=provider==='bangumi'?'subject':JSON.parse(String(cacheRow.key))[2]
    for (const hit of JSON.parse(String(cacheRow.hits)) as Hit[]) {
      const externalId=category+':'+hit.id
      const aliasEntry=byProviderId.get(externalId)??{aliases:new Set<string>(),years:new Set<string>()}
      const date=hit.date || hit.first_air_date || hit.release_date
      if (typeof date==='string' && /^\d{4}/.test(date)) aliasEntry.years.add(date.slice(0,4))
      for (const name of [hit.name,hit.title,hit.name_cn,hit.original_name,hit.original_title])
        if (typeof name==='string') aliasEntry.aliases.add(name)
      byProviderId.set(externalId,aliasEntry)
    }
  }
  return byProviderId
}

/** Use cached evidence first, then request only the existing provider ID. Never replace
 * a chosen provider object or change work membership, numbering or history. */
export async function recheck(db:DatabaseSync,source:string,provider:Provider,signal:AbortSignal,
  progress:(state:BatchProgress)=>void,selection?:ReadonlyMap<string,number>,request?:typeof fetch) {
  await worker(db,signal,source)
  const recheckRows=db.prepare(`SELECT i.id,i.revision,i.title,i.episode,i.season,p.id presentation,
      p.external,p.language,p.title name,p.released FROM items i JOIN presentations p ON p.owner=coalesce(i.work,i.id)
    WHERE i.archived=0 AND p.provider=? AND EXISTS(SELECT 1 FROM bindings b JOIN locations l ON b.asset=l.asset
      WHERE b.item=i.id AND l.source=?)`).all(provider,source)
    .filter(itemRow=>!selection || selection.get(String(itemRow.id))===itemRow.revision)
  const cachedAliases=aliases(db,source,provider)
  const readGrant=()=>db.prepare('SELECT token,until_ms FROM grants WHERE source=? AND provider=?').get(source,provider)
  const grantToken=readGrant()?.token
  const tmdbCredential=provider==='tmdb'?tmdbToken(db):undefined
  // Offline rechecks may use cached evidence. A direct lookup additionally needs
  // the original grant token and, for TMDB, the same credential as at batch start.
  const isAuthorized=()=>!!grantToken && readGrant()?.token===grantToken &&
    (provider!=='tmdb' || (!!tmdbCredential && tmdbCredential===tmdbToken(db)))
  const failedLookupKeys=new Set<string>()
  const readDirectCache=db.prepare('SELECT hits,fetched FROM search_cache WHERE key=?')
  const state:BatchProgress & {corrected:number}={total:recheckRows.length,processed:0,matched:0,corrected:0,skipped:0,review:0,failed:0}
  progress({...state})
  const isStillValid=db.prepare(`SELECT 1 FROM items i JOIN presentations p ON p.owner=coalesce(i.work,i.id)
    WHERE i.id=? AND i.revision=? AND i.archived=0 AND i.recognition!='manual' AND p.id=? AND i.title IS ?
      AND (SELECT count(*) FROM bindings WHERE item=i.id)=1
      AND NOT EXISTS(SELECT 1 FROM locks WHERE item=i.id)
      AND NOT EXISTS(SELECT 1 FROM local_only WHERE item=i.id)`)
  const inferenceGeneration=()=>db.prepare('SELECT token FROM inference_grant').get()?.token
  const inferenceToken=inferenceGeneration()
  for (const itemRow of recheckRows) {
    if (signal.aborted) break
    const itemId=String(itemRow.id)
    try {
      const localCandidate=localInput(db,itemId,source)
      const isCurrent=()=>!signal.aborted && !!isStillValid.get(itemId,itemRow.revision,itemRow.presentation,itemRow.title)
        && localInput(db,itemId,source)?.id===localCandidate?.id && inferenceGeneration()===inferenceToken
      if (!localCandidate || !isCurrent()) {state.skipped++;continue}
      const parsedFilename=JSON.parse(String(localCandidate.parsed))
      const parsedFields=parsedFilename.fields as {kind:string,value:string}[]
      const parsedYear=parsedFields.find(field=>field.kind==='year')?.value
      const externalId=String(itemRow.external)
      const savedAliases=cachedAliases.get(externalId)
      // The saved provider title is always evidence; cached aliases only add
      // alternatives from the same source/provider namespace.
      const knownTitleOptions=new Set([String(itemRow.name),...savedAliases?.aliases??[]])
      const matchTitle=(value:string)=>Array.from(knownTitleOptions,
        alias=>checkedTitle({id:0,name:alias},value,parsedFilename)).find(Boolean)
      const rangeIsAmbiguous=parsedFields.some(field=>field.kind==='through') ||
        itemRow.episode!==localCandidate.episode || itemRow.season!==localCandidate.season
      const cachedYear=savedAliases?.years.size===1?[...savedAliases.years][0]:''
      let released=String(itemRow.released || cachedYear)
      let matchedTitle=matchTitle(String(localCandidate.title))
      if (!matchedTitle && itemRow.title!==localCandidate.title && db.prepare(`SELECT 1 FROM candidates WHERE item=?
          AND provider='verified' AND title=? AND external=? AND json_extract(reason,'$[0]')=?
          AND json_extract(reason,'$[1]')=?`).get(itemId,itemRow.title,itemRow.external,localCandidate.id,provider))
        matchedTitle=matchTitle(String(itemRow.title))

      // Validate the stored namespace before using the direct lookup. A complete
      // but inconclusive response is reused for a day, including across restarts.
      const externalParts=(provider==='tmdb'?/^(tv|movie):([1-9]\d{0,9})$/:/^(subject):([1-9]\d{0,9})$/).exec(externalId)
      let fetchedOnline=false,fetchedDetail=false
      if (!rangeIsAmbiguous && externalParts && (!matchedTitle ||
          (parsedYear && !released.startsWith(parsedYear)))) {
        const category=externalParts[1]==='movie'?'movie':'tv'
        const language=String(itemRow.language || 'zh-CN')
        const providerId=Number(externalParts[2])
        const cacheKey=detailKey(source,provider,category,language,providerId)
        let detailRecord=readDirectCache.get(cacheKey)
        if (isAuthorized() && (!detailRecord || Date.now()-Number(detailRecord.fetched)>86400000)) {
          if (Number(readGrant()?.until_ms)>Date.now()) throw Error('Provider paused')
          if (failedLookupKeys.has(cacheKey)) {state.failed++;continue}
          fetchedOnline=true
          try {
            await search(db,itemId,source,provider,language,category,request,true,signal,undefined,
              '#'+providerId,undefined,()=>isCurrent() && isAuthorized())
            detailRecord=readDirectCache.get(cacheKey)
            if (!detailRecord) throw Error('Missing provider detail')
            state.supplemented=(state.supplemented??0)+1
          } catch (error) {
            if (!isCurrent() || !isAuthorized()) {state.skipped++;continue}
            failedLookupKeys.add(cacheKey)
            throw error
          }
        }
        if (detailRecord) {
          const hit=(JSON.parse(String(detailRecord.hits)) as Hit[]).find(candidate=>candidate.id===providerId)
          if (hit) {
            fetchedDetail=true
            released=hit.date || hit.first_air_date || hit.release_date || released
            for (const name of [hit.name,hit.name_cn,hit.title,hit.original_name,hit.original_title])
              if (name) knownTitleOptions.add(name)
            matchedTitle??=matchTitle(String(localCandidate.title))
          }
        }
      }
      let reviewReason=rangeIsAmbiguous?'季集或文件范围需核对':
        parsedYear && !released.startsWith(parsedYear)?'年份不符或缺失':''
      // Local inference is the last automated check against the combined aliases.
      if (!reviewReason && !matchedTitle && inferenceToken) {
        const suggestion=await enhance(db,itemId,source,signal,undefined,true)
        if (suggestion.title) matchedTitle=matchTitle(suggestion.title)
      }
      if (!matchedTitle && !reviewReason) reviewReason=fetchedDetail?'补查后片名仍与本地证据不符':'缓存片名与本地证据不符'
      atomic(db,()=>{
        if (!isCurrent() || (fetchedOnline && !isAuthorized())) {state.skipped++;return}
        if (reviewReason || !matchedTitle) {
          db.prepare('INSERT OR REPLACE INTO match_reviews VALUES(?,?,?,?,?,?)')
            .run(itemId,source,provider,itemRow.revision,'复核 · '+reviewReason,'[]')
          state.review++
          return
        }
        db.prepare('DELETE FROM match_reviews WHERE item=? AND source=? AND provider=?').run(itemId,source,provider)
        if (matchedTitle!==itemRow.title) {
          db.prepare("INSERT INTO candidates VALUES(?,?,?,'verified',?,?,?,NULL,NULL,?,?)")
            .run(randomUUID(),itemId,localCandidate.evidence,itemRow.external,itemRow.language,matchedTitle,
              JSON.stringify([localCandidate.id,provider]),itemRow.revision)
          refresh(db,itemId)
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
  if (state.failed && !signal.aborted && isAuthorized() && Number(readGrant()?.until_ms)>Date.now())
    throw Error('Provider paused')
  return state
}
