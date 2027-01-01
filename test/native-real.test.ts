import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Library } from '../packages/core/index.ts'
import { PlaybackController } from '../packages/core/controller.ts'
import { createNativeEngine } from '../apps/cli/native.ts'
import {
  CliPlay,
  fixture,
  historyViaCli,
  poll,
  processAlive,
  requireNativeReal,
  seedCheckpoint,
  waitForHistory,
  type HistoryRow,
  type RealFixture,
} from './real-helpers.ts'

const enabled = Boolean(process.env.NOPPA_NATIVE_REAL)

/** Fail clearly when the opt-in is enabled without its real dependencies. */
function acceptanceSeconds(): number {
  requireNativeReal()
  const seconds = Number(process.env.NOPPA_NATIVE_REAL)
  if (!Number.isFinite(seconds) || seconds < 300) {
    throw new Error('NOPPA_NATIVE_REAL must be at least 300 seconds for five-minute acceptance.')
  }
  return seconds
}

function startNative(
  f: RealFixture,
  item: string,
  label: string,
  extraEnv: NodeJS.ProcessEnv = {},
): CliPlay {
  const run = new CliPlay({
    temp: f.temp,
    db: f.db,
    item,
    engine: 'native',
    env: { ...f.env, ...extraEnv },
    label,
    headless: false,
  })
  f.runs.push(run)
  return run
}

function factMs(fact: { ms?: number } | undefined, label: string): number {
  assert.ok(fact && Number.isInteger(fact.ms), `${label} is missing integer milliseconds`)
  return fact.ms!
}

test('native CLI A11 plays 300 seconds, restarts and records resume errors', {
  skip: !enabled,
}, async t => {
  const seconds = acceptanceSeconds()
  const f = await fixture(t, seconds + 30)

  // A11 first session: real libmpv media clock reaches the target, then a real
  // console Ctrl+C asks the CLI controller to stop and persist the final fact.
  const first = startNative(f, f.long, 'a11-stop')
  const opened = await first.waitForObserved(event => event.event === 'open', 30000, 'native open')
  assert.equal(opened.engine, 'native')
  assert.equal(opened.resumeMs, 0)
  await first.waitForObserved(event => event.kind === 'started', 30000, 'native started')
  await first.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= seconds * 1000,
    (seconds + 120) * 1000,
    `native progress >= ${seconds}s`,
  )
  await first.sendCtrlC()
  const firstExit = await first.waitForExit(30000)
  assert.equal(firstExit.code, 0, firstExit.stderr)
  const stopped = first.observed().filter(event => event.kind === 'stopped').at(-1)
  const S = factMs(stopped, 'native stop clock')
  const printed = JSON.parse(firstExit.stdout) as HistoryRow
  const persisted = historyViaCli(f.env, f.long)
  assert.equal(persisted.state, 'stopped')
  assert.equal(persisted.watched, 0)
  assert.deepEqual(persisted, printed)
  const H = Number(persisted.position_ms)
  const stopError = Math.abs(S - H)
  assert.ok(stopError <= 1000, `native abs(S-H)=${stopError} exceeds 1000 ms`)
  console.log(
    `[A11 native] engine=native transport=jsonl S=${S} H=${H} abs(S-H)=${stopError}`,
  )

  // Fresh CLI and fresh host: the first valid media-clock sample after resume
  // is measured against the value returned by the independent history process.
  const second = startNative(f, f.long, 'a11-resume')
  const reopened = await second.waitForObserved(event => event.event === 'open', 30000, 'native reopen')
  assert.equal(reopened.engine, 'native')
  assert.equal(reopened.resumeMs, H)
  await second.waitForObserved(event => event.kind === 'started', 30000, 'native restart started')
  const firstSample = await second.waitForObserved(
    event => event.kind === 'progress', 30000, 'native first media sample',
  )
  const F = factMs(firstSample, 'native first sample')
  const resumeError = Math.abs(F - H)
  assert.ok(resumeError <= 1000, `native abs(F-H)=${resumeError} exceeds 1000 ms`)
  console.log(
    `[A11 native] resumeMs=${H} F=${F} abs(F-H)=${resumeError}`,
  )
  await second.sendCtrlC()
  const secondExit = await second.waitForExit(30000)
  assert.equal(secondExit.code, 0, secondExit.stderr)
  const after = historyViaCli(f.env, f.long)
  assert.equal(after.state, 'stopped')
  assert.equal(after.watched, 0)
})

