import { migrate } from './schema.ts'
import { createPlan, report, type EventKind } from './playback.ts'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { scan } from './scanner.ts'

/** Owns a SQLite connection. Wait for active scans before closing it. */
export class Library {
  private db: DatabaseSync

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true })
    const db = this.db = new DatabaseSync(file)
    // Allow brief write contention between independent CLI processes.
    db.exec('PRAGMA busy_timeout=5000')
    try { migrate(db) }
    catch (error) { db.close(); throw error }
  }

  /** Reuse the source ID when a path resolves to an existing canonical root. */
  add(folder: string) {
    const root = realpathSync.native(folder)
    if (!statSync(root).isDirectory()) throw Error('Expected a directory')
    this.db.prepare("INSERT INTO sources VALUES(?,?,'new') ON CONFLICT(root) DO NOTHING")
      .run(randomUUID(), root)
    return this.db.prepare('SELECT id,state FROM sources WHERE root=?').get(root)!
  }

  sources() {
    return this.db.prepare('SELECT * FROM sources').all()
  }

  /** List binding and location rows, including unavailable media. */
  list(source?: string) {
    // Overlay source outages without losing the last known state of each location.
    return this.db.prepare(`
      SELECT i.*, l.source, l.path, l.asset, a.bytes,
        CASE WHEN s.state='offline' THEN 'offline' ELSE l.state END AS availability
      FROM locations l JOIN sources s ON s.id=l.source JOIN assets a ON a.id=l.asset
      JOIN bindings b ON b.asset=a.id JOIN items i ON i.id=b.item
      WHERE ? IS NULL OR l.source=? ORDER BY l.source,l.path,b.part
    `).all(source ?? null, source ?? null)
  }

  /** Page logical identities before expanding locations, including offline sources. */
  items(source?: string, limit = 50, offset = 0) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid page')
    return this.db.prepare(`SELECT i.* FROM items i WHERE ? IS NULL OR EXISTS (
      SELECT 1 FROM bindings b JOIN locations l ON b.asset=l.asset
      WHERE b.item=i.id AND l.source=?) ORDER BY i.id LIMIT ? OFFSET ?`)
      .all(source ?? null,source ?? null,limit,offset)
  }

  detail(id: string) {
    const item = this.db.prepare('SELECT * FROM items WHERE id=?').get(id)
    if (!item) throw Error('Unknown item')
    const bindings = this.db.prepare(`SELECT b.*,l.source,l.path,
      CASE WHEN s.state='offline' THEN 'offline' ELSE coalesce(l.state,'missing') END availability
      FROM bindings b LEFT JOIN locations l ON l.asset=b.asset LEFT JOIN sources s ON s.id=l.source
      WHERE b.item=? ORDER BY b.part,l.source,l.path`).all(id)
    return {item,bindings,history:this.history(id)}
  }

  /** Default to the latest scan by insertion order, including scans still running. */
  status(id?: string) {
    const row = id ? this.db.prepare('SELECT * FROM scans WHERE id=?').get(id)
      : this.db.prepare('SELECT * FROM scans ORDER BY rowid DESC LIMIT 1').get()
    if (!row) throw Error('Unknown scan')
    return { ...row, state: String(row.state), directories: Number(row.directories), coverage: this.db.prepare('SELECT path,result FROM coverage WHERE scan=?').all(row.id) }
  }

  /** Return the persisted report even for partial, offline, or cancelled scans. */
  async scan(source: string, options?: Parameters<typeof scan>[2]) {
    return this.status(await scan(this.db, source, options))
  }

  plan(item: string) { return createPlan(this.db,item) }

  report(session: string, seq: number, kind: EventKind, ms: number) {
    return report(this.db,session,seq,kind,ms)
  }

  history(item: string) {
    return this.db.prepare('SELECT * FROM playback WHERE item=?').get(item) ?? null
  }

  close() { this.db.close() }
}

