import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Library } from '../packages/core/index.ts'
import { enhance } from '../packages/core/enhance.ts'
import { exchange, type Reviewer } from '../packages/core/inference.ts'
import { search } from '../packages/core/metadata.ts'
import { steps } from '../packages/core/schema.ts'

const raw='[🌙] Example - 01.mkv'
const good={status:'ok',spans:[{start:5,end:12,value:'Example'}]} as const
const names=[raw,'[🌙] Example - 02.mkv','[🌙] Other S02E01.mkv','Simple S01E01.mkv']

async function fixture(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'noppa-review-'))
  const root=join(dir,'media')
  mkdirSync(root)
  for (const name of names) writeFileSync(join(root,name),name)
  const path=join(dir,'db')
  const lib=new Library(path)
  const db=new DatabaseSync(path)
  t.after(()=>{ db.close(); lib.close(); rmSync(dir,{recursive:true,force:true}) })
  const source=String(lib.add(root).id)
  await lib.scan(source)
  // Synthetic media do not need ffmpeg; leave only the actual parse queue runnable.
  db.exec("UPDATE jobs SET state='failed' WHERE kind<>'parse'")
  await lib.worker()
  const ids=names.map(n=>String(lib.list().find(row=>row.path===n)!.id))
  return {lib,db,ids,source,path}
}

// Use a real pipe and verify that no catalog fields escape the process boundary.
function fake(mode:string):Reviewer {
  return (task,signal)=>exchange(spawn(process.execPath,['-e',`
    const mode=process.argv[1], bundle='e14-f-q4_k_m-1'
    console.log(JSON.stringify({v:1,type:'ready',backend:'cpu',runtime:'0.1.0',bundle:mode==='wrong'?'bad':bundle}))
    let input=''
    process.stdin.on('data',chunk=>input+=chunk)
    process.stdin.on('end',()=>{
      const q=JSON.parse(input)
      if(Object.keys(q).sort().join()!=='id,raw,revision,type,v' || q.type!=='review' || q.v!==1 ||
        q.raw!=='[🌙] Example - 01.mkv') process.exit(9)
      if(mode==='crash') process.exit(2)
      if(mode==='timeout') return setTimeout(()=>{},10000)
      if(mode==='encoding') return process.stdout.write(Buffer.from([255,10]))
      if(mode==='large') return console.log('x'.repeat(65537))
      if(mode==='json') return console.log('{')
      const msg={v:1,type:'result',id:q.id,revision:q.revision,bundle,entities:[{label:'TITLE',start:4,end:11}]}
      if(mode==='range') msg.entities[0].end=999
      if(mode==='overlap') msg.entities.push(msg.entities[0])
      if(mode==='stale') msg.revision++
      if(mode==='id') msg.id='other'
      if(mode==='long') return console.log(JSON.stringify({...msg,type:'error',code:'INPUT_TOO_LONG'}))
      console.log(JSON.stringify(msg))
      if(mode==='duplicate') console.log(JSON.stringify(msg))
    })
  `,mode],{windowsHide:true}),task,signal,5000,mode==='timeout'?100:3000)
}

test('v1 rejects malformed, repeated, stale and unbounded replies and reaps failed children',async()=>{
  const task={raw,id:'job',revision:7}
  const signal=new AbortController().signal
  assert.deepEqual(await fake('ok')(task,signal),good)
  assert.deepEqual(await fake('ok')({...task,canSend:()=>false},signal),{status:'cancelled'})
  for (const mode of ['wrong','encoding','large','json','range','overlap','stale','id','duplicate'])
    assert.deepEqual(await fake(mode)(task,signal),{status:'protocol'},mode)
  for (const [mode,status] of [['crash','backend'],['timeout','timeout'],['long','too-long']])
    assert.deepEqual(await fake(mode)(task,signal),{status})
})

