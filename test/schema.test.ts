import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Library } from '../packages/core/index.ts'
import { steps } from '../packages/core/schema.ts'

test('A18 interrupted upgrades preserve offline bindings, history and backups', t => {
  const root = mkdtempSync(join(tmpdir(),'migration-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const path = join(root,'old')
  const db = new DatabaseSync(path)
  db.exec(steps[0]+steps[1]+`
    PRAGMA user_version=2;
    INSERT INTO sources VALUES('s','root','offline');
    INSERT INTO items VALUES('i','show',1,'candidate');
    INSERT INTO assets VALUES('a',1,2),('b',3,4);
    INSERT INTO bindings(item,asset) VALUES('i','a'),('i','b');
    INSERT INTO locations VALUES('s','one.mkv','','a','available',NULL);
    INSERT INTO playback(item,asset,position_ms,session) VALUES('i','a',900,'old');
  `)
  db.prepare('VACUUM INTO ?').run(path+'.backup')
  db.close()
  // Abrupt process exit leaves SQLite, rather than a JS catch, responsible for rollback.
  for (const sql of [steps[2].split('UPDATE')[0], steps[2], steps[2]+'PRAGMA user_version=3']) {
    const child = spawnSync(process.execPath,['--input-type=module','-e',`
      import {DatabaseSync} from 'node:sqlite'
      new DatabaseSync(process.argv[1]).exec('BEGIN IMMEDIATE;'+process.argv[2])
      process.exit(17)
    `,path,sql])
    assert.equal(child.status,17)
    const check = new DatabaseSync(path)
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version,2)
    assert.equal(check.prepare('SELECT session FROM playback').get()?.session,'old')
    check.close()
  }
  for (const file of [path,path+'.backup']) {
    const lib = new Library(file)
    try {
      assert.equal(lib.items('s',1)[0].id,'i')
      assert.deepEqual(lib.detail('i').bindings.map(b=>b.asset).sort(),['a','b'])
      assert.equal(lib.list()[0].availability,'offline')
      assert.equal(lib.history('i')?.position_ms,900)
      assert.equal(lib.report('old',1,'ended',999),false)
    } finally { lib.close() }
  }
  // Interrupt the timeline backfill on a catalog that already has a manual title lock.
  const locked = new DatabaseSync(path+'.locked')
  locked.exec(steps.slice(0,6).join('\n')+`
    PRAGMA user_version=6;
    INSERT INTO items(id,title,revision) VALUES('i','Chosen',1);
    INSERT INTO locks VALUES('i','title','"Chosen"');
    INSERT INTO assets VALUES('a',1,2);
    INSERT INTO bindings(item,asset) VALUES('i','a');
    INSERT INTO playback(item,asset,position_ms,session) VALUES('i','a',700,'previous');
  `)
  locked.close()
  const child = spawnSync(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite'
    new DatabaseSync(process.argv[1]).exec('BEGIN IMMEDIATE;'+process.argv[2]+'PRAGMA user_version=7')
    process.exit(17)
  `,path+'.locked',steps[6]])
  assert.equal(child.status,17)
  const retry = new Library(path+'.locked')
  try {
    assert.equal(retry.detail('i').timelines[0].offset_ms,700)
    assert.equal(retry.detail('i').locks[0].value,'"Chosen"')
    assert.equal(retry.history('i')?.session,null)
  } finally { retry.close() }
  for (const version of [0,1,2,999]) {
    const foreign = new DatabaseSync(path+version)
    foreign.exec('CREATE TABLE items(dummy); PRAGMA user_version='+version)
    foreign.close()
    assert.throws(()=>new Library(path+version),/Unsupported/)
  }
})

