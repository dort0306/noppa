import { DatabaseSync } from 'node:sqlite'

// Every prefix is a supported catalog. Compare against the same DDL used
// for fresh installs so a foreign database with a matching version fails closed.
export const steps = [
  `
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
  `,
  `
      CREATE TABLE playback(item TEXT PRIMARY KEY REFERENCES items,
        asset TEXT REFERENCES assets, session TEXT UNIQUE, seq INTEGER DEFAULT 0,
        state TEXT DEFAULT 'opening', position_ms INTEGER DEFAULT 0, watched INTEGER DEFAULT 0);
  `,
  `
    CREATE TABLE works(id TEXT PRIMARY KEY, title TEXT NOT NULL);
    ALTER TABLE items ADD COLUMN work TEXT REFERENCES works;
    ALTER TABLE items ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
    UPDATE playback SET session=NULL;
  `,
  `
    ALTER TABLE items ADD COLUMN season INTEGER;
    ALTER TABLE items ADD COLUMN original TEXT;
    UPDATE items SET original=json_object('title',title,'episode',episode);
    CREATE TRIGGER remember_original AFTER INSERT ON items BEGIN
      UPDATE items SET original=json_object('title',new.title,'episode',new.episode) WHERE id=new.id;
    END;
    CREATE TABLE evidence(id TEXT PRIMARY KEY,source TEXT REFERENCES sources,path TEXT,
      asset TEXT REFERENCES assets,raw TEXT,parsed TEXT,UNIQUE(source,path,asset));
    CREATE TABLE jobs(id INTEGER PRIMARY KEY,kind TEXT,target TEXT REFERENCES evidence,version TEXT,
      state TEXT DEFAULT 'pending',attempt INTEGER DEFAULT 0,token TEXT,due INTEGER DEFAULT 0,error TEXT,
      UNIQUE(kind,target,version));
    CREATE TRIGGER parse_job AFTER INSERT ON evidence BEGIN
      INSERT INTO jobs(kind,target,version) VALUES('parse',new.id,'rules-1');
    END;
    CREATE TRIGGER observe_insert AFTER INSERT ON locations BEGIN
      INSERT INTO evidence(id,source,path,asset) VALUES(lower(hex(randomblob(16))),new.source,new.path,new.asset);
    END;
    CREATE TRIGGER observe_change AFTER UPDATE OF asset ON locations WHEN new.asset<>old.asset BEGIN
      INSERT OR IGNORE INTO evidence(id,source,path,asset) VALUES(lower(hex(randomblob(16))),new.source,new.path,new.asset);
    END;
    INSERT INTO evidence(id,source,path,asset) SELECT lower(hex(randomblob(16))),source,path,asset FROM locations;
    CREATE TABLE candidates(id TEXT PRIMARY KEY,item TEXT REFERENCES items,evidence TEXT REFERENCES evidence,
      provider TEXT,external TEXT,language TEXT,title TEXT,season INTEGER,episode INTEGER,reason TEXT,revision INTEGER);
    CREATE TABLE locks(item TEXT REFERENCES items,field TEXT,value TEXT,PRIMARY KEY(item,field));
    CREATE TABLE grants(source TEXT REFERENCES sources,provider TEXT,token TEXT,until_ms INTEGER,
      PRIMARY KEY(source,provider));
    CREATE TABLE metadata(provider TEXT,external TEXT,language TEXT,title TEXT,fetched INTEGER,
      PRIMARY KEY(provider,external,language));
  `,
  `
    ALTER TABLE items ADD COLUMN archived INTEGER DEFAULT 0;
    ALTER TABLE locations ADD COLUMN observed REAL;
    UPDATE locations SET observed=(SELECT modified FROM assets WHERE id=asset);
    CREATE TABLE proofs(evidence TEXT PRIMARY KEY REFERENCES evidence,algorithm TEXT,digest TEXT,stamp TEXT,verified INTEGER);
    CREATE INDEX by_digest ON proofs(digest);
  `,
  `
    CREATE TABLE analysis(asset TEXT PRIMARY KEY REFERENCES assets,info TEXT,thumbnail TEXT);
    CREATE TABLE franchises(id TEXT PRIMARY KEY,title TEXT NOT NULL);
    CREATE TABLE members(franchise TEXT REFERENCES franchises,work TEXT REFERENCES works,ordinal INTEGER,
      PRIMARY KEY(franchise,work),UNIQUE(franchise,ordinal));
    CREATE TRIGGER analyze_job AFTER INSERT ON evidence BEGIN
      INSERT INTO jobs(kind,target,version) VALUES('probe',new.id,'ff-1'),('thumbnail',new.id,'ff-1');
    END;
    INSERT INTO jobs(kind,target,version) SELECT 'probe',id,'ff-1' FROM evidence;
    INSERT INTO jobs(kind,target,version) SELECT 'thumbnail',id,'ff-1' FROM evidence;
  `,
  `
    CREATE TABLE timelines(id TEXT PRIMARY KEY,item TEXT REFERENCES items,label TEXT,pending INTEGER DEFAULT 0,
      UNIQUE(item,label));
    ALTER TABLE bindings RENAME TO legacy;
    CREATE TABLE bindings(item TEXT REFERENCES items,asset TEXT REFERENCES assets,part INTEGER DEFAULT 0,
      start_ms INTEGER DEFAULT 0,end_ms INTEGER,id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      timeline TEXT REFERENCES timelines,UNIQUE(timeline,part));
    CREATE TRIGGER default_axis AFTER INSERT ON bindings WHEN new.timeline IS NULL BEGIN
      INSERT INTO timelines(id,item,label) VALUES(new.id,new.item,'default');
      UPDATE bindings SET timeline=new.id WHERE id=new.id;
    END;
    INSERT INTO timelines(id,item,label,pending)
      SELECT item,item,'default',count(*)<>1 OR min(start_ms)<>0 OR count(end_ms)>0 FROM legacy GROUP BY item;
    INSERT INTO bindings(item,asset,part,start_ms,end_ms,timeline)
      SELECT item,asset,row_number() OVER(PARTITION BY item ORDER BY part,rowid)-1,start_ms,end_ms,item FROM legacy;
    CREATE TABLE checkpoints(timeline TEXT PRIMARY KEY REFERENCES timelines,binding TEXT REFERENCES bindings,
      offset_ms INTEGER NOT NULL);
    INSERT INTO checkpoints SELECT b.timeline,b.id,p.position_ms FROM playback p JOIN bindings b
      ON b.item=p.item AND p.asset=b.asset JOIN timelines t ON t.id=b.timeline WHERE t.pending=0;
    ALTER TABLE playback ADD COLUMN timeline TEXT REFERENCES timelines;
    ALTER TABLE playback ADD COLUMN revision INTEGER;
    UPDATE playback SET session=NULL;
    CREATE TABLE legacy_history AS SELECT * FROM playback;
  `,
  `
    -- Keep earlier observations and confirmations. Retire old leases before reparsing.
    DROP TRIGGER parse_job;
    CREATE TRIGGER parse_job AFTER INSERT ON evidence BEGIN
      INSERT INTO jobs(kind,target,version) VALUES('parse',new.id,'noppa-parser@0.1.0-rc.1/cpu');
    END;
    UPDATE jobs SET state='stale',token=NULL WHERE kind='parse' AND state<>'done';
    INSERT INTO jobs(kind,target,version)
      SELECT 'parse',e.id,'noppa-parser@0.1.0-rc.1/cpu' FROM evidence e JOIN locations USING(source,path,asset);
  `,
  `
    CREATE TABLE search_cache(key TEXT PRIMARY KEY,hits TEXT NOT NULL,fetched INTEGER NOT NULL);
  `,
  `
    -- No row means standard recognition. Each explicit grant owns a finite budget.
    CREATE TABLE inference_grant(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      token TEXT NOT NULL, remaining INTEGER NOT NULL, failures INTEGER NOT NULL);
    CREATE TABLE title_reviews(id TEXT PRIMARY KEY, item TEXT REFERENCES items,
      candidate TEXT REFERENCES candidates, revision INTEGER, token TEXT, policy TEXT,
      bundle TEXT, state TEXT, expires INTEGER, suggestion TEXT REFERENCES candidates,
      UNIQUE(candidate,revision,token,policy,bundle));
  `,
  `
    CREATE TABLE artwork(id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, mime TEXT NOT NULL, bytes BLOB NOT NULL);
    CREATE TABLE presentations(id TEXT PRIMARY KEY, owner TEXT NOT NULL, provider TEXT NOT NULL,
      external TEXT NOT NULL, language TEXT NOT NULL, title TEXT NOT NULL, overview TEXT,
      released TEXT, score REAL, votes INTEGER, poster TEXT REFERENCES artwork,
      backdrop TEXT REFERENCES artwork, UNIQUE(owner,provider));
  `,
  `
    CREATE TABLE auto_scrape(source TEXT REFERENCES sources,provider TEXT,
      PRIMARY KEY(source,provider));
    CREATE TRIGGER revoke_auto AFTER DELETE ON grants BEGIN
      DELETE FROM auto_scrape WHERE source=old.source AND provider=old.provider;
    END;
    CREATE TABLE match_reviews(item TEXT REFERENCES items,source TEXT REFERENCES sources,provider TEXT,
      revision INTEGER,reason TEXT,candidates TEXT,PRIMARY KEY(item,source,provider));
    CREATE TABLE local_only(item TEXT PRIMARY KEY REFERENCES items);
    CREATE INDEX binding_by_asset ON bindings(asset,item);
    CREATE INDEX location_by_asset ON locations(asset,source);
    -- A display cluster is not a Work. Never collapse unrelated files by title alone.
    CREATE VIEW series_clusters AS
      SELECT i.id,coalesce(i.work,
        (SELECT json_array(l.source,l.parent,i.title,p.provider,p.external)
          FROM bindings b JOIN locations l ON l.asset=b.asset JOIN presentations p ON p.owner=i.id
          WHERE b.item=i.id AND l.state='available' AND i.episode IS NOT NULL
          ORDER BY p.provider,l.source,l.parent LIMIT 1),i.id) cluster
      FROM items i WHERE i.archived=0;
  `,
]

