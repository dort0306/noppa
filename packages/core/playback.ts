import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { atomic } from './schema.ts'
import { checkedPath } from './verify.ts'

export type Part = {binding:string,asset:string,path:string,startMs:number,endMs:number|null}
export type Plan = {session:string,item:string,path:string,resumeMs:number,
  timeline?:string,revision?:number,parts?:Part[],index?:number}
export type EventKind = 'progress' | 'paused' | 'ended' | 'stopped' | 'error'

/** A null total means an earlier part has no trusted length. Never invent that duration. */
function position(partRecords:Record<string,unknown>[],partIndex:number,offsetMs:number) {
  // Fold complete earlier parts into an item-relative position. A part with no
  // trusted end makes every later position unknowable rather than approximate.
  for (const earlierPart of partRecords.slice(0,partIndex)) {
    if (earlierPart.end_ms===null) return null
    offsetMs+=Number(earlierPart.end_ms)-Number(earlierPart.start_ms)
  }
  return offsetMs
}

export function createPlan(db:DatabaseSync,item:string,timelineSelection?:string) {
  return atomic(db,()=>{
    const timelines=db.prepare(`SELECT t.*,i.revision FROM timelines t JOIN items i ON i.id=t.item
      WHERE t.item=? AND i.archived=0`).all(item)
    // An unspecified selection is safe only when exactly one timeline exists.
    const selectedTimeline=timelineSelection?timelines.find(timeline=>timeline.id===timelineSelection)
      :timelines.length===1?timelines[0]:undefined
    if (!selectedTimeline || selectedTimeline.pending)
      throw Error('Item unavailable or ambiguous '+JSON.stringify(timelines.map(timeline=>[timeline.id,timeline.label])))
    const bindingRows=db.prepare('SELECT * FROM bindings WHERE timeline=? AND item=? ORDER BY part')
      .all(selectedTimeline.id,item)
    const parts=bindingRows.map(bindingRow=>{
      const candidateLocations=db.prepare(`SELECT s.root,l.path,p.stamp FROM locations l JOIN sources s ON s.id=l.source
        JOIN evidence e USING(source,path,asset) LEFT JOIN proofs p ON p.evidence=e.id
        WHERE l.asset=? AND s.state='online' AND l.state='available' ORDER BY l.source,l.path`).all(bindingRow.asset)
      let path=''
      // Pick the first available location whose path still resolves inside its
      // source. A proven file that changed its stamp is skipped in favor of a copy.
      for (const location of candidateLocations) {
        try {
          const sourceRoot=String(location.root), relativePath=String(location.path)
          const checkedLocation=checkedPath(sourceRoot,relativePath)
          if (location.stamp && checkedLocation.stamp!==location.stamp) continue
          path=checkedLocation.file
          break
        } catch { /* Try only another location belonging to this asset. */ }
      }
      return {binding:String(bindingRow.id),asset:String(bindingRow.asset),path,
        startMs:Number(bindingRow.start_ms),endMs:bindingRow.end_ms===null?null:Number(bindingRow.end_ms)}
    })
    const savedCheckpoint=db.prepare('SELECT * FROM checkpoints WHERE timeline=?').get(selectedTimeline.id)
    const resumeIndex=savedCheckpoint?parts.findIndex(part=>part.binding===savedCheckpoint.binding):0
    const currentPart=parts[resumeIndex]
    if (!currentPart?.path) throw Error('Item unavailable or ambiguous')
    const resumeOffset=Number(savedCheckpoint?.offset_ms??0)
    const sessionId=randomUUID()
    // Replacing the playback row establishes a new single-writer session while
    // preserving the item's durable resume checkpoint for the returned plan.
    db.prepare(`INSERT INTO playback(item,asset,session,timeline,revision,position_ms) VALUES(?,?,?,?,?,?)
      ON CONFLICT(item) DO UPDATE SET session=excluded.session,seq=0,state='opening',asset=excluded.asset,
      timeline=excluded.timeline,revision=excluded.revision,position_ms=excluded.position_ms`)
      .run(item,currentPart.asset,sessionId,selectedTimeline.id,selectedTimeline.revision,
        position(bindingRows,resumeIndex,resumeOffset))
    db.prepare('INSERT OR REPLACE INTO checkpoints VALUES(?,?,?)').run(selectedTimeline.id,currentPart.binding,resumeOffset)
    return {session:sessionId,item,path:currentPart.path,resumeMs:currentPart.startMs+resumeOffset,
      timeline:String(selectedTimeline.id),revision:Number(selectedTimeline.revision),parts,index:resumeIndex}
  })
}

