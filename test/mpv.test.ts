import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Library } from '../packages/core/index.ts'
import { play } from '../apps/cli/mpv.ts'
import {
  CliPlay,
  fixture,
  historyViaCli,
  processAlive,
  requireExternalMpv,
  runCli,
  seedCheckpoint,
  waitForHistory,
  type HistoryRow,
  type RealFixture,
} from './real-helpers.ts'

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

function externalRealEnv(): NodeJS.ProcessEnv {
  const mpv = requireExternalMpv(process.env)
  const seconds = Number(process.env.NOPPA_REAL)
  if (!Number.isFinite(seconds) || seconds < 300) {
    throw new Error('NOPPA_REAL must be at least 300 seconds for five-minute CLI acceptance.')
  }
  return { ...process.env, NOPPA_MPV: mpv }
}

/**
 * Start independent CLI playback for the external engine. The returned process
 * owns its new console so acceptance can send a real console Ctrl+C later.
 */
function startExternal(
  f: RealFixture,
  item: string,
  label: string,
  env: NodeJS.ProcessEnv,
  headless: boolean,
): CliPlay {
  const run = new CliPlay({
    temp: f.temp,
    db: f.db,
    item,
    engine: 'mpv',
    env,
    label,
    headless,
  })
  f.runs.push(run)
  return run
}

test('CLI external mpv A11 plays 300 seconds, restarts and records resume errors', {
  skip: !process.env.NOPPA_REAL,
}, async t => {
  const env = externalRealEnv()
  const seconds = Number(process.env.NOPPA_REAL)
  const f = await fixture(t, seconds + 30, { NOPPA_MPV: String(env.NOPPA_MPV) })

  // The external engine reports actual mpv time-pos samples; stop only after
  // the media clock itself reaches the requested five-minute target.
  const first = startExternal(f, f.long, 'a11-stop', env, true)
  const opened = await first.waitForObserved(event => event.event === 'open', 30000, 'mpv open')
  assert.equal(opened.engine, 'mpv')
  assert.equal(opened.resumeMs, 0)
  await first.waitForObserved(event => event.kind === 'started', 30000, 'mpv started')
  await first.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= seconds * 1000,
    (seconds + 120) * 1000,
    `mpv progress >= ${seconds}s`,
  )
  await first.sendCtrlC()
  const firstExit = await first.waitForExit(30000)
  assert.equal(firstExit.code, 0, firstExit.stderr)
  const stopped = first.observed().filter(event => event.kind === 'stopped').at(-1)
  assert.ok(stopped && Number.isInteger(stopped.ms), 'mpv stop clock is missing')
  const S = stopped!.ms!
  const printed = JSON.parse(firstExit.stdout) as HistoryRow
  const persisted = historyViaCli(f.env, f.long)
  assert.equal(persisted.state, 'stopped')
  assert.equal(persisted.watched, 0)
  assert.deepEqual(persisted, printed)
  const H = Number(persisted.position_ms)
  const stopError = Math.abs(S - H)
  assert.ok(stopError <= 1000, `mpv abs(S-H)=${stopError} exceeds 1000 ms`)
  console.log(`[A11 mpv] engine=mpv transport=json-ipc S=${S} H=${H} abs(S-H)=${stopError}`)

  // A fresh CLI process and fresh mpv process resume from the independent
  // history value; the first media-clock sample is F.
  const second = startExternal(f, f.long, 'a11-resume', env, true)
  const reopened = await second.waitForObserved(event => event.event === 'open', 30000, 'mpv reopen')
  assert.equal(reopened.engine, 'mpv')
  assert.equal(reopened.resumeMs, H)
  await second.waitForObserved(event => event.kind === 'started', 30000, 'mpv restart started')
  const firstSample = await second.waitForObserved(
    event => event.kind === 'progress', 30000, 'mpv first media sample',
  )
  assert.ok(Number.isInteger(firstSample.ms), 'mpv first sample is missing')
  const F = firstSample.ms!
  const resumeError = Math.abs(F - H)
  assert.ok(resumeError <= 1000, `mpv abs(F-H)=${resumeError} exceeds 1000 ms`)
  console.log(`[A11 mpv] resumeMs=${H} F=${F} abs(F-H)=${resumeError}`)
  await second.sendCtrlC()
  const secondExit = await second.waitForExit(30000)
  assert.equal(secondExit.code, 0, secondExit.stderr)
  const after = historyViaCli(f.env, f.long)
  assert.equal(after.state, 'stopped')
  assert.equal(after.watched, 0)
})

