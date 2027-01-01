import assert from 'node:assert/strict'
import {
  PlaybackController,
  type EngineEvent,
  type PlaybackEngine,
} from '../packages/core/controller.ts'

// Isolated strict-unhandled-rejection probe for the controller open lifecycle.
// It deliberately keeps engine.open pending so only the public request can
// settle cancellation without leaking an internal rejected Promise.
const scenario = process.argv[2] ?? 'hang'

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

let enteredResolve!: () => void
const entered = new Promise<void>(resolve => { enteredResolve = resolve })
let releaseResolve!: () => void
let releaseReject!: (error: Error) => void
const release = new Promise<void>((resolve, reject) => {
  releaseResolve = resolve
  releaseReject = reject
})
let listener: ((event: EngineEvent) => void) | undefined
let checks = 0
let opens = 0
let disposes = 0
let plans = 0
let reports = 0

const engine: PlaybackEngine = {
  check() { checks++ },
  open(_request, onEvent) {
    opens++
    listener = onEvent
    enteredResolve()
    return release
  },
  seek() {},
  stop() {},
  async dispose() { disposes++ },
}
const library = {
  plan() {
    plans++
    return { session: 'session-1', item: 'item-1', path: 'fixture.mkv', resumeMs: 0 }
  },
  report() {
    reports++
    return true
  },
}

const controller = new PlaybackController({ engine, library, progressIntervalMs: 0 })
const opening = controller.open('item-1')
// Attach the caller's handler immediately, exactly as the review reproduction does.
const outcome = opening.then(
  () => ({ kind: 'resolved' as const, message: '' }),
  error => ({ kind: 'rejected' as const, message: error instanceof Error ? error.message : String(error) }),
)
await within(entered, 1000, 'engine.open did not start')
await within(controller.dispose(), 1000, 'dispose did not finish')
const result = await within(outcome, 1000, 'public open did not settle after dispose')
assert.equal(result.kind, 'rejected')
assert.match(result.message, /disposed/)
await new Promise(resolve => setImmediate(resolve))
assert.equal(controller.state, 'closed')

// Late engine settlement must be handled internally and must never write history.
if (scenario === 'late-resolve') {
  releaseResolve()
  await new Promise(resolve => setImmediate(resolve))
  listener?.({ session: 'session-1', seq: 1, kind: 'progress', ms: 5000 })
  listener?.({ session: 'session-1', seq: 2, kind: 'ended', ms: 6000 })
  await new Promise(resolve => setImmediate(resolve))
} else if (scenario === 'late-reject') {
  releaseReject(Error('late open failure'))
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}
assert.equal(checks, 1)
assert.equal(plans, 1)
assert.equal(opens, 1)
assert.equal(reports, 0)
assert.equal(disposes, 1)
assert.equal(controller.state, 'closed')
console.log(JSON.stringify({ scenario, cancelled: true, plans, opens, reports, disposes }))
