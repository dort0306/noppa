import type { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { realpathSync, statSync, type BigIntStats } from 'node:fs'
import { basename, join, resolve, relative } from 'node:path'
import { atomic } from './schema.ts'
import { recognize } from './source.ts'

function stamp(s:BigIntStats) {
  if (!s.isFile()) throw Error('Unavailable file')
  return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')
}

/** Reject a path redirected outside the scanned tree, including through a replaced parent. */
export function checkedPath(root:string,path:string) {
  const file = join(root,path)
  if (relative(root,file)!==path || resolve(root,path)!==file || realpathSync.native(file)!==file) throw Error('Changed path')
  return {file,stamp:stamp(statSync(file,{bigint:true}))}
}

function location(db:DatabaseSync,id:string) {
  const row = db.prepare(`SELECT e.*,s.root,l.seen,l.observed,a.bytes,p.digest,p.stamp FROM evidence e
    JOIN locations l USING(source,path,asset) JOIN assets a ON a.id=e.asset JOIN sources s ON s.id=e.source
    LEFT JOIN proofs p ON p.evidence=e.id WHERE e.id=? AND l.state='available' AND s.state='online'`).get(id)
  if (!row) throw Error('Location unavailable')
  return {source:row.source,path:row.path,asset:row.asset,seen:row.seen,bytes:row.bytes,digest:row.digest,...checkedPath(String(row.root),String(row.path)),proof:row.stamp}
}

/** A full stream is the only copy evidence. A first hash cannot authenticate past playback. */
export async function verify(db:DatabaseSync,id:string,signal?:AbortSignal) {
  signal?.throwIfAborted()
  const row = location(db,id)
  const handle = await open(row.file,'r')
  const hash = createHash('sha256')
  try {
    if (stamp(await handle.stat({bigint:true}))!==row.stamp) throw Error('File changed')
    for await (const chunk of handle.createReadStream({autoClose:false,signal})) hash.update(chunk)
    if (stamp(await handle.stat({bigint:true}))!==row.stamp) throw Error('File changed')
  } finally { await handle.close() }
  signal?.throwIfAborted()
  const digest = hash.digest('hex')
  return atomic(db,()=>{
    const now = location(db,id)
    if (row.stamp!==now.stamp || row.seen!==now.seen || row.digest!==now.digest) throw Error('Stale verification')
    const info = statSync(row.file)
    let target=id
    const previous = db.prepare('SELECT digest FROM proofs JOIN evidence ON evidence.id=proofs.evidence WHERE asset=?').get(row.asset)
    const unproven = !previous && db.prepare(`SELECT 1 FROM playback WHERE asset=? AND (position_ms>0 OR watched=1)
      UNION ALL SELECT 1 FROM checkpoints c JOIN bindings b ON c.binding=b.id WHERE b.asset=? AND c.offset_ms>0`)
      .get(row.asset,row.asset)
    // Preserve the old binding and its checkpoint, even if it no longer has a location.
    if (previous && previous.digest!==digest || unproven || info.size!==row.bytes) {
      const item=randomUUID(), asset=randomUUID()
      const match=recognize(basename(row.file))
      db.prepare('INSERT INTO assets VALUES(?,?,?)').run(asset,info.size,info.mtimeMs)
      db.prepare('INSERT INTO items(id,title,episode,recognition) VALUES(?,?,?,?)').run(item,match.title,match.number,match.state)
      db.prepare('INSERT INTO bindings(item,asset) VALUES(?,?)').run(item,asset)
      db.prepare('UPDATE locations SET asset=?,observed=? WHERE source=? AND path=?').run(asset,info.mtimeMs,row.source,row.path)
      target=String(db.prepare('SELECT id FROM evidence WHERE asset=?').get(asset)!.id)
      db.prepare('UPDATE playback SET session=NULL WHERE asset=?').run(row.asset)
    }
    db.prepare("INSERT OR REPLACE INTO proofs VALUES(?,'sha256',?,?,?)").run(target,digest,row.stamp,Date.now())
    const copies=db.prepare(`SELECT DISTINCT e.asset FROM evidence e JOIN proofs p ON p.evidence=e.id
      WHERE p.digest=? AND e.asset<>(SELECT asset FROM evidence WHERE id=?)`).all(digest,target)
    return {evidence:target,replaced:target!==id,copies}
  })
}

/** Only an untouched scan placeholder may be folded into a known asset. */
export function linkCopy(db:DatabaseSync,id:string,asset:string) {
  return atomic(db,()=>{
    const row=location(db,id)
    if (!row.digest || row.stamp!==row.proof || row.asset===asset ||
        !db.prepare('SELECT 1 FROM evidence e JOIN proofs p ON p.evidence=e.id WHERE asset=? AND digest=?')
          .get(asset,row.digest)) throw Error('Unverified copy')
    const owners=db.prepare(`SELECT i.* FROM items i JOIN bindings b ON b.item=i.id WHERE b.asset=?`).all(row.asset)
    const owner=owners[0]
    if (owners.length!==1 || owner.revision || owner.work ||
        db.prepare('SELECT 1 FROM playback WHERE item=?').get(owner.id) ||
        db.prepare('SELECT count(*) n FROM locations WHERE asset=?').get(row.asset)?.n!==1 ||
        db.prepare('SELECT count(*) n FROM bindings WHERE item=?').get(owner.id)?.n!==1) throw Error('History or binding conflict')
    db.prepare('UPDATE items SET archived=1,revision=revision+1 WHERE id=?').run(owner.id)
    db.prepare('UPDATE locations SET asset=? WHERE source=? AND path=?').run(asset,row.source,row.path)
    const next=db.prepare('SELECT id FROM evidence WHERE asset=? AND source=? AND path=?').get(asset,row.source,row.path)!
    db.prepare("INSERT OR REPLACE INTO proofs VALUES(?,'sha256',?,?,?)").run(next.id,row.digest,row.stamp,Date.now())
    return {evidence:next.id,asset}
  })
}