/** Reports carry binding-relative offsets in ms. Advancing commits the next anchor before loading it. */
export function report(db:DatabaseSync,sessionId:string,coreSequence:number,eventKind:EventKind,
  partOffsetMs:number,currentBindingId?:string,seekBindingId?:string) {
  if (!Number.isSafeInteger(coreSequence) || coreSequence<1 || !Number.isSafeInteger(partOffsetMs) || partOffsetMs<0 ||
      !['progress','paused','ended','stopped','error'].includes(eventKind)) throw Error('Invalid event')
  return atomic(db,()=>{
    // Only an active session with a strictly newer sequence may write. This makes
    // duplicate, reordered and stale-session reports harmless after commit.
    const activePlayback=db.prepare(`SELECT p.*,c.binding,c.offset_ms FROM playback p JOIN checkpoints c ON c.timeline=p.timeline
      JOIN items i ON i.id=p.item AND i.revision=p.revision
      WHERE session=? AND seq<? AND state IN ('opening','progress','paused')`).get(sessionId,coreSequence)
    if (!activePlayback) return false
    const timelineParts=db.prepare('SELECT * FROM bindings WHERE timeline=? ORDER BY part').all(activePlayback.timeline)
    let partIndex=timelineParts.findIndex(part=>part.id===activePlayback.binding)
    // Multi-part timelines must name the binding they refer to. Single-part
    // legacy reports may omit it and keep using the current anchor.
    if (partIndex<0 || (currentBindingId!==undefined || timelineParts.length>1) &&
        activePlayback.binding!==currentBindingId) return false
    if (seekBindingId) {
      if (eventKind!=='progress') return false
      partIndex=timelineParts.findIndex(part=>part.id===seekBindingId)
      if (partIndex<0) return false
    }
    const currentPart=timelineParts[partIndex]
    const partDurationMs=currentPart.end_ms===null?Infinity:Number(currentPart.end_ms)-Number(currentPart.start_ms)
    // Error reports restore the last committed checkpoint. A genuine end must be
    // within the tolerance of a known part duration; crossing a part boundary
    // becomes progress (or ended only after the final part), never item completion.
    if (eventKind==='error') partOffsetMs=Number(activePlayback.offset_ms)
    else if (eventKind==='ended') {
      if (partDurationMs!==Infinity &&
          (partOffsetMs<partDurationMs-Math.min(300,partDurationMs/5) || partOffsetMs>partDurationMs)) return false
      partIndex=(partIndex+1)%timelineParts.length
      partOffsetMs=0
      if (partIndex!==0) eventKind='progress'
    } else if (partOffsetMs>=partDurationMs) return false
    const nextPart=timelineParts[partIndex]
    db.prepare('UPDATE checkpoints SET binding=?,offset_ms=? WHERE timeline=?')
      .run(nextPart.id,partOffsetMs,activePlayback.timeline)
    db.prepare(`UPDATE playback SET seq=?,state=?,position_ms=?,asset=?,
      watched=CASE WHEN ?='ended' THEN 1 ELSE watched END WHERE session=?`)
      .run(coreSequence,eventKind,position(timelineParts,partIndex,partOffsetMs),nextPart.asset,eventKind,sessionId)
    return true
  })
}
