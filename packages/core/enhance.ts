import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { atomic } from './schema.ts'
import { bundle, runtime, inferenceBackend, enoughMemory, localReview, type Reviewer, type Outcome } from './inference.ts'

const defaultInferencePolicy='release-group-1'
export function inferenceStatus(db:DatabaseSync) {
  const currentGrant=db.prepare('SELECT remaining,failures FROM inference_grant').get()
  return {enabled:!!currentGrant,remaining:Number(currentGrant?.remaining??0),
    paused:Number(currentGrant?.failures)>=2,bundle,backend:inferenceBackend(),
    policy:defaultInferencePolicy,lowMemory:!enoughMemory()}
}

/** A new explicit authorization rotates the generation, including on re-enable. */
export function configureInference(db:DatabaseSync,enableInference:boolean,reviewBudget=0) {
  if (typeof enableInference!=='boolean' || !Number.isSafeInteger(reviewBudget) || reviewBudget<0 ||
      (enableInference && !reviewBudget))
    throw Error('Invalid inference budget')
  return atomic(db,()=>{
    // Revoking invalidates work already in flight by rotating or removing the
    // generation token. Old results remain as history but cannot be committed.
    db.exec("DELETE FROM inference_grant; UPDATE title_reviews SET state='revoked' WHERE state='running'")
    if (enableInference) db.prepare('INSERT INTO inference_grant VALUES(1,?,?,0)').run(randomUUID(),reviewBudget)
    return inferenceStatus(db)
  })
}

// The latest local candidate is the immutable parse generation for this item/source.
export function localInput(db:DatabaseSync,itemId:string,sourceId:string) {
  return db.prepare(`SELECT c.*,i.revision currentRevision,e.parsed,e.raw,i.archived,
    EXISTS(SELECT 1 FROM locks WHERE item=i.id) locked
    FROM candidates c JOIN items i ON i.id=c.item JOIN evidence e ON e.id=c.evidence
    JOIN locations l USING(source,path,asset) JOIN bindings b ON b.asset=e.asset AND b.item=i.id
    WHERE c.item=? AND e.source=? AND c.provider='local' ORDER BY c.rowid DESC`).get(itemId,sourceId)
}

type Field={kind:string,start:number,end:number,value:string}
type Decision={status:string,title?:string,id?:string}