test('CLI external mpv A13 covers EOF, replay, window close, Ctrl+C, kill and load failure', {
  skip: !process.env.NOPPA_REAL,
}, async t => {
  const env = externalRealEnv()
  const f = await fixture(t, 20, { NOPPA_MPV: String(env.NOPPA_MPV) })

  // Natural EOF marks watched and clears the checkpoint; independent history
  // and the final play stdout agree.
  const eof = startExternal(f, f.short, 'a13-eof', env, true)
  const eofExit = await eof.waitForExit(30000)
  assert.equal(eofExit.code, 0, eofExit.stderr)
  const eofHistory = historyViaCli(f.env, f.short)
  assert.equal(eofHistory.state, 'ended')
  assert.equal(eofHistory.watched, 1)
  assert.equal(Number(eofHistory.position_ms), 0)
  assert.deepEqual(JSON.parse(eofExit.stdout), eofHistory)
  console.log(`[A13 mpv] eof state=ended watched=1 position_ms=${eofHistory.position_ms}`)

  // Replaying a watched item and stopping normally must not clear watched.
  const replay = startExternal(f, f.short, 'a13-replay', env, true)
  await replay.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= 500,
    15000, 'replay progress',
  )
  await replay.sendCtrlC()
  const replayExit = await replay.waitForExit(30000)
  assert.equal(replayExit.code, 0, replayExit.stderr)
  const replayHistory = historyViaCli(f.env, f.short)
  assert.equal(replayHistory.watched, 1)
  assert.equal(replayHistory.state, 'stopped')
  assert.ok(Number(replayHistory.position_ms) > 0)
  console.log(
    `[A13 mpv] replay state=${replayHistory.state} watched=${replayHistory.watched} position_ms=${replayHistory.position_ms}`,
  )

  // Closing the real mpv window must be a normal stop, not a crash.
  const closing = startExternal(f, f.long, 'a13-close', env, false)
  await closing.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= 1500,
    30000, 'close progress',
  )
  await closing.closeWindow(await closing.findChild('mpv.exe'))
  const closeExit = await closing.waitForExit(20000)
  assert.equal(closeExit.code, 0, closeExit.stderr)
  const closeHistory = historyViaCli(f.env, f.long)
  assert.equal(closeHistory.state, 'stopped')
  assert.equal(closeHistory.watched, 0)
  assert.ok(Number(closeHistory.position_ms) > 0)
  console.log(
    `[A13 mpv] window-close state=${closeHistory.state} watched=${closeHistory.watched} position_ms=${closeHistory.position_ms}`,
  )

  // Real console Ctrl+C delivered to the CLI process stops mpv normally.
  const ctrl = startExternal(f, f.long, 'a13-ctrlc', env, true)
  await ctrl.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= 1500,
    30000, 'ctrlc progress',
  )
  await ctrl.sendCtrlC()
  const ctrlExit = await ctrl.waitForExit(20000)
  assert.equal(ctrlExit.code, 0, ctrlExit.stderr)
  const ctrlHistory = historyViaCli(f.env, f.long)
  assert.equal(ctrlHistory.state, 'stopped')
  assert.equal(ctrlHistory.watched, 0)
  console.log(
    `[A13 mpv] ctrl-c state=${ctrlHistory.state} watched=${ctrlHistory.watched} position_ms=${ctrlHistory.position_ms}`,
  )

  // Killing only this test's mpv keeps the last checkpoint and records error.
  const killed = startExternal(f, f.long, 'a13-kill', env, true)
  await killed.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= 1500,
    30000, 'kill progress',
  )
  const mpvPid = await killed.findChild('mpv.exe')
  await killed.kill(mpvPid)
  const killExit = await killed.waitForExit(20000)
  assert.equal(killExit.code, 1, killExit.stderr)
  const killHistory = historyViaCli(f.env, f.long)
  assert.equal(killHistory.state, 'error')
  assert.equal(killHistory.watched, 0)
  assert.ok(Number(killHistory.position_ms) > 0)
  assert.equal(processAlive(mpvPid), false)
  console.log(
    `[A13 mpv] player-kill state=${killHistory.state} watched=${killHistory.watched} position_ms=${killHistory.position_ms} orphan=false`,
  )

  // A load failure with no valid sample retains the existing checkpoint.
  seedCheckpoint(f.db, f.broken, 2500)
  const broken = startExternal(f, f.broken, 'a13-load-failure', env, true)
  const brokenExit = await broken.waitForExit(30000)
  assert.equal(brokenExit.code, 1, brokenExit.stderr)
  const brokenHistory = historyViaCli(f.env, f.broken)
  assert.equal(brokenHistory.state, 'error')
  assert.equal(brokenHistory.watched, 0)
  assert.equal(Number(brokenHistory.position_ms), 2500)
  console.log(
    `[A13 mpv] load-failure state=${brokenHistory.state} watched=${brokenHistory.watched} position_ms=${brokenHistory.position_ms}`,
  )

  // Preflight failure occurs before plan(); the existing session/history is
  // byte-for-byte equivalent after the failed invocation.
  const beforePreflight = historyViaCli(f.env, f.long)
  const preflight = runCli(['play', f.long], {
    ...f.env, NOPPA_MPV: join(f.temp, 'missing-mpv.exe'),
  })
  assert.notEqual(preflight.status, 0)
  const afterPreflight = historyViaCli(f.env, f.long)
  assert.deepEqual(afterPreflight, beforePreflight)
  console.log(`[A13 mpv] preflight state=${afterPreflight.state} sessionUnchanged=true`)
})

