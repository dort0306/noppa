import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { basename, join, sep } from 'node:path'
import { repairTitle } from './recognition.ts'
import { readDirectory, recognize } from './source.ts'

// Tests can substitute a reader to control failure and cancellation timing.
type ScanOptions = { signal?: AbortSignal, read?: typeof readDirectory }

// Keep writes synchronous. An async callback would let COMMIT run before its work finishes.
function runTransaction(db: DatabaseSync, writeChanges: () => void) {
  db.exec('BEGIN IMMEDIATE')
  try {
    writeChanges()
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Return the scan ID after committing each successfully read directory independently. */
export async function scan(db: DatabaseSync, source: string, scanOptions: ScanOptions = {}) {
  const sourceRoot = db.prepare('SELECT root FROM sources WHERE id=?').get(source)?.root
  if (typeof sourceRoot !== 'string') throw Error('Unknown source')
  const scanId = randomUUID()
  const finishScan = db.prepare('UPDATE scans SET state=?,finished=CURRENT_TIMESTAMP WHERE id=?')
  // Check the previous owner and claim the source under the same write lock.
  runTransaction(db, () => {
    const previousScan = db.prepare("SELECT id,pid FROM scans WHERE source=? AND state='running'").get(source)
    if (previousScan) {
      try {
        // Signal zero checks a local PID without terminating it. Only ESRCH confirms
        // the process is gone. Access errors and reused PIDs block takeover.
        process.kill(Number(previousScan.pid), 0)
        throw Error('Scan already running')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        finishScan.run('interrupted', previousScan.id)
      }
    }
    db.prepare("INSERT INTO scans(id,source,state,pid) VALUES(?,?,'running',?)").run(scanId,source,process.pid)
  })

  // Paths are relative to the source. The empty path starts traversal at its root.
  const pendingDirectories = ['']
  // Compare only immediate children of a successfully enumerated parent.
  const recordedChildren = db.prepare('SELECT path FROM folders WHERE source=? AND parent=?')
  const rememberDirectory = db.prepare('INSERT OR IGNORE INTO folders VALUES(?,?,?)')
  const markMissingSubtree = db.prepare("UPDATE locations SET state='missing' WHERE source=? AND instr(path,?)=1")
  let scanState = 'complete'
  const recordCoverage = db.prepare('INSERT INTO coverage VALUES(?,?,?)')
  // Prepare once per scan to avoid recompiling SQL for each video.
  const lookupLocation = db.prepare('SELECT asset,bytes,observed modified FROM locations JOIN assets ON assets.id=asset WHERE source=? AND path=?')
  const cachedEvidence=db.prepare('SELECT id,parsed FROM evidence WHERE source=? AND path=? AND asset=? AND parsed IS NOT NULL')
  const saveLocation = db.prepare(`INSERT INTO locations VALUES(?,?,?,?,'available',?,?)
    ON CONFLICT(source,path) DO UPDATE SET asset=excluded.asset,state='available',seen=excluded.seen,observed=excluded.observed`)
  const insertItem = db.prepare('INSERT INTO items(id,title,episode,recognition) VALUES(?,?,?,?)')
  const insertAsset = db.prepare('INSERT INTO assets VALUES(?,?,?)')
  const bindItemToAsset = db.prepare('INSERT INTO bindings(item,asset) VALUES(?,?)')
  try {
    while (pendingDirectories.length) {
      if (scanOptions.signal?.aborted) { scanState = 'cancelled'; break }
      const parentPath = pendingDirectories.pop()!
      let entries
      try {
        // Keep filesystem waits outside the transaction so other sources can make progress.
        entries = await (scanOptions.read ?? readDirectory)(join(sourceRoot,parentPath))
      } catch (error) {
        // A failed read cannot establish deletion. Root errors affect the entire source,
        // while an unreadable child leaves its siblings scannable.
        const errorCode = (error as NodeJS.ErrnoException).code ?? 'IO_ERROR'
        scanState = parentPath ? 'partial' : 'offline'
        runTransaction(db, () => {
          recordCoverage.run(scanId,parentPath || '.',errorCode)
          const subtreePrefix = parentPath + sep
          if (parentPath) db.prepare(`UPDATE locations SET state='unavailable'
            WHERE source=? AND instr(path,?)=1 AND state!='missing'`).run(source,subtreePrefix)
        })
        continue
      }
      // Cancellation can arrive while awaiting I/O. Discard that listing before writing anything.
      if (scanOptions.signal?.aborted) { scanState = 'cancelled'; break }
      const { directories, videos } = entries
      runTransaction(db, () => {
        const childDirectoryNames = new Set(directories)
        for (const childRow of recordedChildren.all(source,parentPath)) {
          const childPath = String(childRow.path)
          // Include the separator so a missing Show directory cannot match Show2.
          if (!childDirectoryNames.has(basename(childPath))) markMissingSubtree.run(source,childPath + sep)
        }
        for (const childDirectoryName of directories)
          rememberDirectory.run(source,parentPath,join(parentPath,childDirectoryName))
        for (const videoEntry of videos) {
          const relativePath = join(parentPath,videoEntry.name)
          const previousLocation = lookupLocation.get(source,relativePath)
          let assetId = previousLocation?.asset
          // Changed files get fresh identities until content verification is available.
          // A same-size replacement with a preserved timestamp escapes this heuristic.
          if (!previousLocation || previousLocation.bytes !== videoEntry.bytes ||
              previousLocation.modified !== videoEntry.modified) {
            assetId = randomUUID()
            const itemId = randomUUID()
            const recognized = recognize(videoEntry.name)
            insertItem.run(itemId,recognized.title,recognized.number,recognized.state)
            insertAsset.run(assetId,videoEntry.bytes,videoEntry.modified)
            bindItemToAsset.run(itemId,assetId)
          } else if (/^(?:\[[^\]]+\])?[\s._(-]*\d+\p{L}/u.test(videoEntry.name)) {
            const cachedParse=cachedEvidence.get(source,relativePath,previousLocation.asset)
            if (cachedParse) repairTitle(db,String(cachedParse.id),videoEntry.name,String(cachedParse.parsed))
          }
          // Refresh seen even for unchanged files so the absence check below keeps them available.
          saveLocation.run(source,relativePath,parentPath,assetId!,scanId,videoEntry.modified)
        }
        // Only this directory has been fully read. Pending children still have earlier scan IDs.
        db.prepare("UPDATE locations SET state='missing' WHERE source=? AND parent=? AND seen<>?")
          .run(source,parentPath,scanId)
        // Publish coverage and counters atomically with the rows they describe.
        recordCoverage.run(scanId,parentPath || '.','ok')
        db.prepare("UPDATE scans SET directories=directories+1,videos=videos+? WHERE id=?")
          .run(videos.length,scanId)
        db.prepare("UPDATE sources SET state='online' WHERE id=?").run(source)
      })
      for (const childDirectoryName of directories)
        pendingDirectories.push(join(parentPath,childDirectoryName))
    }
    return scanId
  } catch (error) {
    scanState = 'failed'
    throw error
  } finally {
    // Release the active scan slot on completion, cancellation, or a thrown error.
    runTransaction(db, () => {
      if (scanState === 'offline') db.prepare("UPDATE sources SET state='offline' WHERE id=?").run(source)
      finishScan.run(scanState,scanId)
    })
  }
}
