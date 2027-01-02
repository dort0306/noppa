import { organize, type Arrangement } from './organize.ts'
import { verify, linkCopy } from './verify.ts'
import { worker } from './jobs.ts'
import { installInference } from './inference.ts'
import { configureInference, enhance, inferenceStatus } from './enhance.ts'
import { correct } from './recognition.ts'
import { authorize, search, localized, setTmdbToken, tmdbToken, validateTmdbToken, type Provider } from './metadata.ts'
import { atomic, migrate } from './schema.ts'
import { createPlan, report, type EventKind } from './playback.ts'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { scan } from './scanner.ts'
import { presentation, scrape, scrapeOptions } from './artwork.ts'
import {recheck} from './recheck.ts'
import { automatic, batch, reviewState, rules, setLocalOnly, type BatchProgress } from './batch.ts'

// Derived only for navigation. Prefer explicit works, then provider IDs across
// season folders. Offline names never cross source boundaries or override locks.
const seriesIndexSql=`series_keys AS MATERIALIZED (
  SELECT i.id,i.work,
    (SELECT json_array(p.provider,p.external) FROM presentations p
      WHERE p.owner=i.id ORDER BY p.provider='tmdb' DESC LIMIT 1) remote,
    (SELECT json_array(l.source,lower(trim(i.title))) FROM bindings b JOIN locations l ON l.asset=b.asset
      WHERE b.item=i.id AND l.state='available' AND trim(i.title)<>'' AND i.episode IS NOT NULL
        AND i.work IS NULL AND NOT EXISTS(SELECT 1 FROM locks WHERE item=i.id)
      ORDER BY l.source LIMIT 1) local
  FROM items i WHERE i.archived=0),
  aliases AS (
    SELECT local,min(remote) remote FROM series_keys WHERE local IS NOT NULL AND remote IS NOT NULL
      GROUP BY local HAVING count(DISTINCT remote)=1),
  series_index AS MATERIALIZED (
    SELECT k.id,coalesce(k.work,k.remote,a.remote,k.local,k.id) cluster
      FROM series_keys k LEFT JOIN aliases a ON a.local=k.local)`

/** Owns a SQLite connection. Wait for active scans before closing it. */
export class Library {
  private readonly database: DatabaseSync

  constructor(databasePath: string) {
    mkdirSync(dirname(databasePath), { recursive: true })
    const db = this.database = new DatabaseSync(databasePath)
    // Allow brief write contention between independent CLI processes.
    db.exec('PRAGMA busy_timeout=5000')
    // Raw parser evidence may still be queued when a gallery search starts.
    db.function('gallery_filename',{deterministic:true,directOnly:true},value=>basename(String(value)))
    try { migrate(db) }
    catch (error) { db.close(); throw error }
  }

  /** Reuse the source ID when a path resolves to an existing canonical root. */
  add(folder: string) {
    // Storing the canonical root makes equivalent paths reuse one source. The
    // unique constraint on sources.root makes concurrent adds idempotent.
    const sourceRoot = realpathSync.native(folder)
    if (!statSync(sourceRoot).isDirectory()) throw Error('Expected a directory')
    this.database.prepare("INSERT INTO sources VALUES(?,?,'new') ON CONFLICT(root) DO NOTHING")
      .run(randomUUID(), sourceRoot)
    return this.database.prepare('SELECT id,state FROM sources WHERE root=?').get(sourceRoot)!
  }

  sources() {
    return this.database.prepare('SELECT * FROM sources').all()
  }

  /** List binding and location rows, including unavailable media. */
  list(source?: string) {
    // Overlay source outages without losing the last known state of each location.
    return this.database.prepare(`
      SELECT i.id,i.title,i.episode,i.recognition, l.source, l.path, l.asset, a.bytes,
        CASE WHEN s.state='offline' THEN 'offline' ELSE l.state END AS availability
      FROM locations l JOIN sources s ON s.id=l.source JOIN assets a ON a.id=l.asset
      JOIN bindings b ON b.asset=a.id JOIN items i ON i.id=b.item
      WHERE i.archived=0 AND (? IS NULL OR l.source=?) ORDER BY l.source,l.path,b.part
    `).all(source ?? null, source ?? null)
  }


