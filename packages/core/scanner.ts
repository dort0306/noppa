import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { basename, join, sep } from 'node:path'
import { repairTitle } from './recognition.ts'
import { readDirectory, recognize } from './source.ts'

// Tests can substitute a reader to control failure and cancellation timing.
type Options = { signal?: AbortSignal, read?: typeof readDirectory }

// Keep writes synchronous. An async callback would let COMMIT run before its work finishes.
function transaction(db: DatabaseSync, write: () => void) {
  db.exec('BEGIN IMMEDIATE')
  try {
    write()
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Return the scan ID after committing each successfully read directory independently. */
export async function scan(db: DatabaseSync, source: string, options: Options = {}) {
  const root = db.prepare('SELECT root FROM sources WHERE id=?').get(source)?.root
  if (typeof root !== 'string') throw Error('Unknown source')
  const id = randomUUID()
  const finish = db.prepare('UPDATE scans SET state=?,finished=CURRENT_TIMESTAMP WHERE id=?')
  // Check the previous owner and claim the source under the same write lock.
  transaction(db, () => {
    const previous = db.prepare("SELECT id,pid FROM scans WHERE source=? AND state='running'").get(source)
    if (previous) {
      try {
        // Signal zero checks a local PID without terminating it. Only ESRCH confirms
        // the process is gone. Access errors and reused PIDs block takeover.
        process.kill(Number(previous.pid), 0)
        throw Error('Scan already running')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        finish.run('interrupted', previous.id)
      }
    }
    db.prepare("INSERT INTO scans(id,source,state,pid) VALUES(?,?,'running',?)").run(id,source,process.pid)
  })

  // Paths are relative to the source. The empty path starts traversal at its root.
  const pending = ['']
  // Compare only immediate children of a successfully enumerated parent.
  const children = db.prepare('SELECT path FROM folders WHERE source=? AND parent=?')
  const remember = db.prepare('INSERT OR IGNORE INTO folders VALUES(?,?,?)')
  const missingTree = db.prepare("UPDATE locations SET state='missing' WHERE source=? AND instr(path,?)=1")
  let state = 'complete'
  const coverage = db.prepare('INSERT INTO coverage VALUES(?,?,?)')
  // Prepare once per scan to avoid recompiling SQL for each video.
  const lookup = db.prepare('SELECT asset,bytes,observed modified FROM locations JOIN assets ON assets.id=asset WHERE source=? AND path=?')
  const cached=db.prepare('SELECT id,parsed FROM evidence WHERE source=? AND path=? AND asset=? AND parsed IS NOT NULL')
  const save = db.prepare(`INSERT INTO locations VALUES(?,?,?,?,'available',?,?)
    ON CONFLICT(source,path) DO UPDATE SET asset=excluded.asset,state='available',seen=excluded.seen,observed=excluded.observed`)
  const item = db.prepare('INSERT INTO items(id,title,episode,recognition) VALUES(?,?,?,?)')
  const asset = db.prepare('INSERT INTO assets VALUES(?,?,?)')
  const bind = db.prepare('INSERT INTO bindings(item,asset) VALUES(?,?)')
  try {
    while (pending.length) {
      if (options.signal?.aborted) { state = 'cancelled'; break }
      const parent = pending.pop()!
      let entries
      try {
        // Keep filesystem waits outside the transaction so other sources can make progress.
        entries = await (options.read ?? readDirectory)(join(root,parent))
      } catch (error) {
        // A failed read cannot establish deletion. Root errors affect the entire source,
        // while an unreadable child leaves its siblings scannable.
        const code = (error as NodeJS.ErrnoException).code ?? 'IO_ERROR'
        state = parent ? 'partial' : 'offline'
        transaction(db, () => {
          coverage.run(id,parent || '.',code)
          const prefix = parent + sep
          if (parent) db.prepare(`UPDATE locations SET state='unavailable'
            WHERE source=? AND instr(path,?)=1 AND state!='missing'`).run(source,prefix)
        })
        continue
      }
      // Cancellation can arrive while awaiting I/O. Discard that listing before writing anything.
      if (options.signal?.aborted) { state = 'cancelled'; break }
      const { directories, videos } = entries
      transaction(db, () => {
        const names = new Set(directories)
        for (const row of children.all(source,parent)) {
          const path = String(row.path)
          // Include the separator so a missing Show directory cannot match Show2.
          if (!names.has(basename(path))) missingTree.run(source,path + sep)
        }
        for (const name of directories) remember.run(source,parent,join(parent,name))
        for (const video of videos) {
          const path = join(parent,video.name)
          const old = lookup.get(source,path)
          let assetId = old?.asset
          // Changed files get fresh identities until content verification is available.
          // A same-size replacement with a preserved timestamp escapes this heuristic.
          if (!old || old.bytes !== video.bytes || old.modified !== video.modified) {
            assetId = randomUUID()
            const itemId = randomUUID()
            const match = recognize(video.name)
            item.run(itemId,match.title,match.number,match.state)
            asset.run(assetId,video.bytes,video.modified)
            bind.run(itemId,assetId)
          } else if (/^(?:\[[^\]]+\])?[\s._(-]*\d+\p{L}/u.test(video.name)) {
            const evidence=cached.get(source,path,old.asset)
            if (evidence) repairTitle(db,String(evidence.id),video.name,String(evidence.parsed))
          }
          // Refresh seen even for unchanged files so the absence check below keeps them available.
          save.run(source,path,parent,assetId!,id,video.modified)
        }
        // Only this directory has been fully read. Pending children still have earlier scan IDs.
        db.prepare("UPDATE locations SET state='missing' WHERE source=? AND parent=? AND seen<>?")
          .run(source,parent,id)
        // Publish coverage and counters atomically with the rows they describe.
        coverage.run(id,parent || '.','ok')
        db.prepare("UPDATE scans SET directories=directories+1,videos=videos+? WHERE id=?")
          .run(videos.length,id)
        db.prepare("UPDATE sources SET state='online' WHERE id=?").run(source)
      })
      for (const name of directories) pending.push(join(parent,name))
    }
    return id
  } catch (error) {
    state = 'failed'
    throw error
  } finally {
    // Release the active scan slot on completion, cancellation, or a thrown error.
    transaction(db, () => {
      if (state === 'offline') db.prepare("UPDATE sources SET state='offline' WHERE id=?").run(source)
      finish.run(state,id)
    })
  }
}

