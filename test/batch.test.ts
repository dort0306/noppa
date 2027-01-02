import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {steps} from '../packages/core/schema.ts'
import {Library} from '../packages/core/index.ts'

async function fixture(t:TestContext,names:string[]) {
  const base=mkdtempSync(join(tmpdir(),'noppa-batch-'))
  const root=join(base,'media')
  mkdirSync(root)
  const file=join(base,'db')
  const lib=new Library(file)
  t.after(()=>{lib.close();rmSync(base,{recursive:true,force:true})})
  for (const name of names) writeFileSync(join(root,name+'.mkv'),'fixture')
  const source=String(lib.add(root).id)
  await lib.scan(source)
  lib.setTmdbToken('placeholder')
  return {lib,source,file}
}

test('batch matches exact episodes, folds presentation only and keeps review candidates',async t=>{
  const {lib,source}=await fixture(t,['Sample S01E01','Sample S01E02','Sample S01E03','Conflict S01E01','Other S01E01'])
  const locked=lib.browse('home','E03',0)[0]
  lib.edit(String(locked.id),0,'title','Manual')
  const mock:typeof fetch=async(url,options)=>{
    const target=new URL(String(url))
    assert.equal(new Headers(options?.headers).get('authorization'),'Bearer placeholder')
    const title=target.searchParams.get('query')
    if (title==='Conflict') return Response.json({results:[{id:11,name:title},{id:12,name:title}]})
    if (title==='Other') return Response.json({results:[]})
    assert.ok(title==='Sample' || target.pathname==='/3/tv/1')
    return Response.json(title?{results:[{id:1,name:'Sample'}]}:{id:1,name:'样例',original_name:'Sample',overview:'Story'})
  }
  const run=()=>lib.batch(source,'tmdb',new AbortController().signal,()=>{},mock)
  await assert.rejects(run())
  assert.throws(()=>lib.automatic(source,'tmdb',true))
  lib.authorize(source,'tmdb',true)
  assert.equal(lib.scrapeRules()[0].automatic,0)
  lib.automatic(source,'tmdb',true)
  assert.deepEqual(await run(),{processed:5,total:5,matched:2,review:2,failed:0,skipped:1})
  const rows=lib.browse('series','',0)
  assert.equal(rows.length,4)
  const show=rows.find(r=>r.title==='Sample')!
  assert.equal(show.episodeCount,2)
  assert.equal(lib.episodes(String(show.id)).length,2)
  assert.equal(lib.items().length,5)
  for (const item of lib.items()) {
    assert.equal(item.work,null)
    assert.equal(lib.history(String(item.id)),null)
  }
  const pending=lib.browse('review','',0)
  assert.equal(pending.length,2)
  const id=String(pending.find(r=>r.title==='Conflict')!.id)
  const held=lib.reviewState(id).reviews[0]
  assert.equal(held.candidates.length,2)
  lib.setLocalOnly(id,0,true)
  assert.equal(lib.browse('review','',0).length,1)
  assert.equal((await run()).skipped,4)
  assert.equal(lib.detail(String(locked.id)).item.title,'Manual')
  lib.authorize(source,'tmdb',false)
  lib.authorize(source,'tmdb',true)
  assert.equal(lib.scrapeRules()[0].automatic,0)
})

test('cancellation and revoked grants cannot apply late batch results',async t=>{
  const {lib,source}=await fixture(t,['Sample S01E01'])
  const id=String(lib.items()[0].id)
  lib.authorize(source,'tmdb',true)
  const abort=new AbortController()
  await lib.batch(source,'tmdb',abort.signal,()=>{},async()=>{
    abort.abort()
    return Response.json({results:[{id:1,name:'Sample'}]})
  })
  await assert.rejects(lib.batch(source,'tmdb',new AbortController().signal,()=>{},async()=>{
    lib.authorize(source,'tmdb',false)
    return Response.json({results:[]})
  }))
  assert.equal(lib.presentation(id).rows.length,0)
  assert.equal(lib.reviewState(id).reviews.length,0)
})