test('native CLI A13 covers EOF, replay, window close, Ctrl+C, kill and load failure', {
  skip: !enabled,
}, async t => {
  acceptanceSeconds()
  const f = await fixture(t, 20)

  // Natural EOF is the only path that marks watched and clears the checkpoint.
  const eof = startNative(f, f.short, 'a13-eof')
  const eofExit = await eof.waitForExit(30000)
  assert.equal(eofExit.code, 0, eofExit.stderr)
  const eofHistory = historyViaCli(f.env, f.short)
  assert.equal(eofHistory.state, 'ended')
  assert.equal(eofHistory.watched, 1)
  assert.equal(Number(eofHistory.position_ms), 0)
  assert.deepEqual(JSON.parse(eofExit.stdout), eofHistory)
  console.log(`[A13 native] eof state=ended watched=1 position_ms=${eofHistory.position_ms}`)

  // Rewatching a watched item and stopping normally keeps watched set.
  const replay = startNative(f, f.short, 'a13-replay')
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
    `[A13 native] replay state=${replayHistory.state} watched=${replayHistory.watched} position_ms=${replayHistory.position_ms}`,
  )

  // Closing the real host window requests a stop and saves the final position.
  const closing = startNative(f, f.long, 'a13-close')
  await closing.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= 1500,
    30000, 'close progress',
  )
  await closing.closeWindow(await closing.findChild('native-lab.exe'))
  const closeExit = await closing.waitForExit(20000)
  assert.equal(closeExit.code, 0, closeExit.stderr)
  const closeHistory = historyViaCli(f.env, f.long)
  assert.equal(closeHistory.state, 'stopped')
  assert.equal(closeHistory.watched, 0)
  assert.ok(Number(closeHistory.position_ms) > 0)
  console.log(
    `[A13 native] window-close state=${closeHistory.state} watched=${closeHistory.watched} position_ms=${closeHistory.position_ms}`,
  )

  // A real console CTRL_C_EVENT reaches the Node CLI and stops the host.
  const ctrl = startNative(f, f.long, 'a13-ctrlc')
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
    `[A13 native] ctrl-c state=${ctrlHistory.state} watched=${ctrlHistory.watched} position_ms=${ctrlHistory.position_ms}`,
  )

  // Killing only this test's host keeps the last checkpoint and records error.
  const killed = startNative(f, f.long, 'a13-kill')
  await killed.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= 1500,
    30000, 'kill progress',
  )
  const hostPid = await killed.findChild('native-lab.exe')
  await killed.kill(hostPid)
  const killExit = await killed.waitForExit(20000)
  assert.equal(killExit.code, 1, killExit.stderr)
  const killHistory = historyViaCli(f.env, f.long)
  assert.equal(killHistory.state, 'error')
  assert.equal(killHistory.watched, 0)
  assert.ok(Number(killHistory.position_ms) > 0)
  assert.equal(processAlive(hostPid), false)
  console.log(
    `[A13 native] host-kill state=${killHistory.state} watched=${killHistory.watched} position_ms=${killHistory.position_ms} orphan=false`,
  )

  // A load failure before any valid sample retains the seeded checkpoint.
  seedCheckpoint(f.db, f.broken, 2500)
  const broken = startNative(f, f.broken, 'a13-load-failure')
  const brokenExit = await broken.waitForExit(30000)
  assert.equal(brokenExit.code, 1, brokenExit.stderr)
  const brokenHistory = historyViaCli(f.env, f.broken)
  assert.equal(brokenHistory.state, 'error')
  assert.equal(brokenHistory.watched, 0)
  assert.equal(Number(brokenHistory.position_ms), 2500)
  console.log(
    `[A13 native] load-failure state=${brokenHistory.state} watched=${brokenHistory.watched} position_ms=${brokenHistory.position_ms}`,
  )

  // Preflight failure happens before plan(): an existing session/history row
  // must remain exactly unchanged instead of being claimed by the new attempt.
  const beforePreflight = historyViaCli(f.env, f.long)
  const preflight = startNative(f, f.long, 'a13-preflight', {
    NOPPA_NATIVE_HOST: join(f.temp, 'missing-native-lab.exe'),
  })
  const preflightExit = await preflight.waitForExit(30000)
  assert.equal(preflightExit.code, 1, preflightExit.stderr)
  const afterPreflight = historyViaCli(f.env, f.long)
  assert.deepEqual(afterPreflight, beforePreflight)
  console.log(
    `[A13 native] preflight state=${afterPreflight.state} sessionUnchanged=true`,
  )
})

