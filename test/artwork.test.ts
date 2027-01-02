import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Library } from '../packages/core/index.ts'
import { steps } from '../packages/core/schema.ts'

test('interrupted artwork migration recovers on a disposable v10 catalog',t=>{
  const root=mkdtempSync(join(tmpdir(),'noppa-art-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const path=join(root,'db')
  const db=new DatabaseSync(path)
  db.exec(steps.slice(0,10).join('\n')+';PRAGMA user_version=10')
  db.exec("INSERT INTO items(id,title) VALUES('original','Example'); BEGIN IMMEDIATE;"+steps[10]+'PRAGMA user_version=11')
  db.close()
  const lib=new Library(path)
  try {
    assert.equal(lib.items()[0].title,'Example')
    assert.deepEqual(lib.presentation('original').rows,[])
  } finally {lib.close()}
})

test('selected artwork survives offline restart and never changes identity, locks or playback',async t=>{
  const root=mkdtempSync(join(tmpdir(),'noppa-art-'))
  const dir=join(root,'media')
  mkdirSync(dir)
  const path=join(root,'db')
  let library=new Library(path)
  const old=process.env.NOPPA_TMDB_TOKEN
  process.env.NOPPA_TMDB_TOKEN='fixture-only'
  t.after(()=>{
    if (old===undefined) delete process.env.NOPPA_TMDB_TOKEN
    else process.env.NOPPA_TMDB_TOKEN=old
    library.close()
    rmSync(root,{recursive:true,force:true})
  })
  for (const part of ['01','02','03']) writeFileSync(join(dir,'Show S01E'+part+'.mkv'),'test')
  const source=String(library.add(dir).id)
  await library.scan(source)
  const [item,next,other]=library.items().map(r=>String(r.id))
  const work=library.createGroup('work','Original')
  library.assign(item,0,work.id)
  library.assign(next,0,work.id)
  library.edit(item,1,'title','Manual')
  const plan=library.plan(item)
  library.report(plan.session,1,'stopped',1450,plan.parts![0].binding)
  const before=library.history(item)
  const calls:string[]=[]
  let poster='/portrait.jpg'
  const mock:typeof fetch=async(url,options)=>{
    const target=new URL(String(url))
    calls.push(target.pathname)
    if (target.hostname==='image.tmdb.org') {
      assert.equal(new Headers(options?.headers).has('authorization'),false)
      assert.equal(options?.redirect,'error')
      if (target.pathname.endsWith('broken.jpg')) return new Response('broken')
      return new Response(Uint8Array.from([255,216,255,217]))
    }
    assert.equal(target.hostname,'api.themoviedb.org')
    assert.equal(new Headers(options?.headers).get('authorization'),'Bearer fixture-only')
    if (target.pathname.includes('search')) return Response.json({results:[{id:1,name:'Show'},{id:2,name:'Other'}]})
    return Response.json({id:1,name:'Show',overview:'Story',poster_path:poster,backdrop_path:'/landscape.jpg',vote_average:8.1,vote_count:54})
  }
  const lookup=()=>library.lookup(item,source,'tmdb','zh-CN','tv','Show',false,undefined,mock)
  await assert.rejects(lookup())
  assert.equal(calls.length,0)
  library.authorize(source,'tmdb',true)
  const [candidate]=await lookup()
  assert.equal(library.presentation(item).poster,null)
  await library.scrape(item,candidate,2,'',mock)
  const data=library.presentation(item)
  assert.equal(data.rows[0].score,8.1)
  assert.ok(data.poster && data.backdrop)
  assert.deepEqual(library.presentation(next),data)
  assert.deepEqual(library.presentation(other).rows,[])
  assert.equal(library.browse('home','',0).find(row=>row.id===next)?.poster,data.poster)
  assert.equal(library.detail(item).item.title,'Manual')
  assert.deepEqual(library.history(item),before)
  await assert.rejects(library.scrape(item,candidate,2,'',mock),/Stale/)
  const previous=String(data.rows[0].id)
  // An image failure keeps this same object's previous artwork. Never fetch arbitrary origins.
  poster='/broken.jpg'
  assert.deepEqual((await library.scrape(item,candidate,2,previous,mock)).failed,['poster'])
  assert.equal(library.presentation(item).poster,data.poster)
  assert.equal(calls.filter(p=>p.endsWith('landscape.jpg')).length,1)
  const saved=library.presentation(item)
  const revoke:typeof fetch=async(url,options)=>{
    library.authorize(source,'tmdb',false)
    return mock(url,options)
  }
  await assert.rejects(library.scrape(item,candidate,2,String(saved.rows[0].id),revoke),/Stale/)
  library.close()
  library=new Library(path)
  assert.deepEqual(library.presentation(item),saved)
  assert.ok(library.artwork(String(saved.poster))?.bytes)
  const count=calls.length
  await lookup()
  assert.equal(calls.length,count)
})
