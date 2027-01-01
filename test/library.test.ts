import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync, statSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Library } from '../packages/core/index.ts'
import { readDirectory } from '../packages/core/source.ts'

function fixture(t: TestContext) {
  // Canonicalize the temp path to match Core even when Windows supplies a short path.
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(),'noppa-')))
  const root = join(temp,'video')
  const db = join(temp,'library.sqlite')
  const folder = join(root,'动画')
  mkdirSync(folder,{recursive:true})
  // The scanner only reads names and metadata, so text fixtures suffice for these cases.
  writeFileSync(join(root,'Film (2024).mp4'),'movie')
  writeFileSync(join(folder,'[Fans] Example - 03.mkv'),'anime')
  writeFileSync(join(folder,'opaque.MKV'),'unknown')
  writeFileSync(join(folder,'opaque.ass'),'subtitle')
  const library = new Library(db)
  t.after(() => { library.close(); rmSync(temp,{recursive:true,force:true}) })
  // Start a fresh process per command to rule out state shared through memory.
  function cli(...args: string[]) {
    const result = spawnSync(process.execPath,['apps/cli/main.ts',...args],{
      encoding:'utf8', env:{...process.env,NOPPA_DB:db}
    })
    assert.equal(result.status,0,result.stderr)
    return JSON.parse(result.stdout)
  }
  // Compare paths, modification times, and bytes to catch accidental writes and moves.
  function snapshot() {
    return readdirSync(root,{recursive:true,encoding:'utf8'}).sort().map(path => {
      const file = join(root,path)
      const info = statSync(file)
      return [path,info.mtimeMs,info.isFile() && readFileSync(file)]
    })
  }
  return {root,folder,library,cli,snapshot}
}

test('A01 offline CLI adds, scans and lists movies and anime', t => {
  const {cli,root} = fixture(t)
  const {id} = cli('add',root)
  assert.equal(cli('add',root).id,id)
  assert.equal(cli('sources').length,1)
  assert.equal(cli('scan',id).state,'complete')
  const rows = cli('list',id)
  assert.equal(rows.length,3)
  assert.equal(rows.find((r: any) => r.title==='Example').episode,3)
  assert.ok(rows.some((r: any) => r.path==='Film (2024).mp4'))
})

test('A02 unknown names survive, subtitles stay out', async t => {
  const {library,root} = fixture(t)
  await library.scan(String(library.add(root).id))
  const rows = library.list()
  assert.ok(rows.some(r => r.title==='opaque.MKV' && r.recognition==='unknown'))
  assert.ok(!rows.some(r => String(r.path).endsWith('.ass')))
})

test('A03 separate processes see committed rows and progress mid-scan', async t => {
  const {library,root,cli} = fixture(t)
  const id = String(library.add(root).id)
  let observed = false
  const result = await library.scan(id,{read:async path => {
    // Pause before reading the child. Another process must already see the root commit.
    if (path!==root) {
      const status = cli('status')
      observed = status.state==='running' && status.directories===1 &&
        cli('list').length===1 && cli('status',status.id).videos===1
    }
    return readDirectory(path)
  }})
  assert.equal(result.state,'complete')
  assert.ok(observed)
})

test('A04 two scans and process restarts preserve IDs and originals', t => {
  const {cli,root,snapshot} = fixture(t)
  const before = snapshot()
  const {id} = cli('add',root)
  cli('scan',id)
  const first = cli('list')
  assert.equal(first.length,3)
  cli('scan',id)
  assert.deepEqual(cli('list'),first)
  assert.deepEqual(snapshot(),before)
})

test('A05 disconnected and restored source preserves its catalog', async t => {
  const {library,root} = fixture(t)
  const id = String(library.add(root).id)
  await library.scan(id)
  const before = library.list()
  // Move the root aside to simulate disconnection without touching a real mount.
  renameSync(root,root+'-away')
  assert.equal((await library.scan(id)).state,'offline')
  assert.equal(library.list().length,3)
  assert.ok(library.list().every(r => r.availability==='offline'))
  renameSync(root+'-away',root)
  await library.scan(id)
  assert.deepEqual(library.list(),before)
})

