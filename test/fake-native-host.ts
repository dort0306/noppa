import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

// Offline protocol peer for native adapter tests. Scenarios are selected by
// NOPPA_FAKE_SCENARIO and every process start/exit is logged when requested.
const scenario = process.env.NOPPA_FAKE_SCENARIO ?? 'normal'
const ignoresEof = ['stop-ack-only', 'late-stop-end', 'ignore-eof'].includes(scenario)
const logFile = process.env.NOPPA_FAKE_LOG
const log = (text: string) => {
  if (logFile) appendFileSync(logFile, text + '\n')
}
const sendObject = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n')
const sendLine = (value: unknown, callback?: () => void) =>
  process.stdout.write(JSON.stringify(value) + '\n', callback)

type Command = {
  v: number
  type: string
  requestId: string
  session?: string
  loadId?: string
  path?: string
  resumeMs?: number
  ms?: number
}

const state = {
  session: '',
  loadId: '',
  seq: 0,
  position: 0,
  opened: false,
  ended: false,
  stopSeen: false,
}

const fact = (type: string, positionMs: number, extra: Record<string, unknown> = {}) => {
  state.seq++
  sendObject({
    v: 1, type, session: state.session, loadId: state.loadId,
    seq: state.seq, positionMs, ...extra,
  })
  state.position = positionMs
}

const ack = (requestId: string, ok = true) => sendObject({ v: 1, type: 'ack', requestId, ok })

log('start ' + process.pid)

if (scenario === 'exit-before-ready') {
  process.exit(3)
}

if (scenario !== 'handshake-timeout') {
  sendObject({ v: 1, type: 'ready' })
} else {
  // Keep the process alive without ever completing the handshake.
  setInterval(() => {}, 1000)
}
if (scenario === 'stop-ack-only' || scenario === 'ignore-eof') {
  // Simulate a host whose UI thread is stuck and which ignores parent EOF.
  setInterval(() => {}, 1000)
}

function finishEnd(reason: string, positionMs = state.position, exit = true): void {
  if (state.ended) return
  state.ended = true
  const message = {
    v: 1, type: 'end', session: state.session, loadId: state.loadId,
    seq: ++state.seq, positionMs, reason,
  }
  if (!exit) sendObject(message)
  else process.stdout.write(JSON.stringify(message) + '\n', () => {
    log('end-exit')
    process.exit(0)
  })
}

