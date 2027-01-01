import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { Library } from '../packages/core/index.ts'
import {
  PlaybackController,
  type EngineEvent,
  type EngineOpenRequest,
  type PlaybackEngine,
} from '../packages/core/controller.ts'
import type { EventKind } from '../packages/core/playback.ts'
import { createNativeEngine } from '../apps/cli/native.ts'

const fakeHost = fileURLToPath(new URL('./fake-native-host.ts', import.meta.url))
const repoRoot = fileURLToPath(new URL('..', import.meta.url))

type ReportCall = { session: string; seq: number; kind: EventKind; ms: number }

function tracked(library: Library) {
  const calls: ReportCall[] = []
  let planCalls = 0
  return {
    calls,
    planCalls: () => planCalls,
    library: {
      plan(item: string) {
        planCalls++
        return library.plan(item)
      },
      report(session: string, seq: number, kind: EventKind, ms: number) {
        calls.push({ session, seq, kind, ms })
        return library.report(session, seq, kind, ms)
      },
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw Error('condition timed out')
    await wait(10)
  }
}

async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(Error(label)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function activeTimeouts(): number {
  return process.getActiveResourcesInfo().filter(name => name === 'Timeout').length
}

async function processGone(pid: number, timeoutMs = 1500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await wait(20)
  }
  return false
}

/** Build an isolated catalog and disposable media fixture for one test. */
async function base(t: TestContext) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'noppa-native-')))
  const root = join(temp, 'media')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'Episode 01.mkv'), 'video')
  const library = new Library(join(temp, 'library.sqlite'))
  const raws: PlaybackEngine[] = []
  t.after(async () => {
    for (const raw of raws) {
      try { await raw.dispose() } catch { /* cleanup must not mask test failures */ }
    }
    library.close()
    rmSync(temp, { recursive: true, force: true })
  })
  await library.scan(String(library.add(root).id))
  const item = String(library.list()[0].id)
  return {
    temp,
    library,
    item,
    addRaw(raw: PlaybackEngine) { raws.push(raw) },
  }
}

let logCounter = 0

/** Wrap the native adapter so tests can count controller-owned disposal calls. */
function engineFor(
  ctx: Awaited<ReturnType<typeof base>>,
  scenario: string,
  options: {
    handshakeTimeoutMs?: number
    ackTimeoutMs?: number
    exitTimeoutMs?: number
    stopTerminalMs?: number
  } = {},
) {
  const logPath = join(ctx.temp, `fake-${scenario}-${++logCounter}.log`)
  const raw = createNativeEngine({
    command: process.execPath,
    args: [fakeHost],
    env: { ...process.env, NOPPA_FAKE_SCENARIO: scenario, NOPPA_FAKE_LOG: logPath },
    handshakeTimeoutMs: 800,
    ackTimeoutMs: 500,
    exitTimeoutMs: 400,
    ...options,
  })
  ctx.addRaw(raw)
  const events: EngineEvent[] = []
  let disposes = 0
  const engine: PlaybackEngine = {
    check: () => raw.check!(),
    open: (request: EngineOpenRequest, onEvent: (event: EngineEvent) => void) =>
      raw.open(request, event => {
        events.push(event)
        onEvent(event)
      }),
    seek: (ms: number) => raw.seek(ms),
    stop: () => raw.stop(),
    dispose: () => {
      disposes++
      return raw.dispose()
    },
  }
  return { engine, events, disposes: () => disposes, logPath, raw }
}

test('CLI play parser rejects unknown, extra, duplicate and missing options', async t => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'noppa-cli-args-')))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const db = join(temp, 'library.sqlite')
  const invalid = [
    ['play', 'item', '--engine', 'bogus'],
    ['play', 'item', '--engine', 'native', '--engine', 'native'],
    ['play', 'item', '--engine'],
    ['play', 'item', '--engine', 'native', 'extra'],
    ['play', '--engine', 'native'],
    ['play', 'item', '--unknown'],
    ['history', 'item', 'extra'],
  ]
  for (const args of invalid) {
    const result = spawnSync(process.execPath, ['apps/cli/main.ts', ...args], {
      cwd: repoRoot,
      env: { ...process.env, NOPPA_DB: db },
      encoding: 'utf8',
    })
    assert.notEqual(result.status, 0, args.join(' '))
    assert.match(result.stderr, /Usage:/)
    assert.equal(existsSync(db), false)
  }
})

