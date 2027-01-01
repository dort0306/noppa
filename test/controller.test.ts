import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Library } from '../packages/core/index.ts'
import {
  PlaybackController,
  type EngineEvent,
  type EngineOpenRequest,
  type PlaybackEngine,
} from '../packages/core/controller.ts'
import type { EventKind } from '../packages/core/playback.ts'

type ReportCall = { session: string; seq: number; kind: EventKind; ms: number }

/** Fail fast instead of hanging the test runner when lifecycle cleanup regresses. */
async function within<T>(promise: Promise<T>, ms = 500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(Error('test timeout')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** Fake engine that reports facts with engine-side numbering and records cleanup. */
class FakeEngine implements PlaybackEngine {
  checkError: Error | undefined
  openError: Error | undefined
  checkPromise: Promise<void> | undefined
  checks = 0
  disposes = 0
  stops = 0
  readonly seeks: number[] = []
  readonly requests: EngineOpenRequest[] = []
  readonly opened: Promise<void>
  private openResolve!: () => void
  private listener: ((event: EngineEvent) => void) | undefined
  private seq = 0
  private session = ''

  constructor() {
    this.opened = new Promise<void>(resolve => { this.openResolve = resolve })
  }

  async check(): Promise<void> {
    this.checks++
    if (this.checkError) throw this.checkError
    if (this.checkPromise) await this.checkPromise
  }

  async open(request: EngineOpenRequest, onEvent: (event: EngineEvent) => void): Promise<void> {
    this.requests.push(request)
    if (this.openError) throw this.openError
    this.listener = onEvent
    this.session = request.session
    this.openResolve()
  }

  seek(ms: number): void {
    this.seeks.push(ms)
  }

  stop(): void {
    this.stops++
  }

  async dispose(): Promise<void> {
    this.disposes++
  }

  /** Emits a normal engine-numbered fact for the current session. */
  emit(kind: EngineEvent['kind'], ms?: number, detail: { error?: Error } = {}): void {
    const event: EngineEvent = { session: this.session, seq: ++this.seq, kind }
    if (ms !== undefined) event.ms = ms
    if (detail.error !== undefined) event.error = detail.error
    this.emitRaw(event)
  }

  /** Emits a raw event so tests can replay duplicates, reordered and old-session facts. */
  emitRaw(event: EngineEvent): void {
    this.listener?.(event)
  }
}

/** Wraps Library while counting plan() calls and capturing every reported event. */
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

async function fixture(t: TestContext) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'noppa-controller-')))
  const root = join(temp, 'media')
  mkdirSync(root, { recursive: true })
  // The scanner only reads names and metadata, so a tiny text file is sufficient.
  writeFileSync(join(root, 'Episode 01.mkv'), 'video')
  const library = new Library(join(temp, 'library.sqlite'))
  t.after(() => {
    library.close()
    rmSync(temp, { recursive: true, force: true })
  })
  await library.scan(String(library.add(root).id))
  const item = String(library.list()[0].id)
  return { library, item }
}

