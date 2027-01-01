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
    const {item,revision,label,parts,absorb=[],replace}=input
    if (item!==undefined && (typeof item!=='string' || !item) ||
        replace!==undefined && (typeof replace!=='string' || !replace)) throw Error('Invalid target')
    if (typeof label!=='string' || !label.trim() || !Array.isArray(parts) || !parts.length ||
        !Array.isArray(absorb)) throw Error('Invalid arrangement')
    const conflicts:string[]=[]
    const affected=[...(item?[{item,revision}]:[]),...absorb].map(owner=>{
      const row=db.prepare('SELECT * FROM items WHERE id=? AND archived=0').get(owner.item)
      if (!row || row.revision!==owner.revision) throw Error('Revision conflict '+row?.revision)
      const history=db.prepare('SELECT * FROM playback WHERE item=?').get(owner.item)
      const locks=db.prepare('SELECT * FROM locks WHERE item=?').all(owner.item)
      const bindings=db.prepare('SELECT * FROM bindings WHERE item=?').all(owner.item)
      if (owner.item!==item && (history || locks.length || row.work || bindings.length!==1 ||
          !parts.some(p=>p.asset===bindings[0].asset))) conflicts.push(String(owner.item))
      if (owner.item===item && replace && history) conflicts.push(String(item))
      return {row,history,locks,bindings}
    })
    if (!item && (revision!==undefined || typeof input.title!=='string' || !input.title.trim() || replace)) throw Error('Missing title')
    if (absorb.some(a=>a.item===item)) throw Error('Cannot absorb target')
    const locations=parts.map((part,index)=>{
      const {asset,startMs=0,endMs=null}=part
      const info=db.prepare('SELECT a.id,json_extract(info,\'$.format.duration\') duration FROM assets a LEFT JOIN analysis ON asset=a.id WHERE a.id=?').get(asset)
      const duration=Number(info?.duration)*1000
      if (!info || 'part' in part || !Number.isSafeInteger(startMs) || startMs<0 ||
          endMs!==null && (!Number.isSafeInteger(endMs) || endMs<=startMs) ||
          duration>0 && (startMs>=duration || endMs!==null && endMs>Math.ceil(duration))) throw Error('Invalid range')
      if (parts.slice(0,index).some(p=>p.asset===asset && (p.endMs??Infinity)>startMs)) throw Error('Overlapping ranges')
      return db.prepare('SELECT source,path,state FROM locations WHERE asset=?').all(asset)
    })
    if (replace && !db.prepare('SELECT 1 FROM timelines WHERE id=? AND item=?').get(replace,item!))
      throw Error('Wrong timeline')
    if (!apply) return {affected,locations,conflicts}
    if (conflicts.length) throw Error('History or lock conflict')
    const target=item??randomUUID()
    if (!item) db.prepare("INSERT INTO items(id,title,recognition) VALUES(?,?,'manual')").run(target,input.title!)
    if (replace) {
      db.prepare('DELETE FROM bindings WHERE timeline=?').run(replace)
      db.prepare('DELETE FROM timelines WHERE id=?').run(replace)
    }
    const timeline=randomUUID()
    db.prepare('INSERT INTO timelines(id,item,label) VALUES(?,?,?)').run(timeline,target,label)
    const add=db.prepare('INSERT INTO bindings VALUES(?,?,?,?,?,?,?)')
    parts.forEach((p,i)=>add.run(target,p.asset,i,p.startMs??0,p.endMs??null,randomUUID(),timeline))
    for (const owner of absorb) db.prepare('UPDATE items SET archived=1,revision=revision+1 WHERE id=?').run(owner.item)
    db.prepare('UPDATE items SET revision=revision+1 WHERE id=?').run(target)
    return {item:target,timeline,revision:(revision??0)+1}
  })
}
