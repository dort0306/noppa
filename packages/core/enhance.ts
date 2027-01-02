import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { atomic } from './schema.ts'
import { bundle, runtime, inferenceBackend, enoughMemory, localReview, type Reviewer, type Outcome } from './inference.ts'

const defaultPolicy='release-group-1'
export function inferenceStatus(db:DatabaseSync) {
  const grant=db.prepare('SELECT remaining,failures FROM inference_grant').get()
  return {enabled:!!grant,remaining:Number(grant?.remaining??0),paused:Number(grant?.failures)>=2,
    bundle,backend:inferenceBackend(),policy:defaultPolicy,lowMemory:!enoughMemory()}
}

/** A new explicit authorization rotates the generation, including on re-enable. */
export function configureInference(db:DatabaseSync,enable:boolean,budget=0) {
  if (typeof enable!=='boolean' || !Number.isSafeInteger(budget) || budget<0 || (enable && !budget))
    throw Error('Invalid inference budget')
  return atomic(db,()=>{
    db.exec("DELETE FROM inference_grant; UPDATE title_reviews SET state='revoked' WHERE state='running'")
    if (enable) db.prepare('INSERT INTO inference_grant VALUES(1,?,?,0)').run(randomUUID(),budget)
    return inferenceStatus(db)
  })
}

// The latest local candidate is the immutable parse generation for this item/source.
export function localInput(db:DatabaseSync,item:string,source:string) {
  return db.prepare(`SELECT c.*,i.revision currentRevision,e.parsed,e.raw,i.archived,
    EXISTS(SELECT 1 FROM locks WHERE item=i.id) locked
    FROM candidates c JOIN items i ON i.id=c.item JOIN evidence e ON e.id=c.evidence
    JOIN locations l USING(source,path,asset) JOIN bindings b ON b.asset=e.asset AND b.item=i.id
    WHERE c.item=? AND e.source=? AND c.provider='local' ORDER BY c.rowid DESC`).get(item,source)
}

type Field={kind:string,start:number,end:number,value:string}
type Decision={status:string,title?:string,id?:string}

/** This incremental policy never resamples a batch or reuses another filename's boundaries. */
export async function enhance(db:DatabaseSync,item:string,source:string,signal=new AbortController().signal,
  review:Reviewer=localReview,cacheMismatch=false):Promise<Decision> {
  const input=localInput(db,item,source)
  if (!input || input.archived || input.locked) return {status:'ineligible'}
  const raw=String(input.raw)
  const parsed=JSON.parse(String(input.parsed))
  const fields:Field[]=parsed.fields
  // A mismatch against an already selected provider title is a distinct reason
  // to review even plain filenames. Reuse any release-group result first.
  const grouped=fields.some(f=>f.kind==='group')
  if (!grouped && !cacheMismatch) return {status:'low-risk'}
  const policy=grouped?defaultPolicy:'cache-mismatch-1'
  if (parsed.raw!==raw || !raw || /[\\/:\0]/u.test(raw) || !raw.isWellFormed()) return {status:'invalid'}
  if (signal.aborted) return {status:'cancelled'}
  const revision=Number(input.currentRevision)
  const id=randomUUID()
  const current=()=>{
    const row=localInput(db,item,source)
    return row && row.id===input.id && row.currentRevision===revision && row.parsed===input.parsed &&
      row.raw===raw && !row.locked && !row.archived
  }
  // Reserve before I/O. Concurrent callers never spend the same budget or run ahead to search.
  const claim=atomic(db,()=>{
    const grant=db.prepare('SELECT * FROM inference_grant').get()
    if (!grant) return {status:'disabled'}
    if (!current()) return {status:'stale'}
    db.prepare("UPDATE title_reviews SET state='timeout' WHERE state='running' AND expires<=?").run(Date.now())
    const previous=db.prepare(`SELECT r.state,r.id,c.title FROM title_reviews r
      LEFT JOIN candidates c ON c.id=r.suggestion
      WHERE r.candidate=? AND r.revision=? AND r.token=? AND r.policy=? AND r.bundle=?`)
      .get(input.id,revision,grant.token,policy,bundle)
    if (previous && previous.state!=='cancelled') return {status:String(previous.state),
      id:String(previous.id),title:previous.title==null?undefined:String(previous.title)}
    if (Number(grant.failures)>=2) return {status:'paused'}
    if (!grant.remaining) return {status:'budget'}
    // A transient memory shortage must not spend a review or trip the failure
    // threshold. Cached suggestions above remain usable.
    if (review===localReview && !enoughMemory()) return {status:'low-memory'}
    if (db.prepare("SELECT 1 FROM title_reviews WHERE state='running'").get()) return {status:'busy'}
    if (previous) db.prepare('DELETE FROM title_reviews WHERE id=?').run(previous.id)
    db.prepare('UPDATE inference_grant SET remaining=remaining-1').run()
    db.prepare("INSERT INTO title_reviews VALUES(?,?,?,?,?,?,?,'running',?,NULL)")
      .run(id,item,input.id,revision,grant.token,policy,bundle,Date.now()+90000)
    return {token:String(grant.token)}
  })
  if (!claim.token) return {status:claim.status!,id:claim.id,title:claim.title}

  // Stop waiting on revocation or manual edits. The transactional check below is authoritative.
  const invalid=new AbortController()
  const active=()=>db.prepare(`SELECT 1 FROM title_reviews r JOIN inference_grant g ON g.token=r.token
    WHERE r.id=? AND r.state='running' AND r.expires>?`).get(id,Date.now())
  const poll=setInterval(()=>{
    try { if (!active() || !current()) invalid.abort() }
    catch { invalid.abort() }
  },250)
  let result:Outcome
  const canSend=()=>!signal.aborted && !!active() && !!current()
  try { result=await review({id,raw,revision,canSend},AbortSignal.any([signal,invalid.signal])) }
  catch { result={status:'backend'} }
  finally { clearInterval(poll) }
  return atomic(db,()=>{
    if (!active() || !current() || invalid.signal.aborted || signal.aborted) {
      db.prepare("UPDATE title_reviews SET state='cancelled' WHERE id=? AND state='running'").run(id)
      return {status:signal.aborted?'cancelled':'stale'}
    }
    let status:string=result.status
    let title:string|undefined
    let suggestion:string|null=null
    if (result.status==='ok') {
      const span=result.spans[0]
      if (!span) status='empty'
      else if (result.spans.length!==1 || fields.some(f=>f.kind!=='title' && span.start<f.end && f.start<span.end)
        || span.value.length>160 || span.value===raw || span.value!==raw.slice(span.start,span.end)) status='conflict'
      else {
        // Store a separate suggestion. Automatic corrections also require independent provider evidence.
        title=span.value
        suggestion=randomUUID()
        db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(suggestion,item,input.evidence,
          'inference',null,null,title,null,null,JSON.stringify([bundle,runtime,policy,result.backend??"cpu",span.start,span.end]),revision)
      }
    }
    const failed=['backend','protocol','unavailable','timeout','startup'].includes(status)
    db.prepare('UPDATE inference_grant SET failures=CASE WHEN ? THEN failures+1 ELSE 0 END').run(Number(failed))
    db.prepare('UPDATE title_reviews SET state=?,suggestion=? WHERE id=?').run(status,suggestion,id)
    return {status,title,id}
  })
}