function handleOpen(command: Command): void {
  state.session = command.session ?? ''
  state.loadId = command.loadId ?? ''
  state.seq = 0
  state.position = command.resumeMs ?? 0
  state.opened = true
  state.ended = false
  state.stopSeen = false
  log(`open ${command.path} ${command.resumeMs}`)
  switch (scenario) {
    case 'invalid-json':
      ack(command.requestId)
      process.stdout.write('{not json}\n')
      break
    case 'overlong':
      ack(command.requestId)
      process.stdout.write('a'.repeat(65537) + '\n')
      fact('progress', state.position)
      break
    case 'truncated':
      ack(command.requestId)
      process.stdout.write('{"v":1,"type":"progress"', () => process.exit(0))
      break
    case 'wrong-id':
      ack('wrong-request')
      setTimeout(() => {
        ack(command.requestId)
        ack(command.requestId)
        fact('started', state.position)
        fact('progress', state.position + 100)
      }, 20)
      break
    case 'split-coalesce': {
      ack(command.requestId)
      // Two lines with a Chinese session value split inside a UTF-8 sequence,
      // then coalesced into a single write, exercise byte framing both ways.
      const started = JSON.stringify({
        v: 1, type: 'started', session: state.session, loadId: state.loadId,
        seq: 1, positionMs: state.position,
      }) + '\n'
      const progress = JSON.stringify({
        v: 1, type: 'progress', session: state.session, loadId: state.loadId,
        seq: 2, positionMs: state.position + 100,
      }) + '\n'
      const bytes = Buffer.from(started + progress, 'utf8')
      const first = bytes.subarray(0, bytes.indexOf(Buffer.from('会话')) + 2)
      const second = bytes.subarray(first.length)
      state.seq = 2
      state.position += 100
      process.stdout.write(first)
      setTimeout(() => process.stdout.write(second), 10)
      break
    }
    case 'stale-load': {
      ack(command.requestId)
      ack(command.requestId)
      fact('started', state.position)
      fact('progress', state.position + 100)
      // Old load, old session and a duplicate sequence must all be dropped.
      sendObject({
        v: 1, type: 'progress', session: state.session, loadId: 'old-load',
        seq: 99, positionMs: 99999,
      })
      sendObject({
        v: 1, type: 'end', session: 'old-session', loadId: state.loadId,
        seq: 100, positionMs: 99999, reason: 'stop',
      })
      sendObject({
        v: 1, type: 'progress', session: state.session, loadId: state.loadId,
        seq: 2, positionMs: 88888,
      })
      break
    }
    case 'duplicate-ack':
      ack(command.requestId)
      ack(command.requestId)
      fact('started', state.position)
      fact('progress', state.position + 100)
      break
    case 'close-race':
      ack(command.requestId)
      fact('started', state.position)
      fact('progress', state.position + 100)
      setTimeout(() => finishEnd('stop', state.position + 200), 20)
      break
    case 'pause-resume':
      ack(command.requestId)
      setTimeout(() => {
        fact('started', state.position)
        fact('progress', state.position + 100)
        fact('paused', state.position + 200)
        setTimeout(() => {
          fact('started', state.position)
          fact('progress', state.position + 300)
          setTimeout(() => finishEnd('stop', state.position + 50), 80)
        }, 80)
      }, 10)
      break
    case 'eof':
      ack(command.requestId)
      fact('started', state.position)
      fact('progress', state.position + 100)
      setTimeout(() => finishEnd('eof', state.position + 200), 20)
      break
    case 'exit-after-open':
      ack(command.requestId)
      fact('started', state.position)
      fact('progress', state.position + 500)
      setTimeout(() => {
        log('early-exit')
        process.exit(4)
      }, 30)
      break
    case 'unsolicited-stop':
      ack(command.requestId)
      setTimeout(() => {
        fact('started', state.position)
        fact('progress', state.position + 100)
        setTimeout(() => finishEnd('stop', state.position + 200), 20)
      }, 10)
      break
    case 'stop-ack-only':
    case 'late-stop-end':
    case 'ignore-eof':
      ack(command.requestId)
      fact('started', state.position)
      fact('progress', 222)
      break
    default:
      ack(command.requestId)
      fact('started', state.position)
      fact('progress', state.position + 100)
      break
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', line => {
  if (!line) return
  let command: Command
  try { command = JSON.parse(line) as Command } catch { return }
  log(`recv ${command.type} ${command.requestId}`)
  if (command.type === 'open') {
    handleOpen(command)
    return
  }
  if (command.type === 'seek') {
    ack(command.requestId)
    if (state.opened && !state.ended) fact('progress', command.ms ?? state.position)
    return
  }
  if (command.type === 'stop') {
    if (scenario === 'duplicate-ack') ack(command.requestId)
    ack(command.requestId)
    state.stopSeen = true
    if (state.opened && !state.ended) {
      if (scenario === 'stop-ack-only' || scenario === 'ignore-eof') {
        // Ack is delivered but the host never produces a stop terminal fact.
      } else if (scenario === 'late-stop-end') {
        // The terminal fact intentionally arrives after the parent deadline.
        setTimeout(() => finishEnd('stop', 9999), 220)
      } else if (scenario === 'close-race') {
        // Terminal and process exit race each other on purpose.
        setTimeout(() => finishEnd('stop', state.position + 200), 5)
      } else {
        setTimeout(() => finishEnd('stop', state.position + 200), 10)
      }
    }
  }
})
input.on('close', () => {
  log('stdin-eof')
  if (ignoresEof) return
  if (state.opened && !state.ended) finishEnd('stop', state.position)
  else process.exit(0)
})
