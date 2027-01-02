import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Library } from '../packages/core/index.ts'

test('gallery filters before pagination and uses persisted resume state',async t=>{
  const root=mkdtempSync(join(tmpdir(),'noppa-gallery-'))
  const dir=join(root,'media')
  mkdirSync(dir)
  const library=new Library(join(root,'test.sqlite'))
  t.after(()=>{ library.close(); rmSync(root,{recursive:true,force:true}) })
  for (let i=1;i<=51;i++) writeFileSync(join(dir,'Sample '+String.fromCharCode(0x4e00+i)+' S01E'+String(i).padStart(2,'0')+'.mkv'),'video')
  writeFileSync(join(dir,'Standalone.mkv'),'video')
  await library.scan(String(library.add(dir).id))
  assert.equal(library.browse('series','',48).length,3)
  assert.equal(library.browse('movies','',0).length,1)
  const rows=library.browse('home','s01e01',0)
  assert.equal(rows.length,1)
  const id=String(rows[0].id)
  const plan=library.plan(id)
  library.report(plan.session,1,'stopped',1234,plan.parts![0].binding)
  assert.equal(library.browse('continue','',0)[0]?.id,id)
  assert.equal(library.browse('home','',0)[0]?.id,id)
})

test('episode suggestions stay source-local and cannot override explicit work identity',async t=>{
  const root=mkdtempSync(join(tmpdir(),'noppa-episodes-'))
  const library=new Library(join(root,'test.sqlite'))
  t.after(()=>{ library.close(); rmSync(root,{recursive:true,force:true}) })
  for (const folder of ['a','b']) {
    const dir=join(root,folder)
    mkdirSync(dir)
    for (const ep of folder==='a'?['02','01']:['03']) writeFileSync(join(dir,'Sample S01E'+ep+'.mkv'),'video')
    await library.scan(String(library.add(dir).id))
  }
  const ids=library.items().sort((a,b)=>Number(a.episode)-Number(b.episode)).map(row=>String(row.id))
  const [first,second,third]=ids
  assert.deepEqual(library.episodes(first).map(row=>row.id),[first,second])
  assert.equal(library.detail(first).item.work,null)
  const work=library.createGroup('work','Series')
  library.edit(first,0,'season',2)
  library.edit(third,0,'season',1)
  library.assign(first,1,work.id)
  library.assign(third,1,work.id)
  assert.deepEqual(library.episodes(first).map(row=>row.id),[third,first])
  assert.deepEqual(library.episodes(second).map(row=>row.id),[second])
  for (const id of ids) assert.equal(library.history(id),null)
})

test('franchise search preserves member order, separate works and episode identities',async t=>{
  const root=mkdtempSync(join(tmpdir(),'noppa-series-'))
  const lib=new Library(join(root,'db'))
  t.after(()=>{lib.close();rmSync(root,{recursive:true,force:true})})
  for (const n of ['01','02']) writeFileSync(join(root,'Example S01E'+n+'.mkv'),'fixture')
  await lib.scan(String(lib.add(root).id))
  assert.equal(lib.browse('series','',0)[0].episodeCount,2)
  const ids=lib.items().map(i=>String(i.id))
  const works=ids.map((id,index)=>{
    const work=lib.createGroup('work','Part '+index)
    lib.assign(id,0,work.id)
    return work.id
  })
  lib.members(lib.createGroup('franchise','Chronicles').id,works.reverse())
  const [card]=lib.browse('series','Part 0',0)
  assert.equal(card.franchise,'Chronicles')
  assert.equal(card.episodeCount,2)
  assert.equal(card.id,ids[1])
  assert.deepEqual(lib.franchiseMembers(ids[0]).map(m=>m.work),works)
  assert.deepEqual(lib.episodes(ids[1]).map(e=>e.id),[ids[1]])
})
