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
  for (let i=1;i<=51;i++) writeFileSync(join(dir,'Sample S01E'+String(i).padStart(2,'0')+'.mkv'),'video')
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