test('controller keeps a backseek through duplicate ends, stale sessions and a crash', async t => {
  const { library, item } = await fixture(t)
  const first = tracked(library)
  const engine = new FakeEngine()
  const controller = new PlaybackController({ engine, library: first.library, progressIntervalMs: 0 })
  const playing = controller.open(item)
  await engine.opened
  const request = engine.requests[0]
  assert.equal(first.planCalls(), 1)
  assert.ok(request.path.endsWith('Episode 01.mkv'))
  // Initialization facts before resume positioning completes are ignored.
  engine.emit('ready')
  engine.emit('progress', 0)
  engine.emit('paused', 0)
  assert.equal(first.calls.length, 0)
  assert.equal(controller.state, 'opening')
  engine.emit('started')
  assert.equal(controller.state, 'playing')
  engine.emit('progress', 12000)
  engine.emit('progress', 2000)
  assert.equal(library.history(item)?.position_ms, 2000)
  // A reordered fact with an older engine sequence and a stale session must not write.
  engine.emitRaw({ session: request.session, seq: 5, kind: 'progress', ms: 9000 })
  engine.emitRaw({ session: 'old-session', seq: 99, kind: 'progress', ms: 99000 })
  engine.emitRaw({ session: 'old-session', seq: 100, kind: 'ended', ms: 99000 })
  assert.equal(library.history(item)?.position_ms, 2000)
  assert.equal(library.history(item)?.watched, 0)
  assert.equal(first.calls.length, 2)
  // The first terminal wins; duplicate endings and old-session facts are ignored.
  engine.emit('stopped', 2000)
  engine.emit('ended', 2000)
  await playing
  assert.equal(controller.state, 'closed')
  assert.equal(engine.disposes, 1)
  assert.deepEqual(first.calls.map(call => [call.kind, call.ms]),
    [['progress', 12000], ['progress', 2000], ['stopped', 2000]])
  assert.equal(library.history(item)?.state, 'stopped')
  assert.equal(library.history(item)?.watched, 0)
  assert.equal(library.history(item)?.position_ms, 2000)
  // Reopen and crash before a valid sample: the checkpoint must remain 2 seconds.
  const reopened = library.plan(item)
  assert.equal(reopened.resumeMs, 2000)
  const crashEngine = new FakeEngine()
  const crashing = new PlaybackController({ engine: crashEngine, library: first.library, progressIntervalMs: 0 })
  const crashed = crashing.open(reopened)
  await crashEngine.opened
  crashEngine.emit('ready')
  crashEngine.emit('progress', 0)
  crashEngine.emit('paused', 0)
  crashEngine.emit('error', 0, { error: Error('fake crash') })
  await assert.rejects(crashed, /fake crash/)
  assert.equal(library.history(item)?.state, 'error')
  assert.equal(library.history(item)?.watched, 0)
  assert.equal(library.history(item)?.position_ms, 2000)
  assert.equal(library.plan(item).resumeMs, 2000)
})

test('exiting during recovery ignores initialization and keeps the previous checkpoint', async t => {
  const { library, item } = await fixture(t)
  const seed = library.plan(item)
  assert.equal(library.report(seed.session, 1, 'progress', 12000), true)
  assert.equal(library.report(seed.session, 2, 'stopped', 12000), true)
  const lib = tracked(library)
  const plan = library.plan(item)
  assert.equal(plan.resumeMs, 12000)
  const engine = new FakeEngine()
  const controller = new PlaybackController({ engine, library: lib.library, progressIntervalMs: 0 })
  const playing = controller.open(plan)
  await engine.opened
  engine.emit('ready')
  engine.emit('progress', 0)
  engine.emit('paused', 0)
  assert.equal(lib.calls.length, 0)
  // The engine stops while still opening, before any accepted position sample.
  engine.emit('stopped', 0)
  await playing
  assert.deepEqual(lib.calls, [{ session: plan.session, seq: 1, kind: 'stopped', ms: 12000 }])
  assert.equal(library.history(item)?.position_ms, 12000)
  assert.equal(library.history(item)?.watched, 0)
  assert.equal(library.history(item)?.state, 'stopped')
  assert.equal(controller.state, 'closed')
  assert.equal(engine.disposes, 1)
})

test('only the first terminal event is handled when terminals race', async t => {
  const { library, item } = await fixture(t)
  const lib = tracked(library)
  const engine = new FakeEngine()
  const controller = new PlaybackController({ engine, library: lib.library, progressIntervalMs: 0 })
  const playing = controller.open(item)
  await engine.opened
  engine.emit('started')
  engine.emit('progress', 2000)
  engine.emit('stopped', 2000)
  engine.emit('ended', 2000)
  await playing
  assert.equal(library.history(item)?.state, 'stopped')
  assert.equal(library.history(item)?.watched, 0)
  assert.equal(library.history(item)?.position_ms, 2000)
  assert.deepEqual(lib.calls.map(call => call.kind), ['progress', 'stopped'])
  assert.equal(engine.disposes, 1)
  // An error arriving before a competing ended wins and rejects the open promise.
  const nextLib = tracked(library)
  const nextEngine = new FakeEngine()
  const nextController = new PlaybackController({ engine: nextEngine, library: nextLib.library, progressIntervalMs: 0 })
  const nextPlaying = nextController.open(item)
  await nextEngine.opened
  nextEngine.emit('started')
  nextEngine.emit('progress', 3000)
  nextEngine.emit('error', 3000, { error: Error('decoder failed') })
  nextEngine.emit('ended', 3000)
  await assert.rejects(nextPlaying, /decoder failed/)
  assert.equal(library.history(item)?.state, 'error')
  assert.equal(library.history(item)?.watched, 0)
  assert.equal(library.history(item)?.position_ms, 3000)
  assert.deepEqual(nextLib.calls.map(call => call.kind), ['progress', 'error'])
  assert.equal(nextEngine.disposes, 1)
})