test('native open/seek/stop carry request IDs and stop commits the final fact', async t => {
  const ctx = await base(t)
  const lib = tracked(ctx.library)
  const sigintBefore = process.listenerCount('SIGINT')
  const timeoutsBefore = activeTimeouts()
  const { engine, events, disposes, logPath } = engineFor(ctx, 'normal', {
    stopTerminalMs: 5000,
  })
  const controller = new PlaybackController({
    engine, library: lib.library, progressIntervalMs: 0,
  })
  const playing = controller.open(ctx.item)
  await waitFor(() => events.some(event => event.kind === 'progress'))
  controller.seek(5000)
  await waitFor(() => lib.calls.some(call => call.kind === 'progress' && call.ms === 5000))
  controller.stop()
  controller.stop()
  await playing
  const history = ctx.library.history(ctx.item)
  assert.equal(history?.state, 'stopped')
  assert.equal(history?.watched, 0)
  assert.equal(history?.position_ms, 5200)
  assert.equal(disposes(), 1)
  assert.equal(controller.state, 'closed')
  assert.deepEqual(events.map(event => [event.kind, event.seq]),
    [['started', 1], ['progress', 2], ['progress', 3], ['stopped', 4]])
  const log = readFileSync(logPath, 'utf8')
  assert.match(log, /recv open r1/)
  assert.match(log, /recv seek r2/)
  assert.match(log, /recv stop r3/)
  assert.equal((log.match(/recv stop /g) ?? []).length, 1)
  assert.equal(process.listenerCount('SIGINT'), sigintBefore)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(activeTimeouts() <= timeoutsBefore, 'stop timer remained active')
})

test('native adapter reassembles split UTF-8 and coalesced protocol lines', async t => {
  const ctx = await base(t)
  const { engine, events, disposes, raw, logPath } = engineFor(ctx, 'split-coalesce')
  await engine.check!()
  await engine.open({
    session: '会话-1', path: '合成/片.mkv', resumeMs: 12000,
  }, () => {})
  await waitFor(() => events.some(event => event.kind === 'progress'))
  assert.equal(events[0].kind, 'started')
  assert.equal(events[0].session, '会话-1')
  assert.equal(events[0].seq, 1)
  assert.equal(events[0].ms, 12000)
  assert.equal(events[1].kind, 'progress')
  assert.equal(events[1].seq, 2)
  assert.equal(events[1].ms, 12100)
  engine.stop()
  await waitFor(() => events.some(event => event.kind === 'stopped'))
  await engine.dispose()
  assert.equal(disposes(), 1)
  const pid = Number(readFileSync(logPath, 'utf8').match(/start (\d+)/)![1])
  assert.equal(await processGone(pid), true)
  await raw.dispose()
})

test('malformed, overlong and truncated protocol lines finish as errors without fake positions', async t => {
  const cases = [
    ['invalid-json', /invalid JSON/],
    ['overlong', /line too long/],
    ['truncated', /truncated line/],
  ] as const
  for (const [scenario, expected] of cases) {
    const ctx = await base(t)
    const seed = ctx.library.plan(ctx.item)
    assert.equal(ctx.library.report(seed.session, 1, 'progress', 7000), true)
    assert.equal(ctx.library.report(seed.session, 2, 'stopped', 7000), true)
    const lib = tracked(ctx.library)
    const { engine, disposes } = engineFor(ctx, scenario)
    const controller = new PlaybackController({
      engine, library: lib.library, progressIntervalMs: 0,
    })
    await assert.rejects(controller.open(ctx.item), expected)
    const history = ctx.library.history(ctx.item)
    assert.equal(history?.state, 'error')
    assert.equal(history?.watched, 0)
    assert.equal(history?.position_ms, 7000)
    assert.deepEqual(lib.calls.map(call => [call.kind, call.ms]), [['error', 7000]])
    assert.equal(disposes(), 1)
  }
})

test('wrong IDs, stale loads and duplicate acknowledgements are dropped', async t => {
  for (const scenario of ['wrong-id', 'duplicate-ack', 'stale-load'] as const) {
    const ctx = await base(t)
    const lib = tracked(ctx.library)
    const { engine, events, disposes } = engineFor(ctx, scenario)
    const controller = new PlaybackController({
      engine, library: lib.library, progressIntervalMs: 0,
    })
    const playing = controller.open(ctx.item)
    await waitFor(() => events.some(event => event.kind === 'progress'))
    controller.stop()
    await playing
    const history = ctx.library.history(ctx.item)
    assert.equal(history?.state, 'stopped', scenario)
    assert.equal(history?.watched, 0, scenario)
    assert.equal(history?.position_ms, 300, scenario)
    assert.equal(disposes(), 1, scenario)
    assert.deepEqual(events.map(event => event.seq), [1, 2, 3], scenario)
    assert.deepEqual(events.map(event => event.kind), ['started', 'progress', 'stopped'], scenario)
  }
})