/** This incremental policy never resamples a batch or reuses another filename's boundaries. */
export async function enhance(db:DatabaseSync,item:string,source:string,signal=new AbortController().signal,
  reviewer:Reviewer=localReview,reviewCacheMismatch=false):Promise<Decision> {
  const localCandidate=localInput(db,item,source)
  if (!localCandidate || localCandidate.archived || localCandidate.locked) return {status:'ineligible'}
  const rawFilename=String(localCandidate.raw)
  const parsedFilename=JSON.parse(String(localCandidate.parsed))
  const fields:Field[]=parsedFilename.fields
  // A mismatch against an already selected provider title is a distinct reason
  // to review even plain filenames. Reuse any release-group result first.
  const hasReleaseGroup=fields.some(field=>field.kind==='group')
  if (!hasReleaseGroup && !reviewCacheMismatch) return {status:'low-risk'}
  const policy=hasReleaseGroup?defaultInferencePolicy:'cache-mismatch-1'
  if (parsedFilename.raw!==rawFilename || !rawFilename || /[\\/:\0]/u.test(rawFilename) ||
      !rawFilename.isWellFormed()) return {status:'invalid'}
  if (signal.aborted) return {status:'cancelled'}
  const revision=Number(localCandidate.currentRevision)
  const reviewId=randomUUID()
  const isCurrent=()=>{
    const row=localInput(db,item,source)
    return row && row.id===localCandidate.id && row.currentRevision===revision &&
      row.parsed===localCandidate.parsed && row.raw===rawFilename && !row.locked && !row.archived
  }
  // Reserve before I/O. Concurrent callers never spend the same budget or run ahead to search.
  const claim=atomic(db,()=>{
    const currentGrant=db.prepare('SELECT * FROM inference_grant').get()
    if (!currentGrant) return {status:'disabled'}
    if (!isCurrent()) return {status:'stale'}
    db.prepare("UPDATE title_reviews SET state='timeout' WHERE state='running' AND expires<=?").run(Date.now())
    const previous=db.prepare(`SELECT r.state,r.id,c.title FROM title_reviews r
      LEFT JOIN candidates c ON c.id=r.suggestion
      WHERE r.candidate=? AND r.revision=? AND r.token=? AND r.policy=? AND r.bundle=?`)
      .get(localCandidate.id,revision,currentGrant.token,policy,bundle)
    if (previous && previous.state!=='cancelled') return {status:String(previous.state),
      id:String(previous.id),title:previous.title==null?undefined:String(previous.title)}
    if (Number(currentGrant.failures)>=2) return {status:'paused'}
    if (!currentGrant.remaining) return {status:'budget'}
    // A transient memory shortage must not spend a review or trip the failure
    // threshold. Cached suggestions above remain usable.
    if (reviewer===localReview && !enoughMemory()) return {status:'low-memory'}
    if (db.prepare("SELECT 1 FROM title_reviews WHERE state='running'").get()) return {status:'busy'}
    if (previous) db.prepare('DELETE FROM title_reviews WHERE id=?').run(previous.id)
    db.prepare('UPDATE inference_grant SET remaining=remaining-1').run()
    db.prepare("INSERT INTO title_reviews VALUES(?,?,?,?,?,?,?,'running',?,NULL)")
      .run(reviewId,item,localCandidate.id,revision,currentGrant.token,policy,bundle,Date.now()+90000)
    return {token:String(currentGrant.token)}
  })
  if (!claim.token) return {status:claim.status!,id:claim.id,title:claim.title}

  // Stop waiting on revocation or manual edits. The transactional check below is authoritative.
  const invalidationController=new AbortController()
  const isReviewActive=()=>db.prepare(`SELECT 1 FROM title_reviews r JOIN inference_grant g ON g.token=r.token
    WHERE r.id=? AND r.state='running' AND r.expires>?`).get(reviewId,Date.now())
  const pollTimer=setInterval(()=>{
    try { if (!isReviewActive() || !isCurrent()) invalidationController.abort() }
    catch { invalidationController.abort() }
  },250)
  let outcome:Outcome
  const canSend=()=>!signal.aborted && !!isReviewActive() && !!isCurrent()
  try {
    outcome=await reviewer({id:reviewId,raw:rawFilename,revision,canSend},
      AbortSignal.any([signal,invalidationController.signal]))
  }
  catch { outcome={status:'backend'} }
  finally { clearInterval(pollTimer) }
  return atomic(db,()=>{
    // Only the still-authorized, unchanged review may publish its suggestion.
    if (!isReviewActive() || !isCurrent() || invalidationController.signal.aborted || signal.aborted) {
      db.prepare("UPDATE title_reviews SET state='cancelled' WHERE id=? AND state='running'").run(reviewId)
      return {status:signal.aborted?'cancelled':'stale'}
    }
    let status:string=outcome.status
    let suggestedTitle:string|undefined
    let suggestionCandidateId:string|null=null
    if (outcome.status==='ok') {
      const suggestedSpan=outcome.spans[0]
      if (!suggestedSpan) status='empty'
      else if (outcome.spans.length!==1 || fields.some(field=>field.kind!=='title' &&
        suggestedSpan.start<field.end && field.start<suggestedSpan.end) ||
        suggestedSpan.value.length>160 || suggestedSpan.value===rawFilename ||
        suggestedSpan.value!==rawFilename.slice(suggestedSpan.start,suggestedSpan.end)) status='conflict'
      else {
        // Store a separate suggestion. Automatic corrections also require independent provider evidence.
        suggestedTitle=suggestedSpan.value
        suggestionCandidateId=randomUUID()
        db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(
          suggestionCandidateId,item,localCandidate.evidence,'inference',null,null,suggestedTitle,null,null,
          JSON.stringify([bundle,runtime,policy,outcome.backend??'cpu',suggestedSpan.start,suggestedSpan.end]),revision)
      }
    }
    const countsAsFailure=['backend','protocol','unavailable','timeout','startup'].includes(status)
    db.prepare('UPDATE inference_grant SET failures=CASE WHEN ? THEN failures+1 ELSE 0 END')
      .run(Number(countsAsFailure))
    db.prepare('UPDATE title_reviews SET state=?,suggestion=? WHERE id=?')
      .run(status,suggestionCandidateId,reviewId)
    return {status,title:suggestedTitle,id:reviewId}
  })
}
