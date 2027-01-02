import type { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import { realpathSync, statSync, type BigIntStats } from 'node:fs'
import { basename, join, resolve, relative } from 'node:path'
import { atomic } from './schema.ts'
import { recognize } from './source.ts'

function stamp(fileStats:BigIntStats) {
  if (!fileStats.isFile()) throw Error('Unavailable file')
  return [fileStats.dev,fileStats.ino,fileStats.size,fileStats.mtimeNs,fileStats.ctimeNs].join(':')
}

/** Reject a path redirected outside the scanned tree, including through a replaced parent. */
export function checkedPath(root:string,path:string) {
  const resolvedFile = join(root,path)
  // The three equality checks reject traversal, normalization differences and
  // symlinks that resolve outside the stored relative path.
  if (relative(root,resolvedFile)!==path || resolve(root,path)!==resolvedFile ||
      realpathSync.native(resolvedFile)!==resolvedFile) throw Error('Changed path')
  return {file:resolvedFile,stamp:stamp(statSync(resolvedFile,{bigint:true}))}
}

function location(db:DatabaseSync,evidenceId:string) {
  const row = db.prepare(`SELECT e.*,s.root,l.seen,l.observed,a.bytes,p.digest,p.stamp FROM evidence e
    JOIN locations l USING(source,path,asset) JOIN assets a ON a.id=e.asset JOIN sources s ON s.id=e.source
    LEFT JOIN proofs p ON p.evidence=e.id WHERE e.id=? AND l.state='available' AND s.state='online'`).get(evidenceId)
  if (!row) throw Error('Location unavailable')
  return {source:row.source,path:row.path,asset:row.asset,seen:row.seen,bytes:row.bytes,digest:row.digest,...checkedPath(String(row.root),String(row.path)),proof:row.stamp}
}

/** A full stream is the only copy evidence. A first hash cannot authenticate past playback. */
export async function verify(db:DatabaseSync,evidenceId:string,signal?:AbortSignal) {
  signal?.throwIfAborted()
  const locationRow = location(db,evidenceId)
  const fileHandle = await open(locationRow.file,'r')
  const hash = createHash('sha256')
  try {
    // Hash one open handle so a path replacement cannot swap bytes mid-proof.
    if (stamp(await fileHandle.stat({bigint:true}))!==locationRow.stamp) throw Error('File changed')
    for await (const chunk of fileHandle.createReadStream({autoClose:false,signal})) hash.update(chunk)
    if (stamp(await fileHandle.stat({bigint:true}))!==locationRow.stamp) throw Error('File changed')
  } finally { await fileHandle.close() }
  signal?.throwIfAborted()
  const digest = hash.digest('hex')
  return atomic(db,()=>{
    const currentLocation = location(db,evidenceId)
    // A concurrent scan or another verification invalidates the hash before commit.
    if (locationRow.stamp!==currentLocation.stamp || locationRow.seen!==currentLocation.seen ||
        locationRow.digest!==currentLocation.digest) throw Error('Stale verification')
    const fileStats = statSync(locationRow.file)
    let verifiedEvidenceId=evidenceId
    const previousProof = db.prepare('SELECT digest FROM proofs JOIN evidence ON evidence.id=proofs.evidence WHERE asset=?').get(locationRow.asset)
    const hasUnprovenProgress = !previousProof && db.prepare(`SELECT 1 FROM playback WHERE asset=? AND (position_ms>0 OR watched=1)
      UNION ALL SELECT 1 FROM checkpoints c JOIN bindings b ON c.binding=b.id WHERE b.asset=? AND c.offset_ms>0`)
      .get(locationRow.asset,locationRow.asset)
    // Preserve the old binding and its checkpoint, even if it no longer has a location.
    if (previousProof && previousProof.digest!==digest || hasUnprovenProgress || fileStats.size!==locationRow.bytes) {
      // A changed file is never the same playable identity. Keep the prior item
      // and its history detached while giving the replacement fresh UUIDs.
      const itemId=randomUUID(), assetId=randomUUID()
      const recognized=recognize(basename(locationRow.file))
      db.prepare('INSERT INTO assets VALUES(?,?,?)').run(assetId,fileStats.size,fileStats.mtimeMs)
      db.prepare('INSERT INTO items(id,title,episode,recognition) VALUES(?,?,?,?)')
        .run(itemId,recognized.title,recognized.number,recognized.state)
      db.prepare('INSERT INTO bindings(item,asset) VALUES(?,?)').run(itemId,assetId)
      db.prepare('UPDATE locations SET asset=?,observed=? WHERE source=? AND path=?')
        .run(assetId,fileStats.mtimeMs,locationRow.source,locationRow.path)
      verifiedEvidenceId=String(db.prepare('SELECT id FROM evidence WHERE asset=?').get(assetId)!.id)
      db.prepare('UPDATE playback SET session=NULL WHERE asset=?').run(locationRow.asset)
    }
    db.prepare("INSERT OR REPLACE INTO proofs VALUES(?,'sha256',?,?,?)")
      .run(verifiedEvidenceId,digest,locationRow.stamp,Date.now())
    const copies=db.prepare(`SELECT DISTINCT e.asset FROM evidence e JOIN proofs p ON p.evidence=e.id
      WHERE p.digest=? AND e.asset<>(SELECT asset FROM evidence WHERE id=?)`).all(digest,verifiedEvidenceId)
    return {evidence:verifiedEvidenceId,replaced:verifiedEvidenceId!==evidenceId,copies}
  })
}

/** Only an untouched scan placeholder may be folded into a known asset. */
export function linkCopy(db:DatabaseSync,evidenceId:string,targetAssetId:string) {
  return atomic(db,()=>{
    const sourceLocation=location(db,evidenceId)
    // Folding a copy into another asset is allowed only for a verified location
    // whose identical digest already belongs to that target asset.
    if (!sourceLocation.digest || sourceLocation.stamp!==sourceLocation.proof || sourceLocation.asset===targetAssetId ||
        !db.prepare('SELECT 1 FROM evidence e JOIN proofs p ON p.evidence=e.id WHERE asset=? AND digest=?')
          .get(targetAssetId,sourceLocation.digest)) throw Error('Unverified copy')
    const owners=db.prepare(`SELECT i.* FROM items i JOIN bindings b ON b.item=i.id WHERE b.asset=?`).all(sourceLocation.asset)
    const owner=owners[0]
    // Only an untouched scan placeholder may disappear: manual revisions, works,
    // playback, additional locations or multi-part bindings all block the merge.
    if (owners.length!==1 || owner.revision || owner.work ||
        db.prepare('SELECT 1 FROM playback WHERE item=?').get(owner.id) ||
        db.prepare('SELECT count(*) n FROM locations WHERE asset=?').get(sourceLocation.asset)?.n!==1 ||
        db.prepare('SELECT count(*) n FROM bindings WHERE item=?').get(owner.id)?.n!==1) throw Error('History or binding conflict')
    db.prepare('UPDATE items SET archived=1,revision=revision+1 WHERE id=?').run(owner.id)
    db.prepare('UPDATE locations SET asset=? WHERE source=? AND path=?')
      .run(targetAssetId,sourceLocation.source,sourceLocation.path)
    const targetEvidence=db.prepare('SELECT id FROM evidence WHERE asset=? AND source=? AND path=?')
      .get(targetAssetId,sourceLocation.source,sourceLocation.path)!
    db.prepare("INSERT OR REPLACE INTO proofs VALUES(?,'sha256',?,?,?)")
      .run(targetEvidence.id,sourceLocation.digest,sourceLocation.stamp,Date.now())
    return {evidence:targetEvidence.id,asset:targetAssetId}
  })
}
