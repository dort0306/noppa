import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { statSync, utimesSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PlaybackController, type EngineEvent, type PlaybackEngine } from '../packages/core/controller.ts'
import { Library } from '../packages/core/index.ts'
import { parseFilename } from '../packages/core/recognition.ts'

async function fixture(t:TestContext,names:string[]) {
  const dir = mkdtempSync(join(tmpdir(),'noppa-m3-'))
  const root = join(dir,'media')
  mkdirSync(root)
  for (const name of names) writeFileSync(join(root,name),name)
  const file = join(dir,'test.sqlite')
  const lib = new Library(file)
  t.after(()=>{lib.close(); rmSync(dir,{recursive:true,force:true})})
  const source = String(lib.add(root).id)
  await lib.scan(source)
  const id = (name:string)=>String(lib.list().find(r=>r.path===name)!.id)
  return {lib,root,source,file,id}
}

test('CLI recovers an expired lease and rejects stale manual writes',async t=>{
  const {file,id,lib}=await fixture(t,['Title S02E03.mkv'])
  const item=id('Title S02E03.mkv')
  const cli=(command:string,input={})=>JSON.parse(execFileSync(process.execPath,
    ['apps/cli/main.ts',command,JSON.stringify(input)],
    {env:{...process.env,NOPPA_DB:file},encoding:'utf8',stdio:'pipe'}))
  const db=new DatabaseSync(file)
  db.exec("UPDATE jobs SET state='running',token='abandoned',due=1 WHERE kind='parse'")
  db.close()
  assert.equal(cli('worker').processed,3)
  assert.equal(cli('detail',{item}).item.season,2)
  const edit={item,revision:0,field:'title',value:'Override'}
  assert.equal(cli('edit',edit).revision,1)
  assert.throws(()=>cli('edit',edit),/Revision conflict/)
  assert.equal(lib.detail(item).item.title,'Override')
  assert.equal(cli('items',{limit:1}).length,1)
})

test('A09 explicit editions and verified copies keep independent anchors',async t=>{
  const {lib,root,id,source,file}=await fixture(t,['tv.mkv','bd.mkv','copy.mkv'])
  const item=id('tv.mkv'), bd=id('bd.mkv')
  const asset=String(lib.detail(bd).bindings[0].asset)
  writeFileSync(join(root,'copy.mkv'),'bd.mkv')
  await lib.scan(source)
  for (const entry of [bd,id('copy.mkv')]) await lib.verify(String(lib.detail(entry).evidence[0].id))
  lib.linkCopy(String(lib.detail(id('copy.mkv')).evidence[0].id),asset)
  const tv=String(lib.detail(item).timelines[0].id)
  const input={item,revision:0,label:'BD',parts:[{asset}],absorb:[{item:bd,revision:0}]}
  assert.deepEqual(lib.preview(input).conflicts,[])
  const axis=lib.arrange(input).timeline!
  assert.throws(()=>lib.arrange(input),/conflict/)
  assert.throws(()=>lib.plan(item),/ambiguous/)
  const plan=lib.plan(item,axis)
  lib.report(plan.session,1,'stopped',60000)
  rmSync(plan.path)
  await lib.scan(source)
  const other=new Library(file)
  try {
    assert.equal(other.detail(item).bindings.length,3)
    assert.equal(other.detail(item).timelines.length,2)
    assert.equal(other.plan(item,tv).resumeMs,0)
    assert.equal(other.plan(item,axis).resumeMs,60000)
    rmSync(other.plan(item,axis).path)
    await other.scan(source)
    assert.throws(()=>other.plan(item,axis),/unavailable/)
  } finally {other.close()}
})

test('A10 ranges, unknown totals, durable transitions and stale EOF',async t=>{
  const {lib,id}=await fixture(t,['A.mkv','B.mkv'])
  const item=id('A.mkv')
  const asset=String(lib.detail(item).bindings[0].asset)
  const b=String(lib.detail(id('B.mkv')).bindings[0].asset)
  const second=lib.arrange({title:'Second',label:'TV',parts:[{asset,startMs:1440000,endMs:2880000}]}).item!
  const episode=lib.plan(second)
  assert.equal(episode.resumeMs,1440000)
  lib.report(episode.session,1,'paused',300000)
  assert.equal(lib.plan(second).resumeMs,1740000)
  for (const endMs of [600000,null]) {
    const split=lib.arrange({title:'Split',label:'TV',parts:[{asset,endMs},{asset:b,startMs:5000}]}).item!
    const {parts,session}=lib.plan(split)
    if (endMs) assert.equal(lib.report(session,1,'ended',30000,parts[0].binding),false)
    assert.ok(lib.report(session,2,'ended',600000,parts[0].binding))
    assert.equal(lib.history(split)?.watched,0)
    assert.equal(lib.report(session,3,'ended',600000,parts[0].binding),false)
    const resumed=lib.plan(split)
    assert.equal(resumed.resumeMs,5000)
    lib.report(resumed.session,1,'paused',30000,parts[1].binding)
    assert.equal(lib.history(split)?.position_ms,endMs?630000:null)
    assert.equal(lib.plan(split).resumeMs,35000)
  }
  assert.throws(()=>lib.arrange({title:'Bad',label:'TV',parts:[{asset,startMs:10,endMs:1}]}),/range/)
})