test('A06 injected permission failure and cancellation retain uncovered rows', async t => {
  const {library,root,folder} = fixture(t)
  const id = String(library.add(root).id)
  await library.scan(id)
  const before = library.list()
  // Inject EACCES because filesystem permissions vary with platform and account privileges.
  const partial = await library.scan(id,{read:async path => {
    if (path===folder) throw Object.assign(Error(),{code:'EACCES'})
    return readDirectory(path)
  }})
  assert.equal(partial.state,'partial')
  assert.deepEqual({...partial.coverage[1]},{path:'动画',result:'EACCES'})
  assert.equal(library.list().filter(r => r.availability==='unavailable').length,2)
  // Restore access before testing cancellation so the two failures remain independent.
  await library.scan(id)
  const controller = new AbortController()
  const cancelled = await library.scan(id,{signal:controller.signal,read:async path => {
    if (path===folder) controller.abort()
    return readDirectory(path)
  }})
  assert.equal(cancelled.state,'cancelled')
  assert.equal(cancelled.directories,1)
  assert.deepEqual(library.list(),before)
})


test('Missing subtree is retained and restored with stable IDs', async t => {
  const {library,root,folder} = fixture(t)
  const id = String(library.add(root).id)
  await library.scan(id)
  const before = library.list()
  // Move only the child outside the source. Its readable parent can confirm absence.
  const moved = join(root,'..','moved')
  renameSync(folder,moved)
  await library.scan(id)
  assert.equal(library.list().filter(r => r.availability==='missing').length,2)
  renameSync(moved,folder)
  await library.scan(id)
  assert.deepEqual(library.list(),before)
})

test('A12 event ownership, replay and crash checkpoints', async t => {
  const {library,root} = fixture(t)
  await library.scan(String(library.add(root).id))
  const id = String(library.list()[0].id)
  const first = library.plan(id)
  assert.ok(library.report(first.session,1,'progress',12000))
  assert.ok(library.report(first.session,2,'paused',2000))
  assert.ok(!library.report(first.session,2,'ended',12000))
  const second = library.plan(id)
  assert.equal(second.resumeMs,2000)
  assert.ok(!library.report(first.session,3,'ended',15000))
  assert.ok(library.report(second.session,1,'error',9000))
  assert.ok(!library.report(second.session,2,'ended',9000))
  const third = library.plan(id)
  assert.equal(third.resumeMs,2000)
  assert.ok(library.report(third.session,1,'ended',15000))
  // Rewatch from the beginning without clearing the watched flag.
  assert.equal(library.plan(id).resumeMs,0)
  assert.equal(library.history(id)?.watched,1)
})

test('M1 catalog survives interrupted DDL and upgrades with stable IDs', async t => {
  const {library,root} = fixture(t)
  await library.scan(String(library.add(root).id))
  const rows = library.list()
  // Use a disposable copy so the simulated interruption cannot affect the fixture.
  const file = join(root,'..','migration.sqlite')
  const source = new DatabaseSync(join(root,'..','library.sqlite'))
  source.prepare('VACUUM INTO ?').run(file)
  source.close()
  const copy = new DatabaseSync(file)
  // Construct a genuine v1 schema even as new catalog versions add tables.
  const { steps } = await import('../packages/core/schema.ts')
  copy.close()
  const legacy = new DatabaseSync(file+'.v1')
  legacy.exec(steps[0]+'PRAGMA user_version=1')
  legacy.prepare('ATTACH ? AS current').run(file)
  for (const table of ['sources','scans','coverage','items','assets','bindings','folders','locations']) {
    const names = legacy.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name).join(',')
    legacy.exec('INSERT INTO '+table+' SELECT '+names+' FROM current.'+table)
  }
  legacy.exec('BEGIN IMMEDIATE; CREATE TABLE playback(dummy); PRAGMA user_version=2')
  legacy.close()
  const recovered = new DatabaseSync(file+'.v1')
  assert.equal(recovered.prepare('PRAGMA user_version').get()?.user_version,1)
  recovered.close()
  const upgraded = new Library(file+'.v1')
  try {
    assert.deepEqual(upgraded.list(),rows)
    assert.equal(upgraded.plan(String(rows[0].id)).resumeMs,0)
  } finally { upgraded.close() }
})