test('a failed write reports once, releases the engine and never retries', async t => {
  const { library, item } = await fixture(t)
  let attempts = 0
  const reported: unknown[] = []
  const engine = new FakeEngine()
  const controller = new PlaybackController({
    engine,
    library: {
      plan: (id: string) => library.plan(id),
      report() {
        attempts++
        throw Object.assign(Error('db write failed'), { code: 'SQLITE_BUSY' })
      },
    },
    progressIntervalMs: 0,
    onError: error => reported.push(error),
  })
  const playing = controller.open(item)
  await engine.opened
  engine.emit('started')
  engine.emit('progress', 12000)
  await assert.rejects(playing, /db write failed/)
  assert.equal(attempts, 1)
  assert.equal(reported.length, 1)
  assert.equal(engine.disposes, 1)
  assert.equal(controller.state, 'closed')
  // Facts arriving after the failed write are ignored and cause no more writes.
  engine.emit('error', 12000)
  engine.emit('ended', 12000)
  assert.equal(attempts, 1)
})

test('a failed terminal write is reported and closed without retrying', async t => {
  const { library, item } = await fixture(t)
  let attempts = 0
  const reported: unknown[] = []
  const engine = new FakeEngine()
  const controller = new PlaybackController({
    engine,
    library: {
      plan: (id: string) => library.plan(id),
      report(_session, _seq, kind) {
        attempts++
        if (kind === 'stopped') throw Error('terminal write failed')
        return true
      },
    },
    progressIntervalMs: 0,
    onError: error => reported.push(error),
  })
  const playing = controller.open(item)
  await engine.opened
  engine.emit('started')
  engine.emit('progress', 4000)
  engine.emit('stopped', 4000)
  await assert.rejects(playing, /terminal write failed/)
  assert.equal(attempts, 2)
  assert.equal(reported.length, 1)
  assert.equal(engine.disposes, 1)
  assert.equal(controller.state, 'closed')
})

test('a rejected report is not retried and is not treated as a write failure', async t => {
  const { library, item } = await fixture(t)
  let attempts = 0
  const reported: unknown[] = []
  const engine = new FakeEngine()
  const controller = new PlaybackController({
    engine,
    library: {
      plan: (id: string) => library.plan(id),
      report(session, seq, kind, ms) {
        attempts++
        // Simulate Core rejecting a stale or duplicate event on the first progress write.
        if (kind === 'progress' && attempts === 1) return false
        return library.report(session, seq, kind, ms)
      },
    },
    progressIntervalMs: 0,
    onError: error => reported.push(error),
  })
  const playing = controller.open(item)
  await engine.opened
  engine.emit('started')
  engine.emit('progress', 12000)
  engine.emit('progress', 2000)
  engine.emit('stopped', 2000)
  await playing
  assert.equal(attempts, 3)
  assert.equal(reported.length, 0)
  assert.equal(engine.disposes, 1)
  assert.equal(controller.state, 'closed')
  assert.equal(library.history(item)?.state, 'stopped')
  assert.equal(library.history(item)?.position_ms, 2000)
})

test('engine checks run before plan and failures do not open another session or switch engines', async t => {
  const { library, item } = await fixture(t)
  const lib = tracked(library)
  const unavailable = new FakeEngine()
  unavailable.checkError = Error('missing engine dependency')
  const first = new PlaybackController({ engine: unavailable, library: lib.library, progressIntervalMs: 0 })
  await assert.rejects(first.open(item), /missing engine dependency/)
  assert.equal(unavailable.checks, 1)
  assert.equal(lib.planCalls(), 0)
  assert.equal(library.history(item), null)
  assert.equal(unavailable.requests.length, 0)
  // An open failure after plan() writes an error once and never picks another engine.
  const failing = new FakeEngine()
  failing.openError = Error('spawn failed')
  const errors: unknown[] = []
  const second = new PlaybackController({
    engine: failing,
    library: lib.library,
    progressIntervalMs: 0,
    onError: error => errors.push(error),
  })
  await assert.rejects(second.open(item), /spawn failed/)
  assert.equal(failing.checks, 1)
  assert.equal(lib.planCalls(), 1)
  assert.equal(failing.requests.length, 1)
  assert.equal(failing.disposes, 1)
  assert.equal(errors.length, 0)
  const history = library.history(item)
  assert.equal(history?.state, 'error')
  assert.equal(history?.position_ms, 0)
  assert.equal(history?.watched, 0)
})

