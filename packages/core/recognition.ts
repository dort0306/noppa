import { infer, processor } from './parser.ts'
import { extname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { atomic } from './schema.ts'

/** Evidence offsets address the unmodified UTF-16 input, end exclusive. */
function fallback(rawFilename: string) {
  const stem = rawFilename.slice(0,rawFilename.length-extname(rawFilename).length)
  const fields: {kind:string,value:string,start:number,end:number}[] = []
  const warnings: string[] = []
  function addField(kind:string,start:number,value:string) {
    fields.push({kind,start,end:start+value.length,value})
  }
  const groupMatch = /^\[([^\]]+)\]/u.exec(stem)
  if (groupMatch) addField('group',1,groupMatch[1])
  let end = stem.length
  const start = groupMatch?.[0].length ?? 0
  for (const [kind,pattern] of [
    ['checksum',/\b[A-F0-9]{8}\b/giu],
    ['language',/\b(?:CHS|CHT|JP|JPN|ENG|GB|BIG5)(?:&(?:CHS|CHT|JP|JPN|ENG))*\b/giu],
    ['edition',/\b(?:BD(?:Rip)?|Blu-ray|TV|WEB-DL|DVD)\b/giu],
    ['technical',/\b(?:\d{3,4}p|\d{3,4}x\d{3,4}|HEVC|AV1|AAC|FLAC|[xh]26[45]|10bit)\b/giu],
    ['special',/\b(?:OVA|OAD|SP|Short Episode)\b/giu],
    ['year',/\b(?:19|20)\d\d\b/gu],
  ] as const) {
    for (const hit of stem.matchAll(pattern)) {
      if (hit.index < start) continue
      addField(kind,hit.index,hit[0])
      end = Math.min(end,hit.index)
    }
  }
  const episodeMatch = /(?:^|[\s._\[-])(?:S(\d{1,3})E|EP?)?(\d{1,3})(?:\s*[-–~]\s*(\d{1,3}))?(?=$|[\s._\[\]-])/diu
    .exec(stem.slice(start))
  if (episodeMatch && !/剧场版|劇場版/u.test(stem.slice(start,start+episodeMatch.index))) {
    for (const [captureGroup,kind] of [[1,'season'],[2,'episode'],[3,'through']] as const) {
      if (episodeMatch[captureGroup])
        addField(kind,start+episodeMatch.indices![captureGroup]![0],episodeMatch[captureGroup])
    }
    if (episodeMatch[3]) warnings.push('range-needs-boundaries')
    end = Math.min(end,start+episodeMatch.index)
  }
  const romanSeason = /\b(II|III|IV|V)[\s._-]*$/u.exec(stem.slice(start,end))
  if (romanSeason) {
    addField('season',start+romanSeason.index,romanSeason[1])
    end = start+romanSeason.index
  }
  for (const hit of stem.slice(start,end).matchAll(/[^/|【】[\]]+/gu)) {
    const value = hit[0].replace(/^[\s._(-]+|[\s._(-]+$/gu,'')
    if (value) addField('title',start+hit.index+hit[0].indexOf(value),value)
  }
  if (!fields.some(field=>field.kind==='title')) warnings.push('unknown-title')
  return {raw:rawFilename,version:'rules-1',fields,warnings}
}

function restorePrefix(rawFilename:string,fields:ReturnType<typeof fallback>['fields'],
  fallbackParse=fallback(rawFilename)) {
  let changed=false
  // Restore a contiguous numeric prefix only at a rule-confirmed title boundary.
  // Leave the original inference spans untouched for diagnostics.
  for (const field of fields) {
    if (field.kind!=='title' || !/^\p{L}/u.test(field.value)) continue
    const prefixField=fallbackParse.fields.find(localField=>localField.kind==='title' &&
      localField.start<field.start && /^\d+$/.test(rawFilename.slice(localField.start,field.start)))
    if (prefixField) {
      changed=true
      field.start=prefixField.start
      field.value=rawFilename.slice(field.start,field.end)
    }
  }
  return changed
}

/** Repair old projections on rescan without rerunning inference or modifying raw spans. */
export function repairTitle(db:DatabaseSync,evidenceId:string,rawFilename:string,parsedJson:string) {
  const parsedFilename=JSON.parse(parsedJson)
  if (parsedFilename.raw===rawFilename && Array.isArray(parsedFilename.fields) &&
      restorePrefix(rawFilename,parsedFilename.fields))
    recordParse(db,evidenceId,parsedFilename)
}

/** Keep the original model spans for review, even when catalog safeguards override a guess. */
export function parseFilename(rawFilename:string) {
  const fallbackParse=fallback(rawFilename)
  try {
    const {spans:modelSpans,offsets:codePointOffsets}=infer(rawFilename)
    const labelKinds:Record<string,string>={SOURCE:'edition',SUBTITLE:'language',RESOLUTION:'technical',
      VIDEO:'technical',AUDIO:'technical'}
    const fields=modelSpans.map(([spanStart,spanEnd,label])=>{
      const start=codePointOffsets[spanStart],end=codePointOffsets[spanEnd]
      if (start===undefined || end===undefined || end<=start) throw Error('Invalid span')
      return {start,end,kind:labelKinds[label]??label.toLowerCase(),value:rawFilename.slice(start,end)}
    })
    restorePrefix(rawFilename,fields,fallbackParse)
    // A release group, a movie ordinal and an episode range must never become an automatic match.
    const localGroup=fallbackParse.fields.find(field=>field.kind==='group')
    const hasEpisodeRange=fallbackParse.warnings.includes('range-needs-boundaries')
    const isMovie=/剧场版|劇場版/u.test(rawFilename)
    const safeFields=fields.filter(field=>!(field.kind==='title' && localGroup && field.start<localGroup.end) &&
      !(field.kind==='episode' && (isMovie || hasEpisodeRange)) && !(hasEpisodeRange && field.kind==='title'))
    for (const fallbackField of fallbackParse.fields) {
      if (!safeFields.some(field=>field.kind===fallbackField.kind) ||
          hasEpisodeRange && fallbackField.kind==='title') safeFields.push(fallbackField)
    }
    return {raw:rawFilename,version:processor,fields:safeFields,warnings:fallbackParse.warnings,spans:modelSpans}
  } catch {
    fallbackParse.warnings.push('rc1-unavailable')
    return fallbackParse
  }
}

/** Recompute display values without changing identity or clearing other field locks. */
export function refresh(db:DatabaseSync,item:string) {
  const fieldLocks = Object.fromEntries(db.prepare('SELECT field,value FROM locks WHERE item=?')
    .all(item).map(lockRow=>[String(lockRow.field),JSON.parse(String(lockRow.value))]))
  const confirmedCandidate = db.prepare('SELECT * FROM candidates WHERE item=? AND id=?')
    .get(item,fieldLocks.match ?? null)
  // Explicitly created items and multi-file cuts have no unambiguous default filename.
  const localCandidate = db.prepare(`SELECT c.* FROM candidates c JOIN items i ON i.id=c.item
    JOIN evidence e ON c.evidence=e.id JOIN locations l USING(source,path,asset)
    JOIN bindings b ON b.asset=e.asset AND b.item=i.id
    WHERE c.item=? AND c.provider='local' AND i.recognition!='manual'
      AND (SELECT count(*) FROM bindings WHERE item=i.id)=1
    ORDER BY c.rowid DESC LIMIT 1`).get(item)
  // An online projection expires when its local parse or provider object changes.
  const verifiedCandidate=localCandidate && db.prepare(`SELECT c.title FROM candidates c JOIN items i ON i.id=c.item
    JOIN presentations p ON p.owner=coalesce(i.work,i.id) AND p.external=c.external
      AND p.provider=json_extract(c.reason,'$[1]')
    WHERE c.item=? AND c.provider='verified' AND json_extract(c.reason,'$[0]')=?
    ORDER BY c.rowid DESC LIMIT 1`).get(item,localCandidate.id)
  const originalProjection = JSON.parse(String(db.prepare('SELECT original FROM items WHERE id=?').get(item)!.original))
  // Locks win over confirmed, verified and local projections in that order.
  db.prepare('UPDATE items SET title=?,season=?,episode=? WHERE id=?').run(
    fieldLocks.title ?? confirmedCandidate?.title ?? verifiedCandidate?.title ??
      localCandidate?.title ?? originalProjection.title,
    fieldLocks.season ?? confirmedCandidate?.season ?? localCandidate?.season ?? null,
    fieldLocks.episode ?? confirmedCandidate?.episode ?? localCandidate?.episode ?? originalProjection.episode,item)
}

export function recordParse(db:DatabaseSync,evidenceId:string,parsedFilename:ReturnType<typeof parseFilename>) {
  db.prepare('UPDATE evidence SET raw=?,parsed=? WHERE id=?').run(parsedFilename.raw,JSON.stringify(parsedFilename),evidenceId)
  const parsedFieldValue = (kind:string) => parsedFilename.fields.find(field=>field.kind===kind)?.value
  const title = parsedFieldValue('title')
  if (!title) return
  const seasonValue = parsedFieldValue('season')
  const romanIndex=['I','II','III','IV','V'].indexOf(seasonValue??'')
  const seasonNumber=romanIndex>=0?romanIndex+1:seasonValue?.match(/\d+/)?.[0]
  const episodeNumber=parsedFieldValue('episode')?.match(/^(?:EP?)?(\d{1,4})$/i)?.[1]
  for (const affectedItem of db.prepare(`SELECT DISTINCT i.id,i.revision FROM evidence e JOIN bindings b ON b.asset=e.asset
    JOIN items i ON i.id=b.item WHERE e.id=?`).all(evidenceId)) {
    db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),affectedItem.id,evidenceId,
      'local',null,null,title,seasonNumber==null?null:Number(seasonNumber),
      parsedFieldValue('through') || !episodeNumber ? null : Number(episodeNumber),
      JSON.stringify([parsedFilename.version,...parsedFilename.warnings]),affectedItem.revision)
    // Automatic parses never choose between competing files or overwrite a manual choice.
    if (db.prepare(`SELECT 1 FROM items i JOIN bindings b ON b.item=i.id
      WHERE i.id=? AND i.recognition!='manual' GROUP BY i.id HAVING count(*)=1`).get(affectedItem.id)) {
      refresh(db,String(affectedItem.id))
    }
  }
}

export function correct(db:DatabaseSync,item:string,expectedRevision:number,field:string,value:unknown,unlock=false) {
  return atomic(db,()=>{
    const currentItem = db.prepare('SELECT revision FROM items WHERE id=?').get(item)
    if (!currentItem || currentItem.revision!==expectedRevision) throw Error('Revision conflict '+currentItem?.revision)
    if (!['match','title','season','episode'].includes(field)) throw Error('Unknown field')
    // Unlocking removes only the selected lock. Unlocking is still a revisioned
    // write so a concurrent edit cannot be silently overwritten by stale UI state.
    if (unlock) db.prepare('DELETE FROM locks WHERE item=? AND field=?').run(item,field)
    else {
      if (field==='match') {
        // A match lock must reference a candidate backed by evidence from the
        // same item; accepting an arbitrary candidate ID would cross identities.
        if (typeof value!=='string' || !db.prepare(`SELECT 1 FROM candidates c JOIN evidence e ON c.evidence=e.id
          JOIN locations l USING(source,path,asset) JOIN bindings b ON b.asset=e.asset
          WHERE c.id=? AND c.item=? AND b.item=c.item`).get(value,item)) throw Error('Wrong candidate')
      } else if (field==='title' ? typeof value!=='string' || !value.trim() :
          typeof value!=='number' || !Number.isSafeInteger(value) || value<0) throw Error('Invalid value')
      db.prepare('INSERT OR REPLACE INTO locks VALUES(?,?,?)').run(item,field,JSON.stringify(value))
    }
    refresh(db,item)
    db.prepare('UPDATE items SET revision=revision+1 WHERE id=?').run(item)
    return {revision:expectedRevision+1}
  })
}
