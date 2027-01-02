import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { atomic } from './schema.ts'

export type Arrangement = {
  item?:string, revision?:number, title?:string, label:string, replace?:string,
  parts:{asset:string,startMs?:number,endMs?:number|null}[],
  absorb?:{item:string,revision:number}[]
}

/** Array order defines contiguous part numbers. Sharing an asset never implies merging items. */
type Preview = {affected:unknown[],locations:unknown[],conflicts:string[]}
export function organize(db:DatabaseSync,input:Arrangement,apply:true):{item:string,timeline:string,revision:number}
export function organize(db:DatabaseSync,input:Arrangement,apply?:false):Preview
export function organize(db:DatabaseSync,input:Arrangement,apply=false):Preview|{item:string,timeline:string,revision:number} {
  return atomic(db,()=>{
    const {item:targetItemId,revision:expectedRevision,label:timelineLabel,parts,absorb:absorbedOwners=[],replace:replacedTimelineId}=input
    if (targetItemId!==undefined && (typeof targetItemId!=='string' || !targetItemId) ||
        replacedTimelineId!==undefined && (typeof replacedTimelineId!=='string' || !replacedTimelineId))
      throw Error('Invalid target')
    if (typeof timelineLabel!=='string' || !timelineLabel.trim() || !Array.isArray(parts) || !parts.length ||
        !Array.isArray(absorbedOwners)) throw Error('Invalid arrangement')
    const conflicts:string[]=[]
    const affectedOwners=[...(targetItemId?[{item:targetItemId,revision:expectedRevision}]:[]),...absorbedOwners].map(ownership=>{
      const itemRow=db.prepare('SELECT * FROM items WHERE id=? AND archived=0').get(ownership.item)
      if (!itemRow || itemRow.revision!==ownership.revision) throw Error('Revision conflict '+itemRow?.revision)
      const playbackRow=db.prepare('SELECT * FROM playback WHERE item=?').get(ownership.item)
      const itemLocks=db.prepare('SELECT * FROM locks WHERE item=?').all(ownership.item)
      const itemBindings=db.prepare('SELECT * FROM bindings WHERE item=?').all(ownership.item)
      // Absorbing an item is safe only for an untouched, single-file placeholder
      // that uses one of the requested assets. The target may keep history only
      // when this operation creates a new timeline instead of replacing one.
      if (ownership.item!==targetItemId && (playbackRow || itemLocks.length || itemRow.work ||
          itemBindings.length!==1 || !parts.some(part=>part.asset===itemBindings[0].asset)))
        conflicts.push(String(ownership.item))
      if (ownership.item===targetItemId && replacedTimelineId && playbackRow) conflicts.push(String(targetItemId))
      return {row:itemRow,history:playbackRow,locks:itemLocks,bindings:itemBindings}
    })
    if (!targetItemId && (expectedRevision!==undefined || typeof input.title!=='string' || !input.title.trim() ||
        replacedTimelineId)) throw Error('Missing title')
    if (absorbedOwners.some(ownership=>ownership.item===targetItemId)) throw Error('Cannot absorb target')
    const partLocations=parts.map((part,partIndex)=>{
      const {asset:assetId,startMs=0,endMs=null}=part
      const assetInfo=db.prepare('SELECT a.id,json_extract(info,\'$.format.duration\') duration FROM assets a LEFT JOIN analysis ON asset=a.id WHERE a.id=?').get(assetId)
      const durationMs=Number(assetInfo?.duration)*1000
      // Unknown duration is allowed, but a known duration still bounds explicit
      // ranges. Millisecond values must be exact so checkpoints remain comparable.
      if (!assetInfo || 'part' in part || !Number.isSafeInteger(startMs) || startMs<0 ||
          endMs!==null && (!Number.isSafeInteger(endMs) || endMs<=startMs) ||
          durationMs>0 && (startMs>=durationMs || endMs!==null && endMs>Math.ceil(durationMs)))
        throw Error('Invalid range')
      if (parts.slice(0,partIndex).some(previous=>previous.asset===assetId && (previous.endMs??Infinity)>startMs))
        throw Error('Overlapping ranges')
      return db.prepare('SELECT source,path,state FROM locations WHERE asset=?').all(assetId)
    })
    if (replacedTimelineId && !db.prepare('SELECT 1 FROM timelines WHERE id=? AND item=?').get(replacedTimelineId,targetItemId!))
      throw Error('Wrong timeline')
    if (!apply) return {affected:affectedOwners,locations:partLocations,conflicts}
    if (conflicts.length) throw Error('History or lock conflict')
    const resolvedItemId=targetItemId??randomUUID()
    if (!targetItemId)
      db.prepare("INSERT INTO items(id,title,recognition) VALUES(?,?,'manual')").run(resolvedItemId,input.title!)
    if (replacedTimelineId) {
      db.prepare('DELETE FROM bindings WHERE timeline=?').run(replacedTimelineId)
      db.prepare('DELETE FROM timelines WHERE id=?').run(replacedTimelineId)
    }
    const timelineId=randomUUID()
    db.prepare('INSERT INTO timelines(id,item,label) VALUES(?,?,?)').run(timelineId,resolvedItemId,timelineLabel)
    const insertBinding=db.prepare('INSERT INTO bindings VALUES(?,?,?,?,?,?,?)')
    parts.forEach((part,partIndex)=>insertBinding.run(resolvedItemId,part.asset,partIndex,part.startMs??0,
      part.endMs??null,randomUUID(),timelineId))
    // Absorbed placeholders are archived rather than deleted, retaining their
    // UUIDs so old evidence cannot later be mistaken for a new identity.
    for (const ownership of absorbedOwners)
      db.prepare('UPDATE items SET archived=1,revision=revision+1 WHERE id=?').run(ownership.item)
    db.prepare('UPDATE items SET revision=revision+1 WHERE id=?').run(resolvedItemId)
    return {item:resolvedItemId,timeline:timelineId,revision:(expectedRevision??0)+1}
  })
}
