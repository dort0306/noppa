import { extname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { atomic } from './schema.ts'

/** Evidence offsets address the unmodified UTF-16 input, end exclusive. */
export function parseFilename(raw: string) {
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
    ORDER BY c.rowid LIMIT 1`).get(item)
  const original = JSON.parse(String(db.prepare('SELECT original FROM items WHERE id=?').get(item)!.original))
  db.prepare('UPDATE items SET title=?,season=?,episode=? WHERE id=?').run(
    locks.title ?? confirmed?.title ?? local?.title ?? original.title,
    locks.season ?? confirmed?.season ?? local?.season ?? null,
    locks.episode ?? confirmed?.episode ?? local?.episode ?? original.episode,item)
}

export function recordParse(db:DatabaseSync,id:string,parsed:ReturnType<typeof parseFilename>) {
  db.prepare('UPDATE evidence SET raw=?,parsed=? WHERE id=?').run(parsed.raw,JSON.stringify(parsed),id)
  const value = (kind:string) => parsed.fields.find(f=>f.kind===kind)?.value
  const title = value('title')
  if (!title) return
  const season = value('season')
  const number = season && (Number(season) || ['','','II','III','IV','V'].indexOf(season))
  for (const row of db.prepare(`SELECT DISTINCT i.id,i.revision FROM evidence e JOIN bindings b ON b.asset=e.asset
    JOIN items i ON i.id=b.item WHERE e.id=?`).all(id)) {
    db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),row.id,id,'local',
      null,null,title,number ?? null,value('through') ? null : Number(value('episode')) || null,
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
