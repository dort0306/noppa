import { analyze, publish } from './analysis.ts'
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { atomic } from './schema.ts'
import { parseFilename, recordParse } from './recognition.ts'

/** Drain serially. Expired leases may be stolen, so publication always checks ownership. */
export async function worker(db: DatabaseSync, signal?: AbortSignal, parseSource?:string) {
  let processedCount = 0
  while (!signal?.aborted) {
    const leaseToken = randomUUID()
    const job = db.prepare(`UPDATE jobs SET state='running',token=?,attempt=attempt+1,due=?
      WHERE id=(SELECT j.id FROM jobs j JOIN evidence e ON e.id=j.target
        WHERE j.state IN ('pending','running') AND j.due<=?
        AND (? IS NULL OR (e.source=? AND j.kind='parse'))
        AND (j.kind='parse' OR NOT EXISTS (
          SELECT 1 FROM jobs busy JOIN evidence other ON other.id=busy.target
          WHERE busy.kind=j.kind AND busy.version=j.version AND other.asset=e.asset
          AND busy.state='running' AND busy.due>?))
        ORDER BY j.kind<>'parse',j.id LIMIT 1)
      RETURNING *`).get(leaseToken,Date.now()+120000,Date.now(),parseSource??null,parseSource??null,Date.now())
    if (!job) break
    const targetEvidence = db.prepare(`SELECT e.*,s.root,l.seen,l.state,s.state online FROM evidence e JOIN locations l USING(source,path,asset)
      JOIN sources s ON s.id=e.source WHERE e.id=?`).get(job.target)
    try {
      if (!targetEvidence) throw Error('stale')
      const jobKind=String(job.kind)
      if (jobKind!=='parse' && (targetEvidence.state!=='available' || targetEvidence.online!=='online'))
        throw Error('Unavailable')
      // Verified copies share analysis. Explicit retries on the same evidence still run.
      if (jobKind!=='parse' && db.prepare(`SELECT 1 FROM jobs j JOIN evidence e ON e.id=j.target
        WHERE e.asset=? AND j.kind=? AND j.version=? AND j.state='done' AND j.id<>?`)
        .get(targetEvidence.asset,jobKind,job.version,job.id)) {
        db.prepare("UPDATE jobs SET state='done',token=NULL WHERE token=?").run(leaseToken)
        processedCount++
        continue
      }
      const result = jobKind==='parse' ? parseFilename(basename(String(targetEvidence.path))) :
        await analyze(db,jobKind,String(targetEvidence.root),String(targetEvidence.path),signal)
      // The lease and evidence are rechecked in the same transaction as the
      // write, so a stalled worker cannot publish after losing its job.
      atomic(db,()=>{
        if (!db.prepare("UPDATE jobs SET state='done',token=NULL WHERE id=? AND token=?")
          .run(job.id,leaseToken).changes) return
        if (!db.prepare('SELECT 1 FROM locations WHERE source=? AND path=? AND asset=?')
          .get(targetEvidence.source,targetEvidence.path,targetEvidence.asset)) throw Error('stale')
        if (Buffer.isBuffer(result)) {
          if (!db.prepare(`SELECT 1 FROM locations l JOIN sources s ON s.id=l.source
            WHERE source=? AND path=? AND l.state='available' AND s.state='online'`)
            .get(targetEvidence.source,targetEvidence.path)) throw Error('Unavailable')
          publish(db,String(targetEvidence.asset),jobKind,leaseToken,result)
        }
        else recordParse(db,String(targetEvidence.id),result)
      })
    } catch (error) {
      const stale = error instanceof Error && error.message==='stale'
      db.prepare('UPDATE jobs SET state=?,token=NULL,due=0,error=? WHERE id=? AND token=?')
        .run(signal?.aborted?'pending':stale?'stale':'failed',stale?'obsolete':
          (error as NodeJS.ErrnoException).code==='ENOENT'?'missing tool or file':
          (error as NodeJS.ErrnoException).code==='ENOSPC'?'cache full':'processing failed',job.id,leaseToken)
    }
    processedCount++
    // CPU-only parsing otherwise keeps cancellation and the desktop UI waiting.
    if (parseSource && processedCount%8===0) await new Promise(resolve=>setImmediate(resolve))
  }
  return {processed:processedCount}
}