test('Controller maps file positions and invalidates previous loads across seeks',async t=>{
  const {lib,id}=await fixture(t,['joined.mkv'])
  const asset=String(lib.detail(id('joined.mkv')).bindings[0].asset)
  const {item}=lib.arrange({title:'Split',label:'TV',parts:[
    {asset,startMs:1000,endMs:4000},{asset,startMs:5000,endMs:9000}]})
  const opens:number[]=[]
  const emit:((kind:EngineEvent['kind'],ms:number)=>void)[]=[]
  const makeEngine=():PlaybackEngine=>({
    open(req,send) {
      opens.push(req.resumeMs)
      let seq=0
      emit.push((kind,ms)=>send({session:req.session,seq:++seq,kind,ms}))
      send({session:req.session,kind:'started',seq:++seq})
    },
    seek(){},stop(){},dispose(){}
  })
  const controller=new PlaybackController({engine:makeEngine(),makeEngine,library:lib})
  const done=controller.open(item)
  const tick=()=>new Promise(resolve=>setImmediate(resolve))
  await tick()
  emit[0]('progress',2000)
  assert.equal(lib.history(item)?.position_ms,1000)
  emit[0]('ended',4000)
  assert.equal(lib.history(item)?.position_ms,3000)
  await tick()
  emit[0]('ended',4000)
  emit[1]('paused',5500)
  assert.equal(lib.history(item)?.position_ms,3500)
  controller.seek(200)
  await tick()
  assert.deepEqual(opens,[1000,5000,1200])
  emit[2]('progress',1500)
  emit[2]('stopped',1600)
  await done
  assert.equal(lib.history(item)?.watched,0)
  assert.equal(lib.plan(item).resumeMs,1600)
})

test('A19 preserved mtime replacement and verified recovery',async t=>{
  const {root,lib,source,id}=await fixture(t,['one.mkv'])
  const file=join(root,'one.mkv')
  const item=id('one.mkv')
  const asset=String(lib.detail(item).bindings[0].asset)
  const evidence=String(lib.detail(item).evidence[0].id)
  const aborted=new AbortController()
  aborted.abort()
  await assert.rejects(lib.verify(evidence,aborted.signal),/abort/i)
  assert.equal(lib.detail(item).evidence[0].digest,null)
  await lib.verify(evidence)
  lib.report(lib.plan(item).session,1,'paused',60000)
  const time=statSync(file).mtime
  writeFileSync(file,'two.mkv')
  utimesSync(file,time,time)
  const replacement=await lib.verify(evidence)
  assert.ok(replacement.replaced)
  assert.equal(lib.history(id('one.mkv')),null)
  assert.throws(()=>lib.linkCopy(replacement.evidence,asset),/Unverified/)
  assert.throws(()=>lib.plan(item))
  writeFileSync(join(root,'other.mkv'),'one.mkv')
  await lib.scan(source)
  const copy=String(lib.detail(id('other.mkv')).evidence[0].id)
  assert.equal((await lib.verify(copy)).copies[0].asset,asset)
  lib.linkCopy(copy,asset)
  assert.equal(lib.plan(item).resumeMs,60000)
  assert.equal(lib.items().length,2)
})

test('A14 failed thumbnail remains retryable and franchise order survives restart',async t=>{
  const {lib,file,id}=await fixture(t,['bad.mkv','bad2.mkv'])
  const a=lib.createGroup('work','A'), b=lib.createGroup('work','B')
  const f=lib.createGroup('franchise','Series')
  lib.assign(id('bad.mkv'),0,a.id)
  lib.assign(id('bad2.mkv'),0,b.id)
  lib.members(f.id,[b.id,a.id])
  assert.throws(()=>lib.members(f.id,[a.id,a.id]))
  await lib.worker()
  const reopened=new Library(file)
  try {
    const failed=reopened.jobs().find(j=>j.kind==='thumbnail' && j.state==='failed')!
    reopened.retry(Number(failed.id))
    assert.deepEqual(reopened.groups().franchises[0].members.map(m=>m.work),[b.id,a.id])
    reopened.members(f.id,[a.id])
    assert.equal(reopened.groups().works.length,2)
    assert.ok(reopened.plan(id('bad.mkv')))
  } finally {reopened.close()}
})