  /** Filter before pagination. Insertion order approximates recency on this schema.
   * Episode numbers are browsing hints only and never change item identity. */
  browse(section:string, query:string, offset:number) {
    if (!Number.isSafeInteger(offset) || offset<0) throw Error('Invalid offset')
    // Other pages do not need to materialize a library-wide series index.
    const indexSql=section==='series'?seriesIndexSql:'series_index(id,cluster) AS (SELECT NULL,NULL WHERE 0)'
    // The query filters each section before pagination, then keeps one row per
    // display cluster. Series clustering is display-only and never writes identity.
    return this.database.prepare(`WITH ${indexSql}, gallery AS (
      SELECT i.id,i.title,i.revision,i.episode,i.season,i.recognition,i.work,i.rowid AS added,p.position_ms,p.watched,
        coalesce(p.position_ms>0 AND p.watched=0,0) AS continuing,
        CASE WHEN $section='series' THEN coalesce(f.id,si.cluster) ELSE i.id END AS cluster,
        f.title AS franchise,w.title AS workTitle,m.ordinal AS memberOrder,
        (SELECT r.reason FROM match_reviews r WHERE r.item=i.id AND r.revision=i.revision
          AND (r.reason LIKE '复核 · %' OR NOT EXISTS(SELECT 1 FROM presentations m WHERE m.owner=coalesce(i.work,i.id) AND m.provider=r.provider))
          ORDER BY r.rowid DESC LIMIT 1) AS issue,
        (SELECT poster FROM presentations WHERE owner=coalesce(i.work,i.id) AND poster IS NOT NULL ORDER BY rowid DESC LIMIT 1) AS poster,
        (SELECT score FROM presentations WHERE owner=coalesce(i.work,i.id) AND score IS NOT NULL ORDER BY rowid DESC LIMIT 1) AS score,
        (SELECT gallery_filename(e.path) FROM bindings b JOIN evidence e ON e.asset=b.asset WHERE b.item=i.id LIMIT 1) AS filename,
        (SELECT a.thumbnail FROM bindings b JOIN analysis a ON a.asset=b.asset
          WHERE b.item=i.id AND a.thumbnail IS NOT NULL LIMIT 1) AS thumbnail
      FROM items i LEFT JOIN playback p ON p.item=i.id LEFT JOIN works w ON w.id=i.work
      LEFT JOIN series_index si ON $section='series' AND si.id=i.id
      LEFT JOIN members m ON $section='series' AND m.work=i.work LEFT JOIN franchises f ON f.id=m.franchise
      WHERE i.archived=0
        AND ($section!='review' OR (NOT EXISTS(SELECT 1 FROM locks WHERE item=i.id)
          AND NOT EXISTS(SELECT 1 FROM local_only WHERE item=i.id) AND
          (issue IS NOT NULL OR NOT EXISTS(SELECT 1 FROM presentations WHERE owner=coalesce(i.work,i.id)))))
    ), ranked AS (SELECT *,count(*) OVER(PARTITION BY cluster) AS episodeCount,
      max(instr(lower(coalesce(franchise,'')||' '||coalesce(workTitle,'')||' '||coalesce(title,'')||' '||coalesce(filename,'')),lower($query))) OVER(PARTITION BY cluster) AS found,
      row_number() OVER(PARTITION BY cluster ORDER BY continuing DESC,memberOrder,season,episode,id) AS ordinal
      FROM gallery WHERE ($section!='continue' OR continuing)
      AND ($section!='movies' OR episode IS NULL) AND ($section!='series' OR episode IS NOT NULL)
      ) SELECT * FROM ranked WHERE ordinal=1 AND found>0
      ORDER BY CASE WHEN $section='home' THEN continuing END DESC,added DESC LIMIT 49 OFFSET $offset`)
      .all({$section:section,$query:query,$offset:offset})
  }

  /** Franchise navigation never changes the active work's episode list. */
  franchiseMembers(itemId:string) {
    return this.database.prepare(`SELECT f.id,f.title,w.id work,w.title name,
      (SELECT i.id FROM items i WHERE i.work=w.id AND i.archived=0
        ORDER BY i.episode IS NULL,i.season,i.episode,i.id LIMIT 1) target
      FROM items a JOIN members own ON own.work=a.work JOIN franchises f ON f.id=own.franchise
      JOIN members m ON m.franchise=f.id JOIN works w ON w.id=m.work
      WHERE a.id=? AND target IS NOT NULL ORDER BY f.title,f.id,m.ordinal`).all(itemId)
  }