test('AI01/07/08: review precedes search, cache survives local failure and grants are independent',async t=>{
  const {lib,db,source,ids:[item]}=await fixture(t)
  const original=lib.detail(item)
  const events:string[]=[]
  const reviewer:Reviewer=async(...args)=>{events.push('review'); return fake('ok')(...args)}
  const request:typeof fetch=async(_,options)=>{
    events.push('provider')
    assert.equal(JSON.parse(String(options?.body)).keyword,'Example')
    return Response.json({data:[{id:5,name:'Example'},{id:6,name:'Example'}]})
  }
  const lookup=(fn=reviewer)=>search(db,item,source,'bangumi','en-US','tv',request,false,undefined,fn)
  await assert.rejects(lookup(),/disabled/)
  assert.equal(events.length,0)
  lib.configureInference(true,1)
  lib.authorize(source,'bangumi',true)
  const hits=await lookup()
  assert.equal(hits.length,2)
  assert.deepEqual(events,['review','provider'])
  assert.equal(lib.review(item).filter(c=>c.provider==='inference').length,1)
  lib.authorize(source,'bangumi',false)
  assert.deepEqual(await lookup(),hits)
  lib.configureInference(true,1)
  assert.deepEqual(await lookup(async()=>{events.push('missing');return {status:'unavailable'}}),hits)
  assert.deepEqual(events,['review','provider','missing'])
  await assert.rejects(lib.search(item,source,'bangumi','ja-JP','tv',request),/disabled/)
  assert.deepEqual(lib.detail(item).item,original.item)
  assert.deepEqual(lib.detail(item).evidence,original.evidence)
})

test('AI02/05/09: budgets, low risk, duplicate leases, locks, revocation and cancellation',async t=>{
  const {lib,db,source,ids:[item,next,other,low],path}=await fixture(t)
  const run=(fn:Reviewer,signal?:AbortSignal)=>enhance(db,item,source,signal,fn)
  const ok:Reviewer=async()=>({...good,spans:[...good.spans]})
  lib.configureInference(true,1)
  assert.equal((await lib.enhance(low,source)).status,'low-risk')
  const pending=run(async(...args)=>{
    assert.equal((await run(ok)).status,'running')
    return ok(...args)
  })
  assert.equal((await pending).status,'ok')
  assert.equal((await lib.enhance(next,source)).status,'budget')
  assert.equal((await lib.enhance(other,source)).status,'budget')
  const reopened=new Library(path)
  try { assert.equal(reopened.inferenceStatus().remaining,0) } finally { reopened.close() }
  lib.configureInference(true,2)
  for (const target of [next,other]) await enhance(db,target,source,undefined,async()=>({status:'backend'}))
  assert.equal((await run(ok)).status,'paused')
  lib.configureInference(true,3)
  const abort=new AbortController()
  assert.equal((await run(async(...args)=>{abort.abort(); return ok(...args)},abort.signal)).status,'cancelled')
  assert.equal((await run(async(...args)=>{
    lib.configureInference(false)
    assert.equal(args[0].canSend?.(),false)
    return ok(...args)
  })).status,'stale')
  lib.configureInference(true,2)
  assert.equal((await run(async(...args)=>{lib.edit(item,0,'title','Manual');return ok(...args)})).status,'stale')
  assert.equal((await run(ok)).status,'ineligible')
  assert.equal(lib.detail(item).item.title,'Manual')
  assert.equal(lib.review(item).filter(c=>c.provider==='inference').length,1)
})

test('AI07: a group boundary conflict never drives a provider query',async t=>{
  const {db,lib,ids:[item],source}=await fixture(t)
  lib.configureInference(true,1)
  lib.authorize(source,'bangumi',true)
  await assert.rejects(search(db,item,source,'bangumi','en-US','tv',async()=>assert.fail(),false,
    undefined,async()=>({status:'ok',spans:[{start:1,end:3,value:'🌙'}]})),/review required/)
  assert.equal(lib.review(item).length,1)
})

