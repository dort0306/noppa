import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Library } from '../packages/core/index.ts'

// Explicit opt-in only. Never read NOPPA_DB or use a personal filename.
for (const provider of ['bangumi','tmdb'] as const) test('live search and cache '+provider,{
  skip:!process.env.NOPPA_LIVE?.split(',').includes(provider)
},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'noppa-provider-'))
  const root=join(dir,'media')
  mkdirSync(root)
  writeFileSync(join(root,'葬送のフリーレン - 01 [1080p].mkv'),'')
  const lib=new Library(join(dir,'library.db'))
  t.after(()=>{lib.close();rmSync(dir,{recursive:true,force:true})})
  const source=String(lib.add(root).id)
  await lib.scan(source)
  await lib.worker()
  const item=String(lib.items()[0].id)
  assert.equal(lib.review(item)[0].title,'葬送のフリーレン')
  assert.equal(JSON.parse(String(lib.detail(item).evidence[0].parsed)).version,'noppa-parser@0.1.0-rc.1/cpu')
  lib.authorize(source,provider,true)
  const ids=await lib.search(item,source,provider,'zh-CN')
  const candidate=lib.review(item).find(c=>ids.includes(String(c.id)) && /^(葬送的芙莉莲|葬送的芙莉蓮|葬送のフリーレン)$/.test(String(c.title)))
  assert.ok(candidate,'Missing expected public title')
  const applied=await lib.scrape(item,String(candidate.id),0,'')
  const profile=lib.presentation(item)
  t.diagnostic(provider+' poster='+!!profile.poster+' backdrop='+!!profile.backdrop+' overview='+String(profile.rows[0].overview || '').length+' score='+profile.rows[0].score)
  assert.deepEqual(applied.failed,[])
  assert.ok(profile.rows[0].overview && profile.rows[0].score)
  assert.ok(lib.artwork(String(profile.poster))?.bytes)
  if (provider==='tmdb') assert.ok(lib.artwork(String(profile.backdrop))?.bytes)
  lib.confirm(item,0,String(candidate.id))
  lib.authorize(source,provider,false)
  // Cache lookup must not need an active grant or repeat the live search.
  assert.deepEqual(await lib.search(item,source,provider,'zh-CN'),ids)
  assert.equal(lib.localized(item,'zh-CN').title,candidate.title)
  assert.equal(lib.history(item),null)
  t.diagnostic(provider+' '+candidate.external+' '+candidate.title+' results='+ids.length)
})
