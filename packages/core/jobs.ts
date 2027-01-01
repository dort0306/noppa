import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { atomic } from './schema.ts'
import { parseFilename, recordParse } from './recognition.ts'

/** Drain serially. Expired leases may be stolen, so publication always checks ownership. */
export async function worker(db: DatabaseSync, signal?: AbortSignal) {
  let processed = 0
  while (!signal?.aborted) {
    const token = randomUUID()
    const job = db.prepare(`UPDATE jobs SET state='running',token=?,attempt=attempt+1,due=?
      WHERE id=(SELECT id FROM jobs WHERE state IN ('pending','running') AND due<=? ORDER BY id LIMIT 1)
      RETURNING *`).get(token,Date.now()+120000,Date.now())
    if (!job) break
    const target = db.prepare(`SELECT e.*,s.root FROM evidence e JOIN locations l USING(source,path,asset)
      JOIN sources s ON s.id=e.source WHERE e.id=?`).get(job.target)
    try {
      if (!target) throw Error('stale')
      const parsed = parseFilename(basename(String(target.path)))
      atomic(db,()=>{
        if (!db.prepare("UPDATE jobs SET state='done',token=NULL WHERE id=? AND token=?").run(job.id,token).changes) return
        if (!db.prepare('SELECT 1 FROM locations WHERE source=? AND path=? AND asset=?')
          .get(target.source,target.path,target.asset)) throw Error('stale')
        recordParse(db,String(target.id),parsed)
      })
    } catch (error) {
      const stale = error instanceof Error && error.message==='stale'
      db.prepare('UPDATE jobs SET state=?,token=NULL,error=? WHERE id=? AND token=?')
        .run(stale?'stale':'failed',stale?'obsolete':'processing failed',job.id,token)
    }
    processed++
  }
  return {processed}
}