test('progress throttles, pause and stop commit immediately, and controls forward', async t => {
  const { library, item } = await fixture(t)
  const lib = tracked(library)
  const engine = new FakeEngine()
  const controller = new PlaybackController({ engine, library: lib.library, progressIntervalMs: 40 })
  const playing = controller.open(item)
  await engine.opened
  engine.emit('started')
  controller.seek(5000)
  assert.deepEqual(engine.seeks, [5000])
  assert.throws(() => controller.seek(-1), /Invalid position/)
  controller.stop()
  assert.equal(engine.stops, 1)
  engine.emit('progress', 1000)
  // The first sample is saved immediately, then rapid samples wait for the timer.
  assert.deepEqual(lib.calls.map(call => [call.kind, call.ms]), [['progress', 1000]])
  engine.emit('progress', 1100)
  engine.emit('progress', 1200)
  assert.equal(lib.calls.length, 1)
  await wait(200)
  assert.equal(lib.calls.length, 2)
  assert.equal(lib.calls[1].ms, 1200)
  // Pause commits immediately and a normal stop commits the final valid position.
  engine.emit('paused', 1250)
  assert.equal(controller.state, 'paused')
  assert.equal(lib.calls.at(-1)?.kind, 'paused')
  assert.equal(lib.calls.at(-1)?.ms, 1250)
  engine.emit('stopped', 1300)
  await playing
  assert.deepEqual(lib.calls.map(call => call.kind), ['progress', 'progress', 'paused', 'stopped'])
  assert.equal(lib.calls.at(-1)?.ms, 1300)
  assert.equal(engine.disposes, 1)
  assert.equal(controller.state, 'closed')
  await wait(120)
  // No late terminal fact may write after close.
  engine.emit('ended', 1300)
  assert.equal(lib.calls.length, 4)
  assert.equal(controller.state, 'closed')
})

test('explicit dispose stops timers and rejects an unfinished session', async t => {
  const { library, item } = await fixture(t)
  const lib = tracked(library)
  const engine = new FakeEngine()
  const controller = new PlaybackController({ engine, library: lib.library, progressIntervalMs: 50 })
  const playing = controller.open(item)
  await engine.opened
  engine.emit('started')
  engine.emit('progress', 500)
  engine.emit('progress', 900)
  assert.equal(lib.calls.length, 1)
  const rejected = assert.rejects(playing, /disposed/)
  await controller.dispose()
  await rejected
  assert.equal(controller.state, 'closed')
  assert.equal(engine.disposes, 1)
  assert.equal(lib.calls.length, 1)
  await wait(120)
  // A late fact after disposal must not write or dispose the engine twice.
  engine.emit('stopped', 900)
  assert.equal(lib.calls.length, 1)
  assert.equal(engine.disposes, 1)
})

test('dispose during a pending check keeps the controller closed and cancels open', async t => {
  for (const late of ['resolve', 'reject'] as const) {
    const { library, item } = await fixture(t)
    const lib = tracked(library)
    let resolveCheck!: () => void
    let rejectCheck!: (error: Error) => void
    const gate = new Promise<void>((resolve, reject) => {
      resolveCheck = resolve
      rejectCheck = reject
    })
    const engine = new FakeEngine()
    engine.checkPromise = gate
    const controller = new PlaybackController({
      engine,
      library: lib.library,
      progressIntervalMs: 0,
      onError: () => assert.fail('late check failure must not surface after disposal'),
    })
    const opening = controller.open(item)
    await wait(0)
    assert.equal(engine.checks, 1)
    // Disposal must abort the pending check wait, not await the controlled Promise.
    await within(controller.dispose())
    const cancelled = assert.rejects(within(opening), /disposed/)
    // Settle the check only after cancellation was observed to cover late results.
    await cancelled
    if (late === 'resolve') resolveCheck()
    else rejectCheck(Error('late check failure'))
    await wait(20)
    assert.equal(controller.state, 'closed')
    assert.equal(lib.planCalls(), 0)
    assert.equal(engine.requests.length, 0)
    assert.equal(lib.calls.length, 0)
    assert.equal(engine.disposes, 1)
    await controller.dispose()
    assert.equal(engine.disposes, 1)
    assert.equal(controller.state, 'closed')
  }
})