test('v12 interruption preserves existing grants without enabling automation',t=>{
  const base=mkdtempSync(join(tmpdir(),'noppa-rule-'))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const file=join(base,'db')
  const db=new DatabaseSync(file)
  db.exec(steps.slice(0,11).join('\n')+';PRAGMA user_version=11')
  db.exec("INSERT INTO sources VALUES('a','demo','online');INSERT INTO grants VALUES('a','bangumi','fixture',0)")
  db.exec('BEGIN IMMEDIATE;'+steps[11]+'PRAGMA user_version=12')
  db.close()
  const lib=new Library(file)
  try {assert.equal(lib.scrapeRules()[0].automatic,0)} finally {lib.close()}
})

test('new credentials release 401 pauses but never bypass provider rate limits',async t=>{
  const {lib,source}=await fixture(t,['Sample S01E01'])
  const item=String(lib.items()[0].id)
  lib.authorize(source,'tmdb',true)
  const lookup=(status:number)=>lib.lookup(item,source,'tmdb','zh-CN','tv','Sample',true,undefined,
    async()=>new Response(null,{status,headers:{'retry-after':'300'}}))
  await assert.rejects(lookup(401))
  assert.equal(lib.scrapeRules()[0].until_ms,Number.MAX_SAFE_INTEGER)
  lib.setTmdbToken('replacement')
  assert.equal(lib.scrapeRules()[0].until_ms,0)
  assert.equal(await lib.validateTmdbToken(async(url,options)=>{
    assert.equal(url,'https://api.themoviedb.org/3/authentication')
    assert.equal(new Headers(options?.headers).get('authorization'),'Bearer replacement')
    return Response.json({success:true})
  }),'valid')
  await assert.rejects(lookup(429))
  const until=Number(lib.scrapeRules()[0].until_ms)
  lib.setTmdbToken('another')
  assert.ok(until>Date.now())
  assert.equal(lib.scrapeRules()[0].until_ms,until)
})

test('locking another episode during download blocks an automatic work-wide update',async t=>{
  const {lib,source}=await fixture(t,['Sample S01E01','Sample S01E02'])
  const work=lib.createGroup('work','Sample')
  for (const item of lib.items()) lib.assign(String(item.id),0,work.id)
  const sibling=String(lib.items().find(row=>row.episode===2)!.id)
  lib.authorize(source,'bangumi',true)
  const result=await lib.batch(source,'bangumi',new AbortController().signal,()=>{},async url=>{
    if (String(url).includes('search')) return Response.json({data:[{name:'Sample',id:1},{name:'Unrelated',id:2}]})
    lib.edit(sibling,1,'title','Corrected')
    return Response.json({id:1,name:'Sample',summary:'Test'})
  })
  assert.equal(result.matched,0)
  assert.equal(lib.detail(sibling).item.title,'Corrected')
  assert.equal(lib.presentation(sibling).rows.length,0)
})

test('numeric title prefixes survive inference and rescan repairs old projections without overriding edits',async t=>{
  const title='16bit的感动 ANOTHER LAYER'
  const {lib,source,file}=await fixture(t,[title+' - 01'])
  const {worker}=await import('../packages/core/jobs.ts')
  const db=new DatabaseSync(file)
  try {
    await worker(db,undefined,source)
    const item=String(lib.items()[0].id)
    assert.equal(lib.detail(item).item.title,title)
    // Reproduce the old model projection while retaining its raw evidence.
    const parsed=JSON.parse(String(db.prepare('SELECT parsed FROM evidence').get()?.parsed))
    const field=parsed.fields.find((f:{kind:string})=>f.kind==='title')
    field.start=2
    field.value=title.slice(2)
    db.prepare('UPDATE evidence SET parsed=?').run(JSON.stringify(parsed))
    db.prepare('UPDATE candidates SET title=?').run(field.value)
    lib.edit(item,0,'title','Manual')
    await lib.scan(source)
    assert.equal(lib.detail(item).item.title,'Manual')
    lib.unlock(item,1,'title')
    assert.equal(lib.detail(item).item.title,title)
    const count=lib.review(item).length
    await lib.scan(source)
    assert.equal(lib.review(item).length,count)
  } finally {db.close()}
})

