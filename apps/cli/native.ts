import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import {
  type EngineEvent,
  type EngineOpenRequest,
  type PlaybackEngine,
} from '../../packages/core/controller.ts'

export const NATIVE_PROTOCOL_VERSION = 1
export const NATIVE_MAX_LINE_BYTES = 65536

/** Bounded waits used by the Node side; the host documents its media waits too. */
export const NATIVE_TIMEOUTS = {
  handshakeMs: 15000,
  ackMs: 5000,
  exitMs: 3000,
  seekToleranceMs: 1000,
  seekTimeoutMs: 15000,
  stopTimeoutMs: 5000,
  // Parent-side total wait leaves margin above the host's own stop timeout.
  stopTerminalMs: 7000,
} as const

export type NativeEngineOptions = {
  /** Test override; production uses the local build output directly. */
  command?: string
  args?: string[]
  env?: NodeJS.ProcessEnv
  cwd?: string
  handshakeTimeoutMs?: number
  ackTimeoutMs?: number
  exitTimeoutMs?: number
  stopTerminalMs?: number
}

type PendingCommand = {
  resolve: () => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout
  kind: string
}

type ProtocolMessage = Record<string, unknown>

// Byte framing keeps UTF-8 code points intact across chunks and enforces the
// 64 KiB bound before decoding or JSON parsing.
class LineFramer {
  private readonly parts: Buffer[] = []
  private bytes = 0
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })

  feed(chunk: Buffer): string[] {
    const lines: string[] = []
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset)
      if (newline === -1) {
        const piece = chunk.subarray(offset)
        this.append(piece)
        break
      }
      this.append(chunk.subarray(offset, newline))
      let line = Buffer.concat(this.parts, this.bytes)
      this.parts.length = 0
      this.bytes = 0
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, -1)
      lines.push(this.decoder.decode(line))
      offset = newline + 1
    }
    return lines
  }

  end(): void {
    if (this.bytes !== 0) throw Error('Native protocol truncated line')
  }

  private append(piece: Buffer): void {
    this.bytes += piece.length
    if (this.bytes > NATIVE_MAX_LINE_BYTES) throw Error('Native protocol line too long')
    if (piece.length > 0) this.parts.push(piece)
  }
}

