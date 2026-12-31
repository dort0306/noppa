import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export type Plan = { session: string, item: string, path: string, resumeMs: number }
export type EventKind = 'progress' | 'paused' | 'ended' | 'stopped' | 'error'

/** M2 supports a single full-file binding. Never infer segment boundaries. */
export function createPlan(db: DatabaseSync, item: string): Plan {
  const rows = db.prepare(`SELECT b.*,s.root,l.path,l.state,s.state AS sourceState
    FROM bindings b LEFT JOIN locations l ON l.asset=b.asset
    LEFT JOIN sources s ON s.id=l.source WHERE b.item=?`).all(item)
  const row = rows[0]
  if (rows.length!==1 || row.start_ms!==0 || row.end_ms!==null ||
      row.state!=='available' || row.sourceState!=='online') throw Error('Item unavailable or ambiguous')
  const session = randomUUID()
  // A new owner invalidates late events while retaining the previous checkpoint.
  const saved = db.prepare(`INSERT INTO playback(item,asset,session) VALUES(?,?,?)
    ON CONFLICT(item) DO UPDATE SET session=excluded.session,seq=0,state='opening',
    position_ms=CASE WHEN asset=excluded.asset THEN position_ms ELSE 0 END,
    asset=excluded.asset RETURNING position_ms`).get(item,row.asset,session)!
  return {session,item,path:join(String(row.root),String(row.path)),resumeMs:Number(saved.position_ms)}
}

/** Event order, rather than the maximum timestamp, allows intentional backward seeks. */
export function report(db: DatabaseSync, session: string, seq: number, kind: EventKind, ms: number) {
  if (!Number.isSafeInteger(seq) || seq<1 || !Number.isSafeInteger(ms) || ms<0) throw Error('Invalid event')
  // Only EOF completes an item. On a crash retain the last durable sample.
  return db.prepare(`UPDATE playback SET seq=?,state=?,
    position_ms=CASE ? WHEN 'ended' THEN 0 WHEN 'error' THEN position_ms ELSE ? END,
    watched=CASE WHEN ?='ended' THEN 1 ELSE watched END
    WHERE session=? AND seq<? AND state IN ('opening','progress','paused')`)
    .run(seq,kind,kind,ms,kind,session,seq).changes===1
}

