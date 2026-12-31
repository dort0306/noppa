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
    // Only initialize an empty database. Unknown schemas need an explicit migration.
    const version = db.prepare('PRAGMA user_version').get()!.user_version
    // SQLite user_version is shared by unrelated applications. Check the catalog
    // tables before applying any migration to a user-supplied file.
    if (version === 1 || version === 2) {
      const count = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'
        AND name IN ('sources','items','assets','bindings','locations','scans','coverage','folders')`).get()!.n
      if (count !== 8) {
        db.close()
        throw Error('Unsupported database')
      }
    }
    if (version === 2) return
    if (version === 1) { this.initPlayback(); return }
    if (version !== 0 || db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get()) {
      db.close()
      throw Error('Unsupported database')
    }
    // WAL allows readers to see committed directories during a scan.
    // Create the schema and set its version in the same transaction.
    db.exec(`
      PRAGMA journal_mode=WAL;
      BEGIN IMMEDIATE;
      CREATE TABLE sources(id TEXT PRIMARY KEY, root TEXT UNIQUE, state TEXT);
      CREATE TABLE scans(id TEXT PRIMARY KEY, source TEXT REFERENCES sources,
        state TEXT, pid INTEGER, started TEXT DEFAULT CURRENT_TIMESTAMP, finished TEXT,
        directories INTEGER DEFAULT 0, videos INTEGER DEFAULT 0);
      -- Enforce one active scan per source across CLI processes.
      CREATE UNIQUE INDEX active ON scans(source) WHERE state='running';
      -- Coverage distinguishes an empty directory from a failed read.
      CREATE TABLE coverage(scan TEXT REFERENCES scans, path TEXT, result TEXT);
      CREATE INDEX by_scan ON coverage(scan);
      -- Bindings let an episode span files and a file contain several episodes.
      -- Offsets are milliseconds. A null end leaves the endpoint unspecified.
      CREATE TABLE items(id TEXT PRIMARY KEY, title TEXT, episode INTEGER, recognition TEXT);
      CREATE TABLE assets(id TEXT PRIMARY KEY, bytes INTEGER, modified REAL);
      CREATE TABLE bindings(item TEXT REFERENCES items, asset TEXT REFERENCES assets,
        part INTEGER DEFAULT 0, start_ms INTEGER DEFAULT 0, end_ms INTEGER,
        PRIMARY KEY(item,asset,part));
      -- Track directories even when they contain no videos directly.
      -- Each location records the last scan ID that observed it in seen.
      CREATE TABLE folders(source TEXT REFERENCES sources, parent TEXT, path TEXT, PRIMARY KEY(source,parent,path));
      CREATE TABLE locations(source TEXT REFERENCES sources, path TEXT, parent TEXT,
        asset TEXT REFERENCES assets, state TEXT, seen TEXT REFERENCES scans,
        PRIMARY KEY(source,path));
      CREATE INDEX by_directory ON locations(source,parent);
      PRAGMA user_version=1;
      COMMIT;
    `)
    this.initPlayback()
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

  // Additive migration keeps M1 media identities intact.
  private initPlayback(): void {
    try {
      this.db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS playback(item TEXT PRIMARY KEY REFERENCES items,
        asset TEXT REFERENCES assets, session TEXT UNIQUE, seq INTEGER DEFAULT 0,
        state TEXT DEFAULT 'opening', position_ms INTEGER DEFAULT 0, watched INTEGER DEFAULT 0);
      PRAGMA user_version=2;
      COMMIT;`)
    } catch (error) {
      // Closing rolls back incomplete DDL and releases the write lock.
      this.db.close()
      throw error
    }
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