test('native real A13 direct controller stop saves the final position', {
  skip: !enabled,
}, async t => {
  acceptanceSeconds()
  const f = await fixture(t, 20)
  const library = new Library(f.db)
  const controller = new PlaybackController({ engine: createNativeEngine(), library })
  const playing = controller.open(f.long)
  // The public open promise may be rejected by cleanup; keep it observed.
  playing.catch(() => {})
  try {
    const progress = await poll(() => {
      const history = library.history(f.long)
      return history && history.state === 'progress' && Number(history.position_ms) >= 1500
        ? history : undefined
    }, 30000, 'native direct-stop progress')
    // This is the real controller.stop() path, distinct from a console Ctrl+C
    // or closing the window; the host must emit a normal stopped fact.
    controller.stop()
    await playing
    const final = library.history(f.long)!
    assert.equal(final.state, 'stopped')
    assert.equal(final.watched, 0)
    assert.ok(Number(final.position_ms) >= Number(progress.position_ms))
    assert.equal(controller.state, 'closed')
    console.log(
      `[A13 native] direct-stop state=${final.state} watched=${final.watched} position_ms=${final.position_ms}`,
    )
  } finally {
    await controller.dispose()
    library.close()
  }
})

test('native CLI A12 seeks back with real keys and rejects injected stale facts', {
  skip: !enabled,
}, async t => {
  acceptanceSeconds()
  const f = await fixture(t, 30)
  const run = startNative(f, f.long, 'a12')
  // Resolve the host before the media clock approaches 12 s so process lookup
  // latency does not move the first key press several seconds later.
  const hostPid = await run.findChild('native-lab.exe')
  await run.waitForObserved(event => event.kind === 'started', 30000, 'native A12 started')
  await run.waitForObserved(
    event => event.kind === 'progress' && Number(event.ms) >= 11000,
    30000, 'native progress near 12s',
  )

  // Two real LEFT key presses reach the Vue overlay: each asks libmpv to seek
  // backward five seconds, moving the media clock from about 12 s to about 2 s.
  const seekMark = run.observed().length
  await run.sendSeekKeys(hostPid, 'left', 2)
  const low = await run.waitForObservedAfter(
    seekMark,
    event => event.kind === 'progress' && Number(event.ms) < 6000,
    15000, 'native backward progress',
  )
  const before = await waitForHistory(
    f.env, f.long,
    history => Number(history.position_ms) > 0 && Number(history.position_ms) < 6000,
    8000,
  )
  const session = String(before.session)
  const coreSeq = Number(before.seq)
  console.log(
    `[A12 native] backwardMediaMs=${low.ms} committedMs=${before.position_ms} coreSeq=${coreSeq} layer=Library.report`,
  )

  // Inject duplicate, reordered and old-session facts at the Core persistence
  // boundary while the real CLI session is still live; none may change history.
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
    console.log(
      `[A12 native] injection duplicate=false reordered=false stale=false historyUnchanged=true`,
    )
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

  // Events after the terminal fact, including a duplicate sequence and an old
  // session, must be rejected without changing the durable stopped row.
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
      `[A12 native] post-terminal rejected=3 finalMs=${unchanged.position_ms} watched=${unchanged.watched}`,
    )
  } finally {
    finishedLibrary.close()
  }
})
