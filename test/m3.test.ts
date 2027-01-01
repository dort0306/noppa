import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { statSync, utimesSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

test('A19 preserved mtime replacement and verified recovery',async t=>{
  const {root,lib,source,id}=await fixture(t,['one.mkv'])
  const file=join(root,'one.mkv')
  const item=id('one.mkv')
  const asset=String(lib.detail(item).bindings[0].asset)
  const evidence=String(lib.detail(item).evidence[0].id)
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
  const lookup = (language:string,fn=request)=>lib.search(item,source,'bangumi',language,'tv',fn)
  await assert.rejects(lookup('zh-CN'),/disabled/)
  assert.equal(count,0)
  lib.authorize(source,'bangumi',true)
  const [candidate] = await lookup('zh-CN')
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
  const previous=process.env.NOPPA_TMDB_TOKEN
  try {
    process.env.NOPPA_TMDB_TOKEN='fixture'
    lib.authorize(source,'tmdb',true)
    const [tmdb] = await lib.search(item,source,'tmdb','en-US','tv',async url=>
      Response.json(String(url).includes('search')?{results:[hit]}:hit))
    assert.equal(lib.review(item).find(c=>c.id===tmdb)?.external,'tv:9')
    await assert.rejects(lib.search(item,source,'tmdb','en-US','tv',
      async ()=>new Response(null,{status:401})),/401/)
    await assert.rejects(lib.search(item,source,'tmdb','en-US','tv',request),/paused/)
  } finally {
    if (previous===undefined) delete process.env.NOPPA_TMDB_TOKEN
    else process.env.NOPPA_TMDB_TOKEN=previous
  }
})