test('AI01 offline evidence round-trips and never splits a range',()=>{
  const parsed = parseFilename('[推しの子] 星🌟 / Star II - 01–02 [BD][CHS&JP][1080p][EB7E9CB6].mkv')
  for (const f of parsed.fields) assert.equal(parsed.raw.slice(f.start,f.end),f.value)
  assert.deepEqual(parsed.fields.filter(f=>f.kind==='title').map(f=>f.value),['星🌟','Star'])
  assert.equal(parsed.fields.find(f=>f.kind==='season')?.value,'II')
  assert.ok(parsed.warnings.includes('range-needs-boundaries'))
  assert.equal(parseFilename('劇場版 2.mkv').fields.some(f=>f.kind==='episode'),false)
  assert.equal(parseFilename('Show OVA Short Episode.mkv').fields.filter(f=>f.kind==='special').length,2)
})

test('A07 locks survive competing edits, rescan, retry and restart',async t=>{
  const {lib,source,file,id} = await fixture(t,['Show S01E02.mkv','Other.mkv'])
  const item = id('Show S01E02.mkv')
  const other = new Library(file)
  try {
    await other.worker()
    assert.throws(()=>lib.confirm(item,0,String(lib.review(id('Other.mkv'))[0].id)),/Wrong/)
    lib.edit(item,0,'title','Chosen')
    assert.throws(()=>other.edit(item,0,'title','Late'),/conflict 1/)
    lib.edit(item,1,'episode',7)
    await lib.scan(source)
    for (const j of lib.jobs()) lib.retry(Number(j.id))
    await lib.worker()
  } finally {other.close()}
  const reopened = new Library(file)
  try {
    assert.equal(reopened.detail(item).item.title,'Chosen')
    assert.equal(reopened.detail(item).item.episode,7)
    reopened.unlock(item,2,'title')
    assert.equal(reopened.detail(item).item.title,'Show')
    assert.equal(reopened.detail(item).item.episode,7)
  } finally {reopened.close()}
})

test('A08 grants, cached languages, rate limits and revocation',async t=>{
  const name = '[Group] Show S01E02.mkv'
  const {lib,source,id} = await fixture(t,[name])
  await lib.worker()
  const item = id(name)
  let count=0
  const hit = {id:9,name:'Show',name_cn:'标题'}
  const request:typeof fetch = async (_url,options)=>{
    count++
    if (options?.body) assert.equal(JSON.parse(String(options.body)).keyword,'Show')
    return Response.json(options?.body?{data:[hit]}:hit)
  }
  const lookup = (language:string,fn=request)=>lib.search(item,source,'bangumi',language,'tv',fn,true)
  await assert.rejects(lookup('zh-CN'),/disabled/)
  assert.equal(count,0)
  lib.authorize(source,'bangumi',true)
  const [candidate] = await lookup('zh-CN')
  const before=count
  assert.deepEqual(await lib.search(item,source,'bangumi','zh-CN','tv',request),[candidate])
  assert.equal(count,before)
  lib.confirm(item,0,candidate)
  await lookup('ja-JP')
  await lookup('en-US')
  await assert.rejects(lookup('en-US',async ()=>new Response(null,{status:429})),/429/)
  await assert.rejects(lookup('en-US'),/paused/)
  assert.equal(lib.localized(item,'zh-CN').title,'标题')
  assert.equal(lib.localized(item,'ja-JP').title,'Show')
  assert.equal(lib.localized(item,'en-US').title,'Show')
  lib.authorize(source,'bangumi',true)
  await assert.rejects(lookup('en-US',async ()=>{
    lib.authorize(source,'bangumi',false)
    return Response.json({data:[hit]})
  }),/expired/)
  assert.equal(lib.review(item).length,4)
  // A correction made after dispatch invalidates a delayed provider response.
  lib.authorize(source,'bangumi',true)
  await assert.rejects(lookup('en-US',async ()=>{
    lib.edit(item,1,'title','Manual')
    return Response.json({data:[hit,{...hit,id:10}]})
  }),/Stale metadata/)
  assert.equal(lib.localized(item,'zh-CN').title,'Manual')
  const previous=process.env.NOPPA_TMDB_TOKEN
  try {
    process.env.NOPPA_TMDB_TOKEN='fixture'
    lib.authorize(source,'tmdb',true)
    const [tmdb] = await lib.search(item,source,'tmdb','en-US','tv',async url=>
      Response.json(String(url).includes('search')?{results:[hit]}:hit))
    assert.equal(lib.review(item).find(c=>c.id===tmdb)?.external,'tv:9')
    await assert.rejects(lib.search(item,source,'tmdb','en-US','tv',
      async ()=>new Response(null,{status:401}),true),/401/)
    await assert.rejects(lib.search(item,source,'tmdb','en-US','tv',request,true),/paused/)
  } finally {
    if (previous===undefined) delete process.env.NOPPA_TMDB_TOKEN
    else process.env.NOPPA_TMDB_TOKEN=previous
  }
})