test('CLI external mpv A12 seeks back with real keys and rejects injected stale facts', {
  skip: !process.env.NOPPA_REAL,
}, async t => {
  const env = externalRealEnv()
  const f = await fixture(t, 30, { NOPPA_MPV: String(env.NOPPA_MPV) })
  const run = startExternal(f, f.long, 'a12', env, false)
  // Resolve mpv before the media clock approaches 12 s so process lookup
  // latency does not move the first key press several seconds later.
  const mpvPid = await run.findChild('mpv.exe')
  await run.waitForObserved(event => event.kind === 'started', 30000, 'mpv A12 started')
  await run.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= 11000,
    30000, 'mpv progress near 12s',
  )

  // Real LEFT keys in the mpv window request two five-second backward seeks.
  const seekMark = run.observed().length
  await run.sendSeekKeys(mpvPid, 'left', 2)
  const low = await run.waitForObservedAfter(
    seekMark,
    event => event.kind === 'progress' && Number(event.ms) < 6000,
    15000, 'mpv backward progress',
  )
  const before = await waitForHistory(
    f.env, f.long,
    history => Number(history.position_ms) > 0 && Number(history.position_ms) < 6000,
    8000,
  )
  const session = String(before.session)
  const coreSeq = Number(before.seq)
  console.log(
    `[A12 mpv] backwardMediaMs=${low.ms} committedMs=${before.position_ms} coreSeq=${coreSeq} layer=Library.report`,
  )

  // Inject duplicate, reordered and old-session facts at Core while the real
  // CLI process is live; all must be rejected without history side effects.
  const liveLibrary = new Library(f.db)
  try {
    const duplicate = liveLibrary.report(session, coreSeq, 'progress', 9000)
    const reordered = liveLibrary.report(session, coreSeq - 1, 'progress', 11000)
    const stale = liveLibrary.report('stale-session', coreSeq + 100, 'ended', 15000)
    const unchanged = liveLibrary.history(f.long)!
    assert.equal(duplicate, false)
    assert.equal(reordered, false)
    assert.equal(stale, false)
    assert.equal(unchanged.position_ms, before.position_ms)
    assert.equal(unchanged.watched, 0)
    assert.equal(unchanged.state, before.state)
    console.log('[A12 mpv] injection duplicate=false reordered=false stale=false historyUnchanged=true')
  } finally {
    liveLibrary.close()
  }

  await run.sendCtrlC()
  const exited = await run.waitForExit(30000)
  assert.equal(exited.code, 0, exited.stderr)
  const stopped = historyViaCli(f.env, f.long)
  assert.equal(stopped.state, 'stopped')
  assert.equal(stopped.watched, 0)
  assert.ok(Number(stopped.position_ms) > 0 && Number(stopped.position_ms) < 6000)

  // Events after the terminal fact must not replace the stopped checkpoint.
  const finishedLibrary = new Library(f.db)
  try {
    const lateEnded = finishedLibrary.report(session, coreSeq + 50, 'ended', 15000)
    const lateProgress = finishedLibrary.report(session, coreSeq + 51, 'progress', 9000)
    const lateStale = finishedLibrary.report('stale-session', coreSeq + 100, 'ended', 15000)
    const unchanged = finishedLibrary.history(f.long)!
    assert.equal(lateEnded, false)
    assert.equal(lateProgress, false)
    assert.equal(lateStale, false)
    assert.equal(unchanged.state, 'stopped')
    assert.equal(unchanged.watched, 0)
    assert.equal(unchanged.position_ms, stopped.position_ms)
    console.log(
      `[A12 mpv] post-terminal rejected=3 finalMs=${unchanged.position_ms} watched=${unchanged.watched}`,
    )
  } finally {
    finishedLibrary.close()
  }
})