test('handshake timeout and exit before ready reject before plan and release once', async t => {
  for (const [scenario, expected] of [
    ['handshake-timeout', /handshake timed out/],
    ['exit-before-ready', /before ready/],
  ] as const) {
    const ctx = await base(t)
    const lib = tracked(ctx.library)
    const { engine, disposes, logPath } = engineFor(ctx, scenario, {
      // Only the hang scenario needs a short timeout; the early-exit process
      // still needs enough startup time under a loaded parallel test runner.
      handshakeTimeoutMs: scenario === 'handshake-timeout' ? 1000 : 5000,
    })
    const controller = new PlaybackController({
      engine, library: lib.library, progressIntervalMs: 0,
    })
    await assert.rejects(controller.open(ctx.item), expected)
    assert.equal(lib.planCalls(), 0)
    assert.equal(ctx.library.history(ctx.item), null)
    assert.equal(disposes(), 1)
    assert.equal(controller.state, 'closed')
    await waitFor(() => existsSync(logPath))
    const log = readFileSync(logPath, 'utf8')
    const pid = Number(log.match(/start (\d+)/)![1])
    assert.equal(await processGone(pid), true, scenario)
  }
})

test('host exit without terminal fact maps to error and keeps checkpoint', async t => {
  const ctx = await base(t)
  const lib = tracked(ctx.library)
  const { engine, events, disposes } = engineFor(ctx, 'exit-after-open')
  const controller = new PlaybackController({
    engine, library: lib.library, progressIntervalMs: 0,
  })
  await assert.rejects(controller.open(ctx.item), /without terminal/)
  const history = ctx.library.history(ctx.item)
  assert.equal(history?.state, 'error')
  assert.equal(history?.watched, 0)
  assert.equal(history?.position_ms, 500)
  assert.equal(disposes(), 1)
  assert.deepEqual(events.map(event => event.kind), ['started', 'progress', 'error'])
})

test('end followed by immediate process exit still records stopped', async t => {
  const ctx = await base(t)
  const lib = tracked(ctx.library)
  const { engine, events, disposes } = engineFor(ctx, 'close-race')
  const controller = new PlaybackController({
    engine, library: lib.library, progressIntervalMs: 0,
  })
  await controller.open(ctx.item)
  const history = ctx.library.history(ctx.item)
  assert.equal(history?.state, 'stopped')
  assert.equal(history?.watched, 0)
  assert.equal(history?.position_ms, 300)
  assert.equal(disposes(), 1)
  assert.deepEqual(events.map(event => event.kind), ['started', 'progress', 'stopped'])
})

test('pause and resume facts preserve order and only end marks ended', async t => {
  const ctx = await base(t)
  const lib = tracked(ctx.library)
  const { engine, events, disposes } = engineFor(ctx, 'pause-resume')
  const controller = new PlaybackController({
    engine, library: lib.library, progressIntervalMs: 100000,
  })
  await controller.open(ctx.item)
  assert.deepEqual(lib.calls.map(call => [call.kind, call.ms]), [
    ['progress', 100], ['paused', 300], ['stopped', 650],
  ])
  assert.equal(ctx.library.history(ctx.item)?.state, 'stopped')
  assert.equal(ctx.library.history(ctx.item)?.watched, 0)
  assert.equal(disposes(), 1)
  assert.deepEqual(events.map(event => event.kind),
    ['started', 'progress', 'paused', 'started', 'progress', 'stopped'])
})

test('normal media EOF marks watched and resets the checkpoint', async t => {
  const ctx = await base(t)
  const lib = tracked(ctx.library)
  const { engine, events, disposes } = engineFor(ctx, 'eof')
  const controller = new PlaybackController({
    engine, library: lib.library, progressIntervalMs: 0,
  })
  await controller.open(ctx.item)
  const history = ctx.library.history(ctx.item)
  assert.equal(history?.state, 'ended')
  assert.equal(history?.watched, 1)
  assert.equal(history?.position_ms, 0)
  assert.equal(disposes(), 1)
  assert.deepEqual(events.map(event => event.kind), ['started', 'progress', 'ended'])
})

test('explicit dispose ends the host on parent EOF without extra history', async t => {
  const ctx = await base(t)
  const lib = tracked(ctx.library)
  const { engine, events, disposes, logPath } = engineFor(ctx, 'normal')
  const controller = new PlaybackController({
    engine, library: lib.library, progressIntervalMs: 0,
  })
  const playing = controller.open(ctx.item)
  await waitFor(() => lib.calls.some(call => call.kind === 'progress'))
  const rejected = assert.rejects(playing, /disposed/)
  await controller.dispose()
  await rejected
  assert.equal(disposes(), 1)
  assert.equal(ctx.library.history(ctx.item)?.state, 'progress')
  assert.equal(ctx.library.history(ctx.item)?.position_ms, 100)
  assert.equal(events.some(event => event.kind === 'stopped'), false)
  const log = readFileSync(logPath, 'utf8')
  const pid = Number(log.match(/start (\d+)/)![1])
  assert.equal(await processGone(pid), true)
})