test('an interrupted review migration reopens disabled',t=>{
  const dir=mkdtempSync(join(tmpdir(),'noppa-upgrade-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'db')
  const db=new DatabaseSync(file)
  db.exec(steps.slice(0,9).join('\n')+';PRAGMA user_version=9')
  db.exec('BEGIN IMMEDIATE;'+steps[9])
  db.close()
  const lib=new Library(file)
  try { assert.equal(lib.inferenceStatus().enabled,false) } finally { lib.close() }
})

test('AI06: signed offline import, verified UTF-16 evidence, damaged upgrade and fallback',
  {skip:!process.env.NOPPA_TEST_INFERENCE_ARCHIVE},async t=>{
    const {lib,source,ids:[item,next]}=await fixture(t)
    const before=lib.detail(item)
    const prior=process.env.NOPPA_INFERENCE_STORE
    t.after(()=>{if (prior===undefined) delete process.env.NOPPA_INFERENCE_STORE
      else process.env.NOPPA_INFERENCE_STORE=prior})
    const store=mkdtempSync(join(tmpdir(),'noppa-store-'))
    t.after(()=>rmSync(store,{recursive:true,force:true}))
    process.env.NOPPA_INFERENCE_STORE=store
    const install=()=>lib.installInference(process.env.NOPPA_TEST_INFERENCE_ARCHIVE!,new AbortController().signal)
    const slots=():string[]=>JSON.parse(readFileSync(join(store,'active.json'),'utf8'))
    assert.equal((await install()).status,'ready')
    const first=slots()[0]
    const start=performance.now()
    assert.equal((await lib.enhance(item,source)).status,'disabled')
    const disabled=performance.now()-start
    lib.configureInference(true,3)
    const begin=performance.now()
    const result=await lib.enhance(item,source)
    t.diagnostic(JSON.stringify({disabledMs:disabled,coldReviewMs:performance.now()-begin}))
    assert.equal(result.status,'ok')
    assert.equal(result.title,'Example')
    assert.deepEqual(JSON.parse(String(lib.review(item)[0].reason)).slice(-2),[5,12])
    assert.deepEqual(lib.detail(item).evidence,before.evidence)
    // Only damage disposable installations. Never change the archive or reference weights.
    assert.equal((await install()).status,'ready')
    assert.equal(slots()[1],first)
    writeFileSync(join(store,slots()[0],'manifest.sig'),Buffer.alloc(64))
    assert.equal((await lib.enhance(next,source)).status,'ok')
    assert.deepEqual(slots(),[first])
    writeFileSync(join(store,first,'head.bin'),Buffer.alloc(94300))
    lib.configureInference(true,1)
    const count=lib.review(next).length
    assert.equal((await lib.enhance(next,source)).status,'unavailable')
    assert.equal(lib.review(next).length,count)
  })

test('offline recheck uses the installed model only after a cached title mismatch',
  {skip:!process.env.NOPPA_TEST_INSTALLED_MODEL},async t=>{
    const {lib,db,source,ids:[item]}=await fixture(t)
    // Simulate an old truncated projection without changing the underlying raw evidence.
    db.prepare("UPDATE candidates SET title='ample' WHERE item=? AND provider='local'").run(item)
    db.prepare("UPDATE items SET title='ample' WHERE id=?").run(item)
    db.prepare("INSERT INTO presentations VALUES('old',?,'tmdb','tv:1','en-US','Example',NULL,'',NULL,NULL,NULL,NULL)").run(item)
    const run=()=>lib.recheck(source,'tmdb',new AbortController().signal,()=>{})
    assert.equal((await run()).review,1)
    assert.equal(lib.detail(item).item.title,'ample')
    lib.configureInference(true,2)
    const result=await run()
    assert.equal(result.corrected,1,JSON.stringify({result,review:db.prepare('SELECT state FROM title_reviews').all()}))
    assert.equal(lib.detail(item).item.title,'Example')
    assert.equal(lib.reviewState(item).reviews.length,0)
    assert.equal(lib.inferenceStatus().remaining,1)
    assert.equal((await run()).corrected,0)
    assert.equal(lib.inferenceStatus().remaining,1)
    lib.configureInference(false)
    assert.equal((await run()).review,0)
  })