test('dispose before open rejects without work and duplicate dispose releases once', async t => {
  const { library, item } = await fixture(t)
  const lib = tracked(library)
  const engine = new FakeEngine()
  const controller = new PlaybackController({ engine, library: lib.library, progressIntervalMs: 0 })
  await controller.dispose()
  assert.equal(engine.disposes, 1)
  await controller.dispose()
  assert.equal(engine.disposes, 1)
  await assert.rejects(within(controller.open(item)), /disposed/)
  assert.equal(engine.checks, 0)
  assert.equal(lib.planCalls(), 0)
  assert.equal(engine.requests.length, 0)
  assert.equal(lib.calls.length, 0)
  assert.equal(controller.state, 'closed')
})

test('check failure releases allocated resources and leaves the existing session reportable', async t => {
  const { library, item } = await fixture(t)
  const oldPlan = library.plan(item)
  const lib = tracked(library)
  let resources = 0
  const engine: PlaybackEngine = {
    check() {
      resources++
      throw Error('check broke')
    },
    open() { assert.fail('engine.open must not run') },
    seek() {},
    stop() {},
    dispose() { resources--; engineDisposes++ },
  }
  let engineDisposes = 0
  const controller = new PlaybackController({ engine, library: lib.library, progressIntervalMs: 0 })
  await assert.rejects(within(controller.open(item)), /check broke/)
  assert.equal(resources, 0)
  assert.equal(engineDisposes, 1)
  assert.equal(lib.planCalls(), 0)
  assert.equal(lib.calls.length, 0)
  assert.equal(controller.state, 'closed')
  assert.equal(library.report(oldPlan.session, 1, 'progress', 7000), true)
  assert.equal(library.history(item)?.position_ms, 7000)
})

test('plan failure after a successful check releases once and keeps the original error', async t => {
  const { library, item } = await fixture(t)
  const oldPlan = library.plan(item)
  const engine = new FakeEngine()
  let planAttempts = 0
  let reports = 0
  const controller = new PlaybackController({
    engine,
    library: {
      plan() {
        planAttempts++
        throw Error('plan broke')
      },
      report(session, seq, kind, ms) {
        reports++
        return library.report(session, seq, kind, ms)
      },
    },
    progressIntervalMs: 0,
  })
  await assert.rejects(within(controller.open(item)), /plan broke/)
  assert.equal(engine.checks, 1)
  assert.equal(planAttempts, 1)
  assert.equal(engine.requests.length, 0)
  assert.equal(engine.disposes, 1)
  assert.equal(reports, 0)
  assert.equal(controller.state, 'closed')
  assert.equal(library.report(oldPlan.session, 1, 'progress', 7000), true)
  assert.equal(library.history(item)?.position_ms, 7000)
})

test('open cancellation settles publicly under strict unhandled rejection mode', () => {
  const child = fileURLToPath(new URL('./controller-cancel-child.ts', import.meta.url))
  // The child runs with Node's strict mode so an internal unhandled rejection
  // exits nonzero instead of being masked by a process-wide handler.
  for (const scenario of ['cancel', 'late-resolve', 'late-reject', 'hang']) {
    const result = spawnSync(process.execPath, [
      '--unhandled-rejections=strict', child, scenario,
    ], {
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.equal(result.error, undefined, `${scenario}: ${result.error?.message}`)
    assert.equal(
      result.status,
      0,
      `${scenario} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    )
    const output = JSON.parse(result.stdout.trim()) as {
      scenario: string
      cancelled: boolean
      plans: number
      opens: number
      reports: number
      disposes: number
    }
    assert.deepEqual(output, {
      scenario, cancelled: true, plans: 1, opens: 1, reports: 0, disposes: 1,
    })
  }
})