test('bulk review checks revisions atomically and retries only selected items on transient errors',async t=>{
  const {lib,source}=await fixture(t,['First S01E01','Second S01E01'])
  const rows=lib.browse('review','',0).map(r=>({id:String(r.id),revision:Number(r.revision)}))
  const signal=new AbortController().signal
  await assert.rejects(lib.processReview([rows[0],{...rows[1],revision:99}],signal))
  assert.equal(lib.reviewState(rows[0].id).localOnly,false)
  lib.authorize(source,'tmdb',true)
  let calls=0
  const result=await lib.processReview(rows.slice(0,1),signal,{source,provider:'tmdb'},async()=>{
    if (++calls===1) return new Response(null,{status:503})
    return Response.json({results:[]})
  })
  assert.equal(result.processed,1)
  assert.equal(calls,2)
  assert.equal(lib.browse('review','',0).find(r=>r.id===rows[0].id)?.issue,'未匹配')
  assert.equal(lib.reviewState(rows[1].id).reviews.length,0)
  await lib.processReview(rows,signal)
  assert.equal(lib.browse('review','',0).length,0)
})

test('retry-after resumes the queue and cancellation prevents a deferred request',async t=>{
  const {scheduler}=await import('../apps/desktop/scheduler.ts')
  const {lib,source}=await fixture(t,['Example S01E01'])
  lib.authorize(source,'tmdb',true)
  const run=lib.batch.bind(lib)
  let calls=0
  lib.batch=(s,p,signal,progress)=>run(s,p,signal,progress,async()=>{
    if (++calls===2) return Response.json({results:[]})
    return new Response(null,{status:429,headers:{'retry-after':'1'}})
  })
  const queue=scheduler(lib)
  const state=()=>queue.sources()[0].providers.find(p=>p.provider==='tmdb')?.state
  async function until(expected:string) {
    for (let i=0;i<150 && state()!==expected;i++) await new Promise(resolve=>setTimeout(resolve,20))
    assert.equal(state(),expected)
  }
  try {
    queue.start(source,'tmdb')
    await until('waiting')
    await until('complete')
    assert.equal(calls,2)
    queue.start(source,'tmdb')
    await until('waiting')
    queue.stop(source,'tmdb')
    await new Promise(resolve=>setTimeout(resolve,1050))
    assert.equal(state(),'cancelled')
    assert.equal(calls,3)
  } finally {await queue.shutdown()}
})

test('a unique provider alias groups offline siblings, conflicting IDs stay separate',async t=>{
  const {lib,file}=await fixture(t,['Example S01E01','Example S01E02','Example S01E03'])
  const [a,b,c]=lib.items()
  const db=new DatabaseSync(file)
  try {
    const insert=db.prepare("INSERT INTO presentations VALUES(?,?,'tmdb',?,'zh-CN','Example',NULL,'',NULL,NULL,NULL,NULL)")
    insert.run('one',a.id,'tv:1')
    assert.equal(lib.browse('series','',0)[0].episodeCount,3)
    insert.run('two',b.id,'tv:2')
    assert.equal(lib.browse('series','',0).length,3)
    assert.equal(lib.episodes(String(c.id)).length,1)
  } finally {db.close()}
})

test('automatic matching restores clipped names from provider aliases without exporting raw evidence',async t=>{
  const {lib,source}=await fixture(t,['breaking.bad S01E01'])
  lib.authorize(source,'tmdb',true)
  const hit={id:1,name:'绝命毒师',original_name:'Breaking Bad',first_air_date:'2008-01-20'}
  const sent:string[]=[]
  const result=await lib.batch(source,'tmdb',new AbortController().signal,()=>{},async url=>{
    const query=new URL(String(url)).searchParams.get('query')
    if (!query) return Response.json({...hit,seasons:[{season_number:1,episode_count:7}]})
    sent.push(query)
    return Response.json({results:[hit,{id:2,name:'Breaking Point'}]})
  })
  assert.equal(result.matched,1)
  assert.deepEqual(sent,['breaking'])
  const item=String(lib.items()[0].id)
  assert.equal(lib.detail(item).item.title,'Breaking Bad')
  assert.equal(lib.review(item).find(c=>c.provider==='local')?.title,'breaking')
  assert.equal(lib.detail(item).item.episode,1)
  assert.equal(lib.history(item),null)
  lib.edit(item,0,'title','Manual')
  await lib.scan(source)
  assert.equal(lib.detail(item).item.title,'Manual')
  lib.unlock(item,1,'title')
  assert.equal(lib.detail(item).item.title,'Breaking Bad')
})

