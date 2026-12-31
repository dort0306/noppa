import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Library } from '../packages/core/index.ts'
import { play } from '../apps/cli/mpv.ts'

test('A11 and A13 real mpv', {skip: !process.env.NOPPA_REAL}, async t => {
  const dir = mkdtempSync(join(tmpdir(),'noppa-player-'))
  const db = join(dir,'catalog.sqlite')
  let lib = new Library(db)
  t.after(()=>{ lib.close(); rmSync(dir,{recursive:true,force:true}) })
  const seconds = Number(process.env.NOPPA_REAL)
  // Synthetic video keeps the test independent of private media and audio devices.
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=size=160x90:rate=10',
    '-t',String(seconds+6),'-g','10','-c:v','mpeg4',join(dir,'test.mp4')])
  await lib.scan(String(lib.add(dir).id))
  const item = String(lib.list()[0].id)
  async function run(mode: 'stop'|'kill'|'end') {
    const plan = lib.plan(item)
    let seq=0
    let pid=0
    let stop = ()=>{}
    let first: number | undefined
    await play(plan,(kind,ms)=>{
      lib.report(plan.session,++seq,kind,ms)
      if (kind!=='progress') return
      if (first===undefined) {
        first=ms
        console.log(mode,'resume',plan.resumeMs,'first',ms)
        assert.ok(Math.abs(ms-plan.resumeMs)<1000)
      }
      if (mode==='stop' && ms>=seconds*1000) stop()
      if (mode==='kill' && ms>=first+1000) process.kill(pid)
    },{headless:true,ready:(id,send)=>{pid=id;stop=()=>send('stop')}})
    assert.notEqual(first,undefined)
  }
  await run('stop')
  const saved=lib.history(item)!
  console.log('stopped',saved.position_ms)
  assert.equal(saved.state,'stopped')
  assert.equal(saved.watched,0)
  assert.ok(Number(saved.position_ms)>=seconds*1000)
  lib.close()
  lib=new Library(db)
  await assert.rejects(run('kill'),/disconnected/)
  assert.equal(lib.history(item)?.state,'error')
  assert.ok(Number(lib.history(item)?.position_ms)>Number(saved.position_ms))
  assert.equal(lib.history(item)?.watched,0)
  await run('end')
  assert.equal(lib.history(item)?.state,'ended')
  assert.equal(lib.history(item)?.watched,1)
  assert.equal(lib.history(item)?.position_ms,0)
  assert.equal(lib.list().length,1)
})


test('A12 real seeks with duplicate and stale reports', {skip: !process.env.NOPPA_REAL}, async t => {
  const dir = mkdtempSync(join(tmpdir(),'noppa-seek-'))
  const lib = new Library(join(dir,'catalog.sqlite'))
  t.after(()=>{ lib.close(); rmSync(dir,{recursive:true,force:true}) })
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=size=160x90:rate=10',
    '-t','20','-g','10','-c:v','mpeg4',join(dir,'seek.mp4')])
  await lib.scan(String(lib.add(dir).id))
  const item = String(lib.list()[0].id)
  const previous = lib.plan(item)
  const plan = lib.plan(item)
  let seq = 0
  let stage = 0
  let send: (...args: unknown[]) => void
  await play(plan,(kind,ms)=>{
    assert.equal(lib.report(plan.session,++seq,kind,ms),true)
    if (kind!=='progress') return
    // Use actual player timestamps, then inject reordered transport deliveries.
    console.log('seek sample',ms)
    if (stage===0) {
      stage++
      send('seek',12,'absolute+exact')
    } else if (stage===1 && ms>=12000) {
      stage++
      send('seek',2,'absolute+exact')
    } else if (stage===2 && ms<6000) {
      stage++
      assert.equal(lib.report(plan.session,seq,kind,ms),false)
      assert.equal(lib.report(plan.session,seq-1,'ended',15000),false)
      assert.equal(lib.report(previous.session,99,'ended',15000),false)
      assert.equal(lib.history(item)?.position_ms,ms)
      send('stop')
    }
  },{headless:true,ready:(_,command)=>{send=command}})
  assert.equal(stage,3)
  assert.equal(lib.history(item)?.watched,0)
  assert.equal(lib.history(item)?.state,'stopped')
})
