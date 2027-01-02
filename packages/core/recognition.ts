import { infer, processor } from './parser.ts'
import { extname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { atomic } from './schema.ts'

/** Evidence offsets address the unmodified UTF-16 input, end exclusive. */
function fallback(raw: string) {
  const stem = raw.slice(0,raw.length-extname(raw).length)
  const fields: {kind:string,value:string,start:number,end:number}[] = []
  const warnings: string[] = []
  function add(kind:string,start:number,value:string) {
    fields.push({kind,start,end:start+value.length,value})
  }
  const group = /^\[([^\]]+)\]/u.exec(stem)
  if (group) add('group',1,group[1])
  let end = stem.length
  const start = group?.[0].length ?? 0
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
      add(kind,hit.index,hit[0])
      end = Math.min(end,hit.index)
    }
  }
  const episode = /(?:^|[\s._\[-])(?:S(\d{1,3})E|EP?)?(\d{1,3})(?:\s*[-–~]\s*(\d{1,3}))?(?=$|[\s._\[\]-])/diu
    .exec(stem.slice(start))
  if (episode && !/剧场版|劇場版/u.test(stem.slice(start,start+episode.index))) {
    for (const [i,kind] of [[1,'season'],[2,'episode'],[3,'through']] as const) {
      if (episode[i]) add(kind,start+episode.indices![i]![0],episode[i])
    }
    if (episode[3]) warnings.push('range-needs-boundaries')
    end = Math.min(end,start+episode.index)
  }
  const roman = /\b(II|III|IV|V)[\s._-]*$/u.exec(stem.slice(start,end))
  if (roman) {
    add('season',start+roman.index,roman[1])
    end = start+roman.index
  }
  for (const hit of stem.slice(start,end).matchAll(/[^/|【】[\]]+/gu)) {
    const value = hit[0].replace(/^[\s._(-]+|[\s._(-]+$/gu,'')
    if (value) add('title',start+hit.index+hit[0].indexOf(value),value)
  }
  if (!fields.some(f=>f.kind==='title')) warnings.push('unknown-title')
  return {raw,version:'rules-1',fields,warnings}
}

function restorePrefix(raw:string,fields:ReturnType<typeof fallback>['fields'],local=fallback(raw)) {
  let changed=false
  // Restore a contiguous numeric prefix only at a rule-confirmed title boundary.
  // Leave the original inference spans untouched for diagnostics.
  for (const field of fields) {
    if (field.kind!=='title' || !/^\p{L}/u.test(field.value)) continue
    const prefix=local.fields.find(f=>f.kind==='title' && f.start<field.start &&
      /^\d+$/.test(raw.slice(f.start,field.start)))
    if (prefix) {
      changed=true
      field.start=prefix.start
      field.value=raw.slice(field.start,field.end)
    }
  }
  return changed
}

/** Repair old projections on rescan without rerunning inference or modifying raw spans. */
export function repairTitle(db:DatabaseSync,id:string,raw:string,json:string) {
  const parsed=JSON.parse(json)
  if (parsed.raw===raw && Array.isArray(parsed.fields) && restorePrefix(raw,parsed.fields))
    recordParse(db,id,parsed)
}

/** Keep the original model spans for review, even when catalog safeguards override a guess. */
export function parseFilename(raw:string) {
  const local=fallback(raw)
  try {
    const {spans,offsets}=infer(raw)
    const kinds:Record<string,string>={SOURCE:'edition',SUBTITLE:'language',RESOLUTION:'technical',
      VIDEO:'technical',AUDIO:'technical'}
    const fields=spans.map(([a,b,label])=>{
      const start=offsets[a],end=offsets[b]
      if (start===undefined || end===undefined || end<=start) throw Error('Invalid span')
      return {start,end,kind:kinds[label]??label.toLowerCase(),value:raw.slice(start,end)}
    })
    restorePrefix(raw,fields,local)
    // A release group, a movie ordinal and an episode range must never become an automatic match.
    const group=local.fields.find(f=>f.kind==='group')
    const range=local.warnings.includes('range-needs-boundaries')
    const movie=/剧场版|劇場版/u.test(raw)
    const safe=fields.filter(f=>!(f.kind==='title' && group && f.start<group.end) &&
      !(f.kind==='episode' && (movie || range)) && !(range && f.kind==='title'))
    for (const field of local.fields) {
      if (!safe.some(f=>f.kind===field.kind) || range && field.kind==='title') safe.push(field)
    }
    return {raw,version:processor,fields:safe,warnings:local.warnings,spans}
  } catch {
    local.warnings.push('rc1-unavailable')
    return local
  }
}

/** Recompute display values without changing identity or clearing other field locks. */
export function refresh(db:DatabaseSync,item:string) {
  const locks = Object.fromEntries(db.prepare('SELECT field,value FROM locks WHERE item=?')
    .all(item).map(r=>[String(r.field),JSON.parse(String(r.value))]))
  const confirmed = db.prepare('SELECT * FROM candidates WHERE item=? AND id=?').get(item,locks.match ?? null)
  // Explicitly created items and multi-file cuts have no unambiguous default filename.
  const local = db.prepare(`SELECT c.* FROM candidates c JOIN items i ON i.id=c.item
    JOIN evidence e ON c.evidence=e.id JOIN locations l USING(source,path,asset)
    JOIN bindings b ON b.asset=e.asset AND b.item=i.id
    WHERE c.item=? AND c.provider='local' AND i.recognition!='manual'
      AND (SELECT count(*) FROM bindings WHERE item=i.id)=1
    ORDER BY c.rowid DESC LIMIT 1`).get(item)
  // An online projection expires when its local parse or provider object changes.
  const verified=local && db.prepare(`SELECT c.title FROM candidates c JOIN items i ON i.id=c.item
    JOIN presentations p ON p.owner=coalesce(i.work,i.id) AND p.external=c.external
      AND p.provider=json_extract(c.reason,'$[1]')
    WHERE c.item=? AND c.provider='verified' AND json_extract(c.reason,'$[0]')=?
    ORDER BY c.rowid DESC LIMIT 1`).get(item,local.id)
  const original = JSON.parse(String(db.prepare('SELECT original FROM items WHERE id=?').get(item)!.original))
  db.prepare('UPDATE items SET title=?,season=?,episode=? WHERE id=?').run(
    locks.title ?? confirmed?.title ?? verified?.title ?? local?.title ?? original.title,
    locks.season ?? confirmed?.season ?? local?.season ?? null,
    locks.episode ?? confirmed?.episode ?? local?.episode ?? original.episode,item)
}

export function recordParse(db:DatabaseSync,id:string,parsed:ReturnType<typeof parseFilename>) {
  db.prepare('UPDATE evidence SET raw=?,parsed=? WHERE id=?').run(parsed.raw,JSON.stringify(parsed),id)
  const value = (kind:string) => parsed.fields.find(f=>f.kind===kind)?.value
  const title = value('title')
  if (!title) return
  const season = value('season')
  const roman=['I','II','III','IV','V'].indexOf(season??'')
  const number=roman>=0?roman+1:season?.match(/\d+/)?.[0]
  const episode=value('episode')?.match(/^(?:EP?)?(\d{1,4})$/i)?.[1]
  for (const row of db.prepare(`SELECT DISTINCT i.id,i.revision FROM evidence e JOIN bindings b ON b.asset=e.asset
    JOIN items i ON i.id=b.item WHERE e.id=?`).all(id)) {
    db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),row.id,id,'local',
      null,null,title,number==null?null:Number(number),value('through') || !episode ? null : Number(episode),
      JSON.stringify([parsed.version,...parsed.warnings]),row.revision)
    // Automatic parses never choose between competing files or overwrite a manual choice.
    if (db.prepare(`SELECT 1 FROM items i JOIN bindings b ON b.item=i.id
      WHERE i.id=? AND i.recognition!='manual' GROUP BY i.id HAVING count(*)=1`).get(row.id)) {
      refresh(db,String(row.id))
    }
  }
}