test('stop ack without terminal times out once and preserves checkpoint and watched state', async t => {
  const ctx = await base(t)
  const seed = ctx.library.plan(ctx.item)
  assert.equal(ctx.library.report(seed.session, 1, 'progress', 5000), true)
  assert.equal(ctx.library.report(seed.session, 2, 'ended', 5000), true)
  assert.equal(ctx.library.history(ctx.item)?.watched, 1)
  const lib = tracked(ctx.library)
  const { engine, events, disposes, logPath } = engineFor(ctx, 'stop-ack-only', {
    stopTerminalMs: 120,
    ackTimeoutMs: 500,
    exitTimeoutMs: 200,
  })
  const controller = new PlaybackController({
    engine, library: lib.library, progressIntervalMs: 0,
  })
  const playing = controller.open(ctx.item)
  await waitFor(() => events.some(event => event.kind === 'progress'))
  controller.stop()
  await assert.rejects(
    within(playing, 1000, 'stop did not settle after ack-only host'),
    /stop timed out/,
  )
  const history = ctx.library.history(ctx.item)
  assert.equal(history?.state, 'error')
  assert.equal(history?.watched, 1)
  assert.equal(history?.position_ms, 222)
  assert.deepEqual(lib.calls.map(call => [call.kind, call.ms]), [
    ['progress', 222], ['error', 222],
  ])
  assert.deepEqual(events.map(event => event.kind), ['started', 'progress', 'error'])
  assert.equal(disposes(), 1)
  assert.equal(controller.state, 'closed')
  const pid = Number(readFileSync(logPath, 'utf8').match(/start (\d+)/)![1])
  assert.equal(await processGone(pid), true)
})

test('late terminal after parent stop timeout is ignored', async t => {
  const ctx = await base(t)
  const lib = tracked(ctx.library)
  const { engine, events, disposes, logPath } = engineFor(ctx, 'late-stop-end', {
    stopTerminalMs: 100,
    ackTimeoutMs: 500,
    exitTimeoutMs: 500,
  })
  const controller = new PlaybackController({
    engine, library: lib.library, progressIntervalMs: 0,
  })
  const playing = controller.open(ctx.item)
  await waitFor(() => events.some(event => event.kind === 'progress'))
  controller.stop()
  await assert.rejects(within(playing, 1000, 'stop did not time out'), /stop timed out/)
  // Give the delayed host terminal fact time to arrive and be discarded.
  await wait(350)
  const history = ctx.library.history(ctx.item)
  assert.equal(history?.state, 'error')
  assert.equal(history?.watched, 0)
  assert.equal(history?.position_ms, 222)
  assert.deepEqual(lib.calls.map(call => [call.kind, call.ms]), [
    ['progress', 222], ['error', 222],
  ])
  assert.deepEqual(events.map(event => event.kind), ['started', 'progress', 'error'])
  assert.equal(disposes(), 1)
  const pid = Number(readFileSync(logPath, 'utf8').match(/start (\d+)/)![1])
  assert.equal(await processGone(pid), true)
})

test('dispose kills a host that ignores parent EOF within bounded time', async t => {
  const ctx = await base(t)
  const lib = tracked(ctx.library)
  const sigintBefore = process.listenerCount('SIGINT')
  const timeoutsBefore = activeTimeouts()
  const { engine, events, disposes, logPath } = engineFor(ctx, 'ignore-eof', {
    stopTerminalMs: 5000,
    exitTimeoutMs: 100,
  })
  const controller = new PlaybackController({
    engine, library: lib.library, progressIntervalMs: 0,
  })
  const playing = controller.open(ctx.item)
  await waitFor(() => events.some(event => event.kind === 'progress'))
  const rejected = assert.rejects(playing, /disposed/)
  await within(controller.dispose(), 1000, 'dispose did not reclaim EOF-ignoring host')
  await rejected
  const history = ctx.library.history(ctx.item)
  assert.equal(history?.state, 'progress')
  assert.equal(history?.watched, 0)
  assert.equal(history?.position_ms, 222)
  assert.equal(disposes(), 1)
  assert.equal(controller.state, 'closed')
  assert.equal(process.listenerCount('SIGINT'), sigintBefore)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(activeTimeouts() <= timeoutsBefore, 'dispose left a timer active')
  const pid = Number(readFileSync(logPath, 'utf8').match(/start (\d+)/)![1])
  assert.equal(await processGone(pid), true)
})
