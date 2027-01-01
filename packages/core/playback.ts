import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { atomic } from './schema.ts'
import { checkedPath } from './verify.ts'

export type Part = {binding:string,asset:string,path:string,startMs:number,endMs:number|null}
export type Plan = {session:string,item:string,path:string,resumeMs:number,
  timeline?:string,revision?:number,parts?:Part[],index?:number}
export type EventKind = 'progress' | 'paused' | 'ended' | 'stopped' | 'error'

/** A null total means an earlier part has no trusted length. Never invent that duration. */
function position(parts:Record<string,unknown>[],index:number,offset:number) {
  for (const p of parts.slice(0,index)) {
    if (p.end_ms===null) return null
    offset+=Number(p.end_ms)-Number(p.start_ms)
  }
  return offset
}

export function createPlan(db:DatabaseSync,item:string,selection?:string) {
  return atomic(db,()=>{
    const axes=db.prepare(`SELECT t.*,i.revision FROM timelines t JOIN items i ON i.id=t.item
      WHERE t.item=? AND i.archived=0`).all(item)
    const axis=selection?axes.find(t=>t.id===selection):axes.length===1?axes[0]:undefined
    if (!axis || axis.pending) throw Error('Item unavailable or ambiguous '+JSON.stringify(axes.map(t=>[t.id,t.label])))
    const rows=db.prepare('SELECT * FROM bindings WHERE timeline=? AND item=? ORDER BY part').all(axis.id,item)
    const parts=rows.map(b=>{
      const locations=db.prepare(`SELECT s.root,l.path,p.stamp FROM locations l JOIN sources s ON s.id=l.source
        JOIN evidence e USING(source,path,asset) LEFT JOIN proofs p ON p.evidence=e.id
        WHERE l.asset=? AND s.state='online' AND l.state='available' ORDER BY l.source,l.path`).all(b.asset)
      let path=''
      for (const l of locations) {
        try {
          const root=String(l.root), name=String(l.path)
          const checked=checkedPath(root,name)
          if (l.stamp && checked.stamp!==l.stamp) continue
          path=checked.file
          break
        } catch { /* Try only another location belonging to this asset. */ }
      }
      return {binding:String(b.id),asset:String(b.asset),path,startMs:Number(b.start_ms),
        endMs:b.end_ms===null?null:Number(b.end_ms)}
    })
    const saved=db.prepare('SELECT * FROM checkpoints WHERE timeline=?').get(axis.id)
    const index=saved?parts.findIndex(b=>b.binding===saved.binding):0
    const current=parts[index]
    if (!current?.path) throw Error('Item unavailable or ambiguous')
    const offset=Number(saved?.offset_ms??0)
    const session=randomUUID()
    db.prepare(`INSERT INTO playback(item,asset,session,timeline,revision,position_ms) VALUES(?,?,?,?,?,?)
      ON CONFLICT(item) DO UPDATE SET session=excluded.session,seq=0,state='opening',asset=excluded.asset,
      timeline=excluded.timeline,revision=excluded.revision,position_ms=excluded.position_ms`)
      .run(item,current.asset,session,axis.id,axis.revision,position(rows,index,offset))
    db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?,?)').run(axis.id,current.binding,offset)
    return {session,item,path:current.path,resumeMs:current.startMs+offset,timeline:String(axis.id),
      revision:Number(axis.revision),parts,index}
  })
}

/** Reports carry binding-relative offsets in ms. Advancing commits the next anchor before loading it. */
export function report(db:DatabaseSync,session:string,seq:number,kind:EventKind,ms:number,binding?:string,
  seekBinding?:string) {
  if (!Number.isSafeInteger(seq) || seq<1 || !Number.isSafeInteger(ms) || ms<0 ||
      !['progress','paused','ended','stopped','error'].includes(kind)) throw Error('Invalid event')
  return atomic(db,()=>{
    const owner=db.prepare(`SELECT p.*,c.binding,c.offset_ms FROM playback p JOIN checkpoints c ON c.timeline=p.timeline
      JOIN items i ON i.id=p.item AND i.revision=p.revision
      WHERE session=? AND seq<? AND state IN ('opening','progress','paused')`).get(session,seq)
    if (!owner) return false
    const parts=db.prepare('SELECT * FROM bindings WHERE timeline=? ORDER BY part').all(owner.timeline)
    let index=parts.findIndex(p=>p.id===owner.binding)
    if (index<0 || (binding!==undefined || parts.length>1) && owner.binding!==binding) return false
    if (seekBinding) {
      if (kind!=='progress') return false
      index=parts.findIndex(p=>p.id===seekBinding)
      if (index<0) return false
    }
    const part=parts[index]
    const duration=part.end_ms===null?Infinity:Number(part.end_ms)-Number(part.start_ms)
    if (kind==='error') ms=Number(owner.offset_ms)
    else if (kind==='ended') {
      if (duration!==Infinity && (ms<duration-Math.min(300,duration/5) || ms>duration)) return false
      index=(index+1)%parts.length
      ms=0
      if (index!==0) kind='progress'
    } else if (ms>=duration) return false
    const next=parts[index]
    db.prepare('UPDATE checkpoints SET binding=?,offset_ms=? WHERE timeline=?').run(next.id,ms,owner.timeline)
    db.prepare(`UPDATE playback SET seq=?,state=?,position_ms=?,asset=?,
      watched=CASE WHEN ?='ended' THEN 1 ELSE watched END WHERE session=?`)
      .run(seq,kind,position(parts,index,ms),next.asset,kind,session)
    return true
  })
}