export function correct(db:DatabaseSync,item:string,expected:number,field:string,value:unknown,unlock=false) {
  return atomic(db,()=>{
    const current = db.prepare('SELECT revision FROM items WHERE id=?').get(item)
    if (!current || current.revision!==expected) throw Error('Revision conflict '+current?.revision)
    if (!['match','title','season','episode'].includes(field)) throw Error('Unknown field')
    if (unlock) db.prepare('DELETE FROM locks WHERE item=? AND field=?').run(item,field)
    else {
      if (field==='match') {
        if (typeof value!=='string' || !db.prepare(`SELECT 1 FROM candidates c JOIN evidence e ON c.evidence=e.id
          JOIN locations l USING(source,path,asset) JOIN bindings b ON b.asset=e.asset
          WHERE c.id=? AND c.item=? AND b.item=c.item`).get(value,item)) throw Error('Wrong candidate')
      } else if (field==='title' ? typeof value!=='string' || !value.trim() :
          typeof value!=='number' || !Number.isSafeInteger(value) || value<0) throw Error('Invalid value')
      db.prepare('INSERT OR REPLACE INTO locks VALUES(?,?,?)').run(item,field,JSON.stringify(value))
    }
    refresh(db,item)
    db.prepare('UPDATE items SET revision=revision+1 WHERE id=?').run(item)
    return {revision:expected+1}
  })
}