/** Keep synchronous writes atomic even when multiple CLI processes compete. */
export function atomic<T>(db: DatabaseSync, transactionBody: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const transactionResult = transactionBody()
    db.exec('COMMIT')
    return transactionResult
  } catch (transactionError) {
    db.exec('ROLLBACK')
    throw transactionError
  }
}

function schemaSignature(db: DatabaseSync) {
  return JSON.stringify(db.prepare(`SELECT name,replace(sql,char(13),'') AS sql FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%' ORDER BY name`).all())
}

// Build reference schemas once, without reading or modifying any user rows.
const referenceSignatures = (() => {
  const referenceDatabase = new DatabaseSync(':memory:')
  try {
    return [schemaSignature(referenceDatabase), ...steps.map(migrationSql => {
      referenceDatabase.exec(migrationSql)
      return schemaSignature(referenceDatabase)
    })]
  } finally { referenceDatabase.close() }
})()

export function migrate(db: DatabaseSync) {
  for (;;) {
    const databaseIsCurrent = atomic(db, () => {
      const version = Number(db.prepare('PRAGMA user_version').get()!.user_version)
      // Comparing the complete DDL, not only user_version, rejects a foreign
      // database that happens to use the same version number.
      if (schemaSignature(db) !== referenceSignatures[version]) throw Error('Unsupported database')
      if (version === steps.length) return true
      db.exec(steps[version])
      // Each migration and its integrity checks share one transaction, so a
      // failed version is rolled back rather than left half-applied.
      if (schemaSignature(db) !== referenceSignatures[version+1] || db.prepare('PRAGMA foreign_key_check').get()
          || db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
        throw Error('Invalid migration')
      }
      db.exec('PRAGMA user_version=' + (version+1))
      return false
    })
    if (databaseIsCurrent) break
  }
  if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') db.exec('PRAGMA journal_mode=WAL')
}