  /** Match the gallery cluster without creating bindings or transferring history. */
  episodes(itemId:string) {
    return this.database.prepare(`WITH ${seriesIndexSql} SELECT i.id,i.work,w.title AS workTitle,i.title,i.episode,i.season,i.recognition,
      p.position_ms,p.watched,
      (SELECT a.thumbnail FROM bindings b JOIN analysis a ON a.asset=b.asset
        WHERE b.item=i.id AND a.thumbnail IS NOT NULL ORDER BY b.part LIMIT 1) AS thumbnail
      FROM items anchor JOIN items i LEFT JOIN works w ON w.id=i.work
      LEFT JOIN playback p ON p.item=i.id
      WHERE anchor.id=? AND anchor.archived=0 AND i.archived=0 AND (
        i.id=anchor.id OR i.work=anchor.work OR
        (anchor.work IS NULL AND i.work IS NULL AND i.episode IS NOT NULL AND anchor.episode IS NOT NULL
          AND (SELECT cluster FROM series_index WHERE id=i.id)=(SELECT cluster FROM series_index WHERE id=anchor.id)))
      ORDER BY i.season IS NULL,i.season,i.episode IS NULL,i.episode,i.title,i.id`).all(itemId)
  }

  /** Page logical identities before expanding locations, including offline sources. */
  items(source?: string, limit = 50, offset = 0) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
        !Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid page')
    return this.database.prepare(`SELECT i.* FROM items i WHERE i.archived=0 AND (? IS NULL OR EXISTS (
      SELECT 1 FROM bindings b JOIN locations l ON b.asset=l.asset
      WHERE b.item=i.id AND l.source=?)) ORDER BY i.id LIMIT ? OFFSET ?`)
      .all(source ?? null,source ?? null,limit,offset)
  }

  detail(itemId: string) {
    const itemRow = this.database.prepare('SELECT * FROM items WHERE id=?').get(itemId)
    if (!itemRow) throw Error('Unknown item')
    const bindingRows = this.database.prepare(`SELECT b.*,l.source,l.path,a.info,a.thumbnail,
      CASE WHEN s.state='offline' THEN 'offline' ELSE coalesce(l.state,'missing') END availability
      FROM bindings b LEFT JOIN analysis a ON a.asset=b.asset LEFT JOIN locations l ON l.asset=b.asset LEFT JOIN sources s ON s.id=l.source
      WHERE b.item=? ORDER BY b.part,l.source,l.path`).all(itemId)
    const evidenceRows = this.database.prepare(`SELECT DISTINCT e.*,p.digest,p.verified FROM evidence e LEFT JOIN proofs p ON p.evidence=e.id JOIN bindings b ON b.asset=e.asset
      WHERE b.item=?`).all(itemId)
    const lockRows = this.database.prepare('SELECT field,value FROM locks WHERE item=?').all(itemId)
    const timelineRows=this.database.prepare(`SELECT t.*,c.binding,c.offset_ms FROM timelines t
      LEFT JOIN checkpoints c ON c.timeline=t.id WHERE t.item=?`).all(itemId)
    const legacyRow=this.database.prepare('SELECT * FROM legacy_history WHERE item=?').get(itemId)
    return {item:itemRow,bindings:bindingRows,timelines:timelineRows,legacy:legacyRow,
      history:this.history(itemId),evidence:evidenceRows,locks:lockRows,candidates:this.review(itemId)}
  }

  createGroup(kind:'work'|'franchise',title:string) {
    if (typeof title!=='string' || !title.trim() || !['work','franchise'].includes(kind)) throw Error('Invalid group')
    const groupId=randomUUID()
    this.database.prepare(kind==='work'?'INSERT INTO works VALUES(?,?)':'INSERT INTO franchises VALUES(?,?)')
      .run(groupId,title)
    return {id:groupId,title}
  }

  assign(itemId:string,expectedRevision:number,workId:string|null) {
    if (!this.database.prepare('UPDATE items SET work=?,revision=revision+1 WHERE id=? AND revision=? AND archived=0')
      .run(workId,itemId,expectedRevision).changes) throw Error('Revision conflict')
    return {revision:expectedRevision+1}
  }

  groups() {
    const works=this.database.prepare('SELECT * FROM works ORDER BY title,id').all()
    const franchises=this.database.prepare('SELECT * FROM franchises ORDER BY title,id').all().map(franchise=>({
      ...franchise,members:this.database.prepare('SELECT work,ordinal FROM members WHERE franchise=? ORDER BY ordinal')
        .all(franchise.id)
    }))
    return {works,franchises}
  }

  /** Replace the ordered membership atomically. Omitting a work only detaches it. */
  members(franchiseId:string,workIds:string[]) {
    return atomic(this.database,()=>{
      if (!Array.isArray(workIds) || !workIds.every(workId=>typeof workId==='string') ||
          !this.database.prepare('SELECT 1 FROM franchises WHERE id=?').get(franchiseId)) throw Error('Invalid members')
      // Replace membership as one transaction so readers never see a partial order.
      this.database.prepare('DELETE FROM members WHERE franchise=?').run(franchiseId)
      const insertMember=this.database.prepare('INSERT INTO members VALUES(?,?,?)')
      workIds.forEach((workId,ordinal)=>insertMember.run(franchiseId,workId,ordinal))
      return {franchise:franchiseId,works:workIds}
    })
  }

  verify(evidenceId:string,signal?:AbortSignal) { return verify(this.database,evidenceId,signal) }
  linkCopy(evidenceId:string,targetAssetId:string) { return linkCopy(this.database,evidenceId,targetAssetId) }

  review(item:string) {
    return this.database.prepare('SELECT * FROM candidates WHERE item=? ORDER BY rowid DESC').all(item)
  }

  edit(item:string,revision:number,field:string,value:unknown) {
    return correct(this.database,item,revision,field,value)
  }

  confirm(item:string,revision:number,candidate:string) { return this.edit(item,revision,'match',candidate) }
  unlock(item:string,revision:number,field:string) { return correct(this.database,item,revision,field,null,true) }
  authorize(source:string,provider:Provider,enable:boolean) { return authorize(this.database,source,provider,enable) }
  setTmdbToken(value:string) { setTmdbToken(this.database,value) }
  hasTmdbToken() { return !!tmdbToken(this.database) }
  validateTmdbToken(request?:typeof fetch) { return validateTmdbToken(this.database,request) }
  scrapeRules() { return rules(this.database) }
  automatic(source:string,provider:Provider,enabled:boolean) { automatic(this.database,source,provider,enabled) }
  batch(source:string,provider:Provider,signal:AbortSignal,progress:(state:BatchProgress)=>void,request?:typeof fetch) {
    return batch(this.database,source,provider,signal,progress,request)
  }
  recheck(source:string,provider:Provider,signal:AbortSignal,progress:(state:BatchProgress)=>void,request?:typeof fetch) {
    return recheck(this.database,source,provider,signal,progress,undefined,request)
  }
  /** Only operate on the current revision of still-pending rows from one page.
   * A local-only decision applies atomically. Online retries also recheck after I/O. */
  async processReview(selectedRows:{id:string,revision:number}[],signal:AbortSignal,
    retryTarget?:{source:string,provider:Provider},request?:typeof fetch) {
    if (!Array.isArray(selectedRows) || !selectedRows.length || selectedRows.length>48)
      throw Error('Invalid selection')
    const selectedRevisions=new Map(selectedRows.map(itemRow=>[itemRow.id,itemRow.revision]))
    if (selectedRevisions.size!==selectedRows.length) throw Error('Duplicate selection')
    atomic(this.database,()=>{
      const isPending=this.database.prepare(`SELECT 1 FROM items i WHERE i.id=? AND i.revision=? AND i.archived=0
        AND NOT EXISTS(SELECT 1 FROM locks WHERE item=i.id)
        AND NOT EXISTS(SELECT 1 FROM local_only WHERE item=i.id)
        AND (NOT EXISTS(SELECT 1 FROM presentations WHERE owner=coalesce(i.work,i.id))
          OR EXISTS(SELECT 1 FROM match_reviews r WHERE r.item=i.id AND r.revision=i.revision
            AND (r.reason LIKE '复核 · %' OR NOT EXISTS(SELECT 1 FROM presentations WHERE owner=coalesce(i.work,i.id) AND provider=r.provider))))`)
      for (const {id:itemId,revision:itemRevision} of selectedRows) {
        if (!isPending.get(itemId,itemRevision)) throw Error('Stale review')
        // The batch-local decision is all-or-nothing: one stale row rolls back
        // every local-only marker and revision bump in this transaction.
        if (!retryTarget) {
          this.database.prepare('INSERT INTO local_only VALUES(?)').run(itemId)
          this.database.prepare('UPDATE items SET revision=revision+1 WHERE id=?').run(itemId)
        }
      }
    })
    if (!retryTarget) return {processed:selectedRows.length}
    // A previously scraped conflict must not be silently skipped by the
    // normal batch checkpoint or force a new lookup for an existing object.
    const hasPresentation=this.database.prepare(`SELECT 1 FROM items i JOIN presentations p ON p.owner=coalesce(i.work,i.id)
      WHERE i.id=? AND p.provider=?`)
    const alreadyScraped=new Map([...selectedRevisions]
      .filter(([itemId])=>hasPresentation.get(itemId,retryTarget.provider)))
    for (const itemId of alreadyScraped.keys()) selectedRevisions.delete(itemId)
    if (!alreadyScraped.size)
      return batch(this.database,retryTarget.source,retryTarget.provider,signal,()=>{},request,selectedRevisions)
    const result=await recheck(this.database,retryTarget.source,retryTarget.provider,signal,()=>{},
      alreadyScraped,request)
    if (selectedRevisions.size && !signal.aborted) {
      const onlineProgress=await batch(this.database,retryTarget.source,retryTarget.provider,signal,()=>{},
        request,selectedRevisions)
      for (const counterKey of ['total','processed','matched','review','failed','skipped'] as const)
        result[counterKey]+=onlineProgress[counterKey]
    }
    return result
  }

  reviewState(itemId:string) {return reviewState(this.database,itemId)}
  setLocalOnly(itemId:string,expectedRevision:number,enabled:boolean) {
    setLocalOnly(this.database,itemId,expectedRevision,enabled)
  }
  installInference(archive:string,signal:AbortSignal) { return installInference(archive,signal) }
  configureInference(enable:boolean,reviewBudget?:number) {
    return configureInference(this.database,enable,reviewBudget)
  }
  inferenceStatus() { return inferenceStatus(this.database) }
  enhance(itemId:string,sourceId:string,signal?:AbortSignal) {
    return enhance(this.database,itemId,sourceId,signal)
  }
  search(itemId:string,sourceId:string,provider:Provider,language:string,category?:'tv'|'movie',
    request?:typeof fetch,refresh=false,signal?:AbortSignal) {
    return search(this.database,itemId,sourceId,provider,language,category,request,refresh,signal)
  }
  localized(itemId:string,language:string) { return localized(this.database,itemId,language) }
  presentation(itemId:string) { return presentation(this.database,itemId) }
  scrapeOptions(itemId:string) { return scrapeOptions(this.database,itemId) }
  artwork(artworkId:string) {
    return this.database.prepare('SELECT mime,bytes FROM artwork WHERE id=?').get(artworkId)
  }
  lookup(itemId:string,sourceId:string,provider:Provider,language:string,category:'tv'|'movie',title:string,
    refresh=false,signal?:AbortSignal,request?:typeof fetch) {
    return search(this.database,itemId,sourceId,provider,language,category,request,refresh,signal,undefined,title)
  }
  scrape(itemId:string,candidateId:string,expectedRevision:number,previousPresentationId:string,
    request?:typeof fetch,signal?:AbortSignal) {
    return scrape(this.database,itemId,candidateId,expectedRevision,previousPresentationId,request,signal)
  }
  worker(signal?:AbortSignal) { return worker(this.database,signal) }
  jobs() { return this.database.prepare('SELECT id,kind,target,version,state,attempt,error FROM jobs').all() }
  retry(jobId:number) {
    if (!this.database.prepare(`UPDATE jobs SET state='pending',due=0,error=NULL WHERE id=? AND state IN ('failed','done')`)
      .run(jobId).changes) throw Error('Job unavailable')
    return {id:jobId}
  }

  /** Default to the latest scan by insertion order, including scans still running. */
  status(scanId?: string) {
    const scanRow = scanId ? this.database.prepare('SELECT * FROM scans WHERE id=?').get(scanId)
      : this.database.prepare('SELECT * FROM scans ORDER BY rowid DESC LIMIT 1').get()
    if (!scanRow) throw Error('Unknown scan')
    return {...scanRow,state:String(scanRow.state),directories:Number(scanRow.directories),
      coverage:this.database.prepare('SELECT path,result FROM coverage WHERE scan=?').all(scanRow.id)}
  }

  /** Return the persisted report even for partial, offline, or cancelled scans. */
  async scan(sourceId: string, scanOptions?: Parameters<typeof scan>[2]) {
    return this.status(await scan(this.database, sourceId, scanOptions))
  }

  preview(arrangement:Arrangement) { return organize(this.database,arrangement) }
  arrange(arrangement:Arrangement) { return organize(this.database,arrangement,true) }
  plan(itemId:string,timelineId?:string) { return createPlan(this.database,itemId,timelineId) }

  report(sessionId:string,sequence:number,kind:EventKind,positionMs:number,
    currentBindingId?:string,seekBindingId?:string) {
    return report(this.database,sessionId,sequence,kind,positionMs,currentBindingId,seekBindingId)
  }

  history(itemId: string) {
    return this.database.prepare('SELECT * FROM playback WHERE item=?').get(itemId) ?? null
  }

  close() { this.database.close() }
}