function isRecord(value: unknown): value is ProtocolMessage {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isPositiveSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * Native bridge adapter. check() starts the trusted host once and waits for
 * its ready line; open/seek/stop reuse that process. Facts retain host sequence
 * numbers, and transport failures become error facts without inventing a position.
 */
export function createNativeEngine(options: NativeEngineOptions = {}): PlaybackEngine {
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? NATIVE_TIMEOUTS.handshakeMs
  const ackTimeoutMs = options.ackTimeoutMs ?? NATIVE_TIMEOUTS.ackMs
  const exitTimeoutMs = options.exitTimeoutMs ?? NATIVE_TIMEOUTS.exitMs
  const stopTerminalMs = options.stopTerminalMs ?? NATIVE_TIMEOUTS.stopTerminalMs
  let hostProcess: ChildProcessWithoutNullStreams | undefined
  let lineFramer: LineFramer | undefined
  let ready = false
  let hostClosed = false
  let disposed = false
  let disposing: Promise<void> | undefined
  let session = ''
  let loadId = ''
  let lastSeq = 0
  let active = false
  let terminal = false
  let stopRequested = false
  let protocolBroken = false
  let onEvent: ((event: EngineEvent) => void) | undefined
  let requestCounter = 0
  let sigintHandler: (() => void) | undefined
  let exitPromise: Promise<void> | undefined
  let resolveExit: (() => void) | undefined
  let stopTimer: NodeJS.Timeout | undefined
  let readyWaiter: {
    resolve: () => void
    reject: (error: unknown) => void
    timer: NodeJS.Timeout
  } | undefined
  // In-flight commands stay correlated by requestId until their ack arrives or
  // their timeout fires; rejecting the map on failure prevents waiting forever.
  const pendingCommands = new Map<string, PendingCommand>()

  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

  function rejectPending(error: unknown): void {
    for (const [id, command] of pendingCommands) {
      clearTimeout(command.timer)
      pendingCommands.delete(id)
      command.reject(error)
    }
  }

  function clearStopTimer(): void {
    if (!stopTimer) return
    clearTimeout(stopTimer)
    stopTimer = undefined
  }

  function killHost(): void {
    const activeHost = hostProcess
    if (activeHost && activeHost.exitCode === null && !hostClosed) {
      try { activeHost.kill() } catch { /* the process may already be gone */ }
    }
  }

  function failHandshake(error: Error): void {
    const handshakeWaiter = readyWaiter
    if (!handshakeWaiter) return
    readyWaiter = undefined
    clearTimeout(handshakeWaiter.timer)
    // A failed check must not leave the host it created behind.
    killHost()
    handshakeWaiter.reject(error)
  }

  function failSession(error: unknown): void {
    if (terminal || disposed || !active) return
    clearStopTimer()
    terminal = true
    rejectPending(error)
    try { hostProcess?.stdin.end() } catch { /* stdin may already be closed */ }
    onEvent?.({
      session,
      seq: ++lastSeq,
      kind: 'error',
      error: error instanceof Error ? error : Error(String(error)),
    })
  }

  function protocolFailure(error: Error): void {
    if (protocolBroken || disposed) return
    protocolBroken = true
    // Before a session exists, only check() is waiting; otherwise the failure
    // belongs to the active session and must surface as its error fact.
    if (!session) {
      failHandshake(error)
      return
    }
    failSession(error)
  }

  function handleHostClose(code: number | null, signal: NodeJS.Signals | null): void {
    hostClosed = true
    clearStopTimer()
    if (readyWaiter) failHandshake(Error('Native host exited before ready'))
    // A normal end fact has already set terminal, so only an exit without one
    // becomes an error for the active session.
    if (active && !terminal && !disposed) {
      failSession(Error(`Native host exited without terminal fact (${code ?? signal ?? 'unknown'})`))
    }
    resolveExit?.()
    resolveExit = undefined
  }

  function handleMessage(rawMessage: string): void {
    if (disposed || protocolBroken) return
    let message: unknown
    try { message = JSON.parse(rawMessage) } catch { protocolFailure(Error('Native protocol invalid JSON')); return }
    if (!isRecord(message) || message.v !== NATIVE_PROTOCOL_VERSION ||
        !isNonEmptyString(message.type)) {
      protocolFailure(Error('Native protocol invalid envelope'))
      return
    }
    switch (message.type) {
      case 'ready': {
        if (ready) return
        if (!readyWaiter) { protocolFailure(Error('Native protocol unexpected ready')); return }
        ready = true
        const handshakeWaiter = readyWaiter
        readyWaiter = undefined
        clearTimeout(handshakeWaiter.timer)
        handshakeWaiter.resolve()
        return
      }
      case 'ack': {
        if (!isNonEmptyString(message.requestId) || typeof message.ok !== 'boolean') {
          protocolFailure(Error('Native protocol invalid ack'))
          return
        }
        const command = pendingCommands.get(message.requestId)
        // Late, duplicate and unknown acknowledgements are harmless and dropped.
        if (!command) return
        clearTimeout(command.timer)
        pendingCommands.delete(message.requestId)
        if (message.ok) command.resolve()
        else command.reject(Error(`Native command failed: ${command.kind}`))
        return
      }
      case 'started':
      case 'progress':
      case 'paused':
      case 'end': {
        if (!isNonEmptyString(message.session) || !isNonEmptyString(message.loadId) ||
            !isPositiveSequence(message.seq) || !isPosition(message.positionMs)) {
          protocolFailure(Error('Native protocol invalid fact'))
          return
        }
        if (message.type === 'end' &&
            !['eof', 'stop', 'error'].includes(String(message.reason))) {
          protocolFailure(Error('Native protocol invalid end reason'))
          return
        }
        // Bind facts to the load context that produced them before filtering.
        if (!active || message.session !== session || message.loadId !== loadId) return
        // Older/repeated facts cannot rewind or duplicate a host sequence.
        if (message.seq <= lastSeq) return
        if (terminal) return
        lastSeq = message.seq
        const ms = message.positionMs
        if (message.type === 'started') {
          onEvent?.({ session, seq: message.seq, kind: 'started', ms })
        } else if (message.type === 'progress') {
          onEvent?.({ session, seq: message.seq, kind: 'progress', ms })
        } else if (message.type === 'paused') {
          onEvent?.({ session, seq: message.seq, kind: 'paused', ms })
        } else {
          terminal = true
          clearStopTimer()
          if (message.reason === 'eof') {
            onEvent?.({ session, seq: message.seq, kind: 'ended', ms })
          } else if (message.reason === 'stop') {
            onEvent?.({ session, seq: message.seq, kind: 'stopped', ms })
          } else {
            const errorMessage = typeof message.error === 'string' && message.error
              ? message.error : 'Native playback failed'
            onEvent?.({
              session, seq: message.seq, kind: 'error', ms, error: Error(errorMessage),
            })
          }
        }
        return
      }
      default:
        protocolFailure(Error('Native protocol unknown type'))
    }
  }

  function sendCommand(type: 'open' | 'seek' | 'stop', payload: ProtocolMessage): Promise<void> {
    if (!hostProcess || !hostProcess.stdin.writable || disposed || hostClosed) {
      return Promise.reject(Error('Native host unavailable'))
    }
    const requestId = `r${++requestCounter}`
    return new Promise<void>((resolve, reject) => {
      const ackTimer = setTimeout(() => {
        if (!pendingCommands.delete(requestId)) return
        reject(Error(`Native command timed out: ${type}`))
      }, ackTimeoutMs)
      pendingCommands.set(requestId, { resolve, reject, timer: ackTimer, kind: type })
      const line = JSON.stringify({
        v: NATIVE_PROTOCOL_VERSION, type, requestId, ...payload,
      }) + '\n'
      try {
        hostProcess!.stdin.write(line, 'utf8', error => {
          if (error) protocolFailure(error)
        })
      } catch (error) {
        clearTimeout(ackTimer)
        pendingCommands.delete(requestId)
        reject(error)
      }
    })
  }

  async function check(): Promise<void> {
    if (disposed) throw Error('Player engine disposed')
    if (ready && hostProcess && !hostClosed) return
    if (hostProcess) throw Error('Native host is not available')
    const hostCommand = options.command ?? process.env.NOPPA_NATIVE_HOST ??
      fileURLToPath(new URL('../../.temp/native/native-lab.exe', import.meta.url))
    const hostArgs = options.args ?? ['--bridge']
    let spawnedHost: ChildProcessWithoutNullStreams
    try {
      // The trusted host is launched directly without a shell or command text.
      spawnedHost = spawn(hostCommand, hostArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        env: options.env ?? process.env,
        cwd: options.cwd,
      }) as ChildProcessWithoutNullStreams
    } catch (error) {
      throw error
    }
    hostProcess = spawnedHost
    lineFramer = new LineFramer()
    exitPromise = new Promise<void>(resolve => { resolveExit = resolve })
    spawnedHost.on('error', error => {
      if (readyWaiter) failHandshake(error)
      else if (active && !terminal && !disposed) failSession(error)
    })
    // Diagnostics are discarded by default. In test observation mode only the
    // host's sanitized "observe " lines are forwarded to the CLI stderr tap.
    if (process.env.NOPPA_OBSERVE === '1') {
      const hostDiagnostics = createInterface({ input: spawnedHost.stderr })
      hostDiagnostics.on('line', line => {
        if (!line.startsWith('observe ')) return
        try {
          process.stderr.write('noppa-host-observe ' + line.slice('observe '.length) + '\n')
        } catch {
          // Observation must never affect playback or command completion.
        }
      })
    } else {
      spawnedHost.stderr.resume()
    }
    spawnedHost.on('close', (code, signal) => handleHostClose(code, signal))
    spawnedHost.stdin.on('error', error => {
      if (!disposed) protocolFailure(error)
    })
    spawnedHost.stdout.on('data', (chunk: Buffer) => {
      if (disposed || protocolBroken) return
      try {
        for (const line of lineFramer!.feed(chunk)) {
          if (protocolBroken) break
          handleMessage(line)
        }
      } catch (error) {
        protocolFailure(error instanceof Error ? error : Error(String(error)))
      }
    })
    spawnedHost.stdout.on('end', () => {
      if (disposed) return
      try { lineFramer?.end() } catch (error) {
        protocolFailure(error instanceof Error ? error : Error(String(error)))
        return
      }
      if (readyWaiter) {
        failHandshake(Error('Native host closed stdout before ready'))
      } else if (active && !terminal) {
        failSession(Error('Native host closed stdout without terminal fact'))
      }
    })
    return new Promise<void>((resolve, reject) => {
      const handshakeTimer = setTimeout(() => {
        failHandshake(Error('Native host handshake timed out'))
      }, handshakeTimeoutMs)
      readyWaiter = { resolve, reject, timer: handshakeTimer }
    })
  }

  function requestStop(): void {
    if (disposed || !active || terminal || stopRequested) return
    stopRequested = true
    // The host's UI timer might stall before its own stop timeout runs, so the
    // parent independently bounds the wait from stop request to a terminal fact.
    stopTimer = setTimeout(() => {
      stopTimer = undefined
      if (!disposed && !terminal) failSession(Error('Native stop timed out'))
    }, stopTerminalMs)
    void sendCommand('stop', {}).catch(error => {
      if (!disposed && !terminal) failSession(error)
    })
  }

  return {
    check,
    async open(request: EngineOpenRequest, events: (event: EngineEvent) => void) {
      if (disposed) throw Error('Player engine disposed')
      if (!ready || !hostProcess || hostClosed) throw Error('Native host not ready')
      session = request.session
      // Every open gets a fresh load id so late facts from an old load are dropped.
      loadId = randomUUID()
      lastSeq = 0
      active = true
      terminal = false
      stopRequested = false
      protocolBroken = false
      clearStopTimer()
      onEvent = events
      if (!sigintHandler) {
        sigintHandler = () => { requestStop() }
        process.on('SIGINT', sigintHandler)
      }
      try {
        await sendCommand('open', {
          session, loadId, path: request.path, resumeMs: request.resumeMs, endMs:request.endMs,
        })
      } catch (error) {
        throw error
      }
    },
    seek(positionMs: number) {
      if (disposed || !active || terminal || !Number.isSafeInteger(positionMs) || positionMs < 0) return
      void sendCommand('seek', { ms: positionMs }).catch(error => {
        if (!disposed && !terminal) failSession(error)
      })
    },
    stop: requestStop,
    dispose() {
      if (disposing) return disposing
      disposed = true
      clearStopTimer()
      if (sigintHandler) {
        process.off('SIGINT', sigintHandler)
        sigintHandler = undefined
      }
      rejectPending(Error('Playback disposed'))
      const activeHost = hostProcess
      if (activeHost) {
        // Parent EOF is a stop request for the host; wait briefly for a clean exit.
        try { activeHost.stdin.end() } catch { /* stdin may already be gone */ }
      }
      disposing = (async () => {
        if (!activeHost || hostClosed) return
        await waitForExit(exitTimeoutMs)
        if (!hostClosed && activeHost.exitCode === null) {
          try { activeHost.kill() } catch { /* already gone */ }
          await waitForExit(exitTimeoutMs)
        }
      })().finally(() => {
        lineFramer = undefined
        if (activeHost) {
          activeHost.stdout.removeAllListeners()
          activeHost.stderr.removeAllListeners()
          activeHost.stdin.removeAllListeners()
          activeHost.removeAllListeners()
        }
        hostProcess = undefined
        resolveExit = undefined
        exitPromise = undefined
        onEvent = undefined
      })
      return disposing
    },
  }

  async function waitForExit(timeoutMs: number): Promise<void> {
    if (!exitPromise || hostClosed) return
    let exitTimer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        exitPromise,
        new Promise<void>(resolve => {
          exitTimer = setTimeout(resolve, timeoutMs)
        }),
      ])
    } finally {
      if (exitTimer) clearTimeout(exitTimer)
    }
  }
}