test('conflicting detail or out-of-range episode blocks automatic publication',async t=>{
  const {lib,source}=await fixture(t,['Sample S01E09','Other S01E01'])
  lib.authorize(source,'tmdb',true)
  const state=await lib.batch(source,'tmdb',new AbortController().signal,()=>{},async url=>{
    const target=new URL(String(url))
    const name=target.searchParams.get('query')
    if (name) return Response.json({results:[{id:name==='Sample'?1:2,name},{id:3,name:'Unrelated'}]})
    return Response.json(target.pathname.endsWith('/1')?
      {id:1,name:'Sample',seasons:[{season_number:1,episode_count:8}]}:{id:2,name:'Another'})
  })
  assert.equal(state.review,2)
  assert.equal(state.failed,0)
  const rows=lib.browse('review','',0)
  assert.ok(rows.some(r=>r.issue==='季集超出 TMDB 收录范围'))
  assert.ok(rows.some(r=>r.issue==='详情片名与本地证据不符'))
  for (const row of rows) assert.equal(lib.presentation(String(row.id)).rows.length,0)
})

test('offline recheck uses source-scoped aliases, preserves manual choices and flags conflicts',async t=>{
  const {lib,file,source}=await fixture(t,['breaking.bad S01E01','Locked S01E02','Other S01E03','Skip S01E04'])
  const db=new DatabaseSync(file)
  try {
    const {worker}=await import('../packages/core/jobs.ts')
    await worker(db,undefined,source)
    const [a,b,c,d]=lib.items().sort((x,y)=>Number(x.episode)-Number(y.episode)).map(i=>String(i.id))
    const insert=db.prepare("INSERT INTO presentations VALUES(?,?,'tmdb',?,'zh-CN',?,NULL,'',NULL,NULL,NULL,NULL)")
    insert.run('a',a,'tv:1','绝命毒师')
    insert.run('b',b,'tv:2','Locked')
    insert.run('c',c,'tv:3','Different')
    insert.run('d',d,'tv:4','Skip')
    const cache=db.prepare('INSERT INTO search_cache VALUES(?,?,?)')
    cache.run(JSON.stringify([source,'tmdb','tv','zh-CN','breaking',null]),JSON.stringify([{id:1,original_name:'Breaking Bad'}]),1)
    cache.run(JSON.stringify(['elsewhere','tmdb','tv','zh-CN','Other',null]),JSON.stringify([{id:3,name:'Other'}]),1)
    lib.edit(b,0,'title','Manual')
    lib.setLocalOnly(d,0,true)
    const run=()=>lib.recheck(source,'tmdb',new AbortController().signal,()=>{})
    assert.deepEqual(await run(),{processed:4,total:4,matched:1,corrected:1,skipped:2,review:1,failed:0})
    assert.equal(lib.detail(a).item.title,'Breaking Bad')
    assert.equal(lib.detail(b).item.title,'Manual')
    assert.equal(lib.presentation(a).rows[0].title,'绝命毒师')
    assert.deepEqual(lib.browse('review','',0).map(r=>r.id),[c])
    assert.equal(lib.reviewState(c).reviews.length,1)
    assert.equal((await run()).corrected,0)
    assert.equal(lib.review(a).filter(c=>c.provider==='verified').length,1)
    assert.equal(lib.history(a),null)
    assert.equal(lib.scrapeRules().length,0)
    cache.run(JSON.stringify([source,'tmdb','tv','ja-JP','Other',null]),JSON.stringify([{id:3,name:'Other'}]),1)
    const result=await lib.processReview([{id:c,revision:0}],new AbortController().signal,
      {source,provider:'tmdb'},async()=>{throw Error('Unexpected provider request')})
    assert.equal(result.processed,1)
    assert.equal(lib.reviewState(c).reviews.length,0)
    const stop=new AbortController()
    const cancelled=await lib.recheck(source,'tmdb',stop.signal,progress=>{
      if (progress.processed===1) stop.abort()
    })
    assert.equal(cancelled.processed,1)
  } finally {db.close()}
})
