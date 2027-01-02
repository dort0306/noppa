import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {Library} from '../packages/core/index.ts'
import {networkFetch} from '../packages/core/network.cjs'

// Give two episodes the same previously selected ID but no cached original name.
async function fixture(provider:'tmdb'|'bangumi',live=false) {
  const dir=mkdtempSync(join(tmpdir(),'noppa-recheck-'))
  const root=join(dir,'media'),file=join(dir,'library.sqlite')
  mkdirSync(root)
  const base=provider==='tmdb'?'breaking.bad':'葬送のフリーレン'
  for (const n of ['01','02']) writeFileSync(join(root,base+' S01E'+n+'.mkv'),'')
  let lib=new Library(file)
  const source=String(lib.add(root).id)
  await lib.scan(source)
  const db=new DatabaseSync(file)
  const external=provider==='tmdb'?'tv:1396':'subject:400602'
  const insert=db.prepare("INSERT INTO presentations VALUES(?,?,?,?,'zh-CN',?,NULL,'',NULL,NULL,NULL,NULL)")
  for (const item of lib.items()) insert.run(item.id,item.id,provider,external,provider==='tmdb'?'绝命毒师':'葬送的芙莉莲')
  db.close()
  if (!live) lib.setTmdbToken('fixture')
  lib.authorize(source,provider,true)
  return {
    get lib(){return lib},source,
    run:(request:typeof fetch)=>lib.recheck(source,provider,new AbortController().signal,()=>{},request),
    restart(){lib.close();lib=new Library(file);if (!live) lib.setTmdbToken('fixture')},
    close(){lib.close();rmSync(dir,{recursive:true,force:true})}
  }
}

for (const provider of ['tmdb','bangumi'] as const) for (const live of [false,true]) {
  test((live?'live ':'')+provider+' recheck shares one direct lookup and persists aliases',{
    skip:live && !process.env.NOPPA_LIVE?.split(',').includes(provider)
  },async t=>{
    const f=await fixture(provider,live)
    t.after(f.close)
    const urls:string[]=[]
    const send:typeof fetch=async(url,options)=>{
      urls.push(String(url))
      if (live) return networkFetch(url,options)
      return Response.json(provider==='tmdb'?{id:1396,name:'绝命毒师',original_name:'Breaking Bad'}:
        {id:400602,name:'葬送のフリーレン',name_cn:'葬送的芙莉莲'})
    }
    const first=await f.run(send)
    t.diagnostic(JSON.stringify(first))
    assert.equal(first.matched,2)
    assert.equal(first.corrected,provider==='tmdb'?2:0)
    assert.equal(first.supplemented,1)
    assert.deepEqual(urls,[provider==='tmdb'?'https://api.themoviedb.org/3/tv/1396?language=zh-CN':
      'https://api.bgm.tv/v0/subjects/400602'])
    f.restart()
    const second=await f.run(send)
    assert.equal(second.matched,2)
    assert.equal(second.corrected,0)
    assert.equal(urls.length,1)
    assert.equal(f.lib.browse('review','',0).length,0)
  })
}

test('inconclusive detail goes to review, locked items are excluded and repeated checks stay cached',async t=>{
  const f=await fixture('tmdb')
  t.after(f.close)
  const id=String(f.lib.items()[0].id)
  f.lib.edit(id,0,'title','Manual')
  let calls=0
  const run=()=>f.run(async()=>{calls++;return Response.json({id:1396,name:'Another'})})
  assert.equal((await run()).review,1)
  assert.equal((await run()).skipped,1)
  assert.equal(calls,1)
  assert.equal(f.lib.detail(id).item.title,'Manual')
  assert.equal(f.lib.browse('review','',0).length,1)
})

test('a failed request does not publish a match or cache a failure for the next run',async t=>{
  const f=await fixture('tmdb')
  t.after(f.close)
  let calls=0
  const failed=await f.run(async()=>{calls++;return new Response(null,{status:503})})
  assert.equal(failed.failed,2)
  assert.equal(calls,3)
  assert.equal(f.lib.browse('review','',0).length,0)
  const ok=await f.run(async()=>Response.json({id:1396,name:'Breaking Bad'}))
  assert.equal(ok.corrected,2)
})

test('revocation during a direct lookup discards the late response',async t=>{
  const f=await fixture('tmdb')
  t.after(f.close)
  const result=await f.run(async()=>{
    f.lib.authorize(f.source,'tmdb',false)
    return Response.json({id:1396,name:'Breaking Bad'})
  })
  assert.equal(result.corrected,0)
  const again=await f.run(async()=>{throw Error('No grant')})
  assert.equal(again.review,2)
})

test('a cached movie name still needs a missing release year, and never accepts a different year',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'noppa-movie-check-'))
  const root=join(dir,'media')
  mkdirSync(root)
  for (const year of [2010,2011]) writeFileSync(join(root,'Inception ('+year+').mkv'),'')
  const file=join(dir,'library.sqlite')
  const lib=new Library(file)
  t.after(()=>{lib.close();rmSync(dir,{recursive:true,force:true})})
  const source=String(lib.add(root).id)
  await lib.scan(source)
  const db=new DatabaseSync(file)
  db.exec("INSERT INTO presentations SELECT id,id,'tmdb','movie:27205','zh-CN','Inception',NULL,'',NULL,NULL,NULL,NULL FROM items")
  db.close()
  lib.setTmdbToken('fixture')
  lib.authorize(source,'tmdb',true)
  let calls=0
  const run=()=>lib.recheck(source,'tmdb',new AbortController().signal,()=>{},async url=>{
    calls++
    assert.equal(String(url),'https://api.themoviedb.org/3/movie/27205?language=zh-CN')
    return Response.json({id:27205,title:'Inception',release_date:'2010-07-16'})
  })
  assert.equal((await run()).matched,1)
  assert.equal((await run()).review,1)
  assert.equal(calls,1)
  assert.equal(lib.browse('review','2011',0).length,1)
})
