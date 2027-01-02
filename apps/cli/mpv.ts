import { fileURLToPath } from 'node:url'
import { accessSync, mkdtempSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface, type Interface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import type { EventKind, Plan } from '../../packages/core/playback.ts'
import {
  PlaybackController,
  type EngineEvent,
  type EngineOpenRequest,
  type PlaybackEngine,
} from '../../packages/core/controller.ts'

export type MpvEngineOptions = {
  headless?: boolean
  /** Test hook: exposes the raw IPC command sender once the transport is ready. */
  ready?: (processId: number, sendCommand: (...command: unknown[]) => void) => void
}

/** Verify mpv and the optional Lua bridge before plan() can replace an item's session. */
export function checkMpv(): void {
  const binary = process.env.NOPPA_MPV || 'mpv'
  if (process.env.NOPPA_IPC === 'lua') {
    // The Lua transport reads this bundled script; a missing file would stall startup.
    accessSync(fileURLToPath(new URL('./bridge.lua', import.meta.url)))
  }
  const result = spawnSync(binary, ['--version'], { stdio: 'ignore', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw Error('mpv unavailable')
}

/** External mpv adapter: JSON IPC over a pipe/socket or the Lua directory bridge. */
export function createMpvEngine(options: MpvEngineOptions = {}): PlaybackEngine {
  let mpvProcess: ChildProcess | undefined
  let socket: Socket | undefined
  let bridgeDirectory: string | undefined
  let eventReader: Interface | undefined
  let startupTimer: NodeJS.Timeout | undefined
  let processFailure: Error | undefined
  let processExit: Promise<void> | undefined
  let sigintHandler: (() => void) | undefined
  let onEvent: ((event: EngineEvent) => void) | undefined
  let sendCommand: (...command: unknown[]) => void = () => {}
  let sessionId = ''
  let eventSequence = 0
  let ms = 0
  let resumeMs = 0
  let loaded = false
  let resumed = false
  let ended = false
  let disposed = false
  let closing = false
  // Playback facts are accepted only after file-loaded, the first end-file is
  // terminal, and cleanup suppresses any event from a process that is gone.
  // Test-only property taps stay disabled unless the CLI explicitly opts in.
  const observeProperties = process.env.NOPPA_OBSERVE === '1' && !process.env.NOPPA_IPC

  const emit = (kind: EngineEvent['kind'], detail: { ms?: number; error?: Error } = {}) => {
    if (closing || disposed || !onEvent) return
    const event: EngineEvent = { session: sessionId, seq: ++eventSequence, kind }
    if (detail.ms !== undefined) event.ms = detail.ms
    if (detail.error !== undefined) event.error = detail.error
    onEvent(event)
  }

  async function cleanup(): Promise<void> {
    if (disposed) return
    disposed = true
    closing = true
    clearTimeout(startupTimer)
    startupTimer = undefined
    if (sigintHandler) {
      process.off('SIGINT', sigintHandler)
      sigintHandler = undefined
    }
    const activeProcess = mpvProcess
    // The Lua transport cannot receive a quit command; stop it directly before waiting.
    if (bridgeDirectory && activeProcess && activeProcess.exitCode === null) activeProcess.kill()
    try {
      socket?.end('{"command":["quit"]}\n')
    } catch {
      // The pipe may already be gone after a crash; the kill timer below is the fallback.
    }
    const killTimer = setTimeout(() => {
      if (activeProcess && activeProcess.exitCode === null) activeProcess.kill()
    }, 1500)
    if (processExit) await processExit
    clearTimeout(killTimer)
    socket?.destroy()
    socket = undefined
    eventReader?.close()
    eventReader = undefined
    if (bridgeDirectory) rmSync(bridgeDirectory, { recursive: true, force: true })
    bridgeDirectory = undefined
    // Drop listeners so a finished engine cannot keep the parent alive or emit facts.
    activeProcess?.removeAllListeners()
    mpvProcess = undefined
    processExit = undefined
    onEvent = undefined
  }

  async function readEvents(): Promise<void> {
    const reader = eventReader
    if (!reader) return
    try {
      for await (const line of reader) {
        if (disposed) break
        const message = JSON.parse(line)
        if (message.error && message.error !== 'success') throw Error('mpv: ' + message.error)
        if (message.event === 'file-loaded') {
          clearTimeout(startupTimer)
          startupTimer = undefined
          loaded = true
          continue
        }
        if (message.event === 'end-file') {
          if (!loaded || !['eof', 'stop', 'quit'].includes(message.reason)) throw Error('Playback failed')
          if (ended) return
          ended = true
          emit(message.reason === 'eof' ? 'ended' : 'stopped', { ms })
          return
        }
        if (!loaded || message.event !== 'property-change') continue
        // Native JSON IPC can expose track ids without adding a command channel.
        if (observeProperties && (message.name === 'aid' || message.name === 'sid')) {
          try {
            process.stderr.write('noppa-observe ' + JSON.stringify({
              event: 'property', engine: 'mpv', name: message.name, value: message.data, at: Date.now(),
            }) + '\n')
          } catch {
            // Observation is best-effort and must not disturb the player loop.
          }
        }
        // Report raw facts; the controller owns throttling and persistence.
        if (message.name === 'time-pos' && Number.isFinite(message.data)) {
          const nextMs = Math.max(0, Math.round(message.data * 1000))
          // Ignore mpv's initialization zero until resume positioning yields a usable sample.
          if (!resumed) {
            if (resumeMs > 0 && nextMs === 0) continue
            resumed = true
            emit('started')
          }
          ms = nextMs
          emit('progress', { ms })
        }
        if (message.name === 'pause' && typeof message.data === 'boolean') {
          // Pause is a fact; resume reuses the started handshake to return to playing.
          if (!resumed) continue
          if (message.data) emit('paused', { ms })
          else emit('started')
        }
      }
      // EOF without end-file means the process died instead of finishing the media.
      if (!loaded || !ended) throw processFailure ?? Error('mpv disconnected before end-file')
    } catch (error) {
      if (disposed || closing || ended) return
      const cause = error instanceof Error ? error : Error(String(error))
      emit('error', { ms, error: processFailure ?? cause })
    }
  }

  return {
    check: checkMpv,
    async open(request: EngineOpenRequest, events: (event: EngineEvent) => void) {
      if (disposed) throw Error('Player engine disposed')
      sessionId = request.session
      onEvent = events
      eventSequence = 0
      ms = request.resumeMs
      resumeMs = request.resumeMs
      loaded = false
      resumed = false
      ended = false
      processFailure = undefined
      const pipeName = 'noppa-' + randomUUID()
      const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\' + pipeName : join(tmpdir(), pipeName)
      // The Lua bridge is only chosen when requested; it uses stdout instead of a socket.
      bridgeDirectory = process.env.NOPPA_IPC === 'lua' ? mkdtempSync(join(tmpdir(), 'noppa-ipc-')) : undefined
      const spawnedProcess = mpvProcess = spawn(process.env.NOPPA_MPV || 'mpv', [
        '--no-config', '--idle=yes', '--no-terminal',
        bridgeDirectory ? '--script=' + fileURLToPath(new URL('./bridge.lua', import.meta.url)) : '--input-ipc-server=' + endpoint,
        '--start=' + request.resumeMs / 1000,
        ...(request.endMs!=null?['--end='+request.endMs/1000]:[]),
        ...(options.headless ? ['--vo=null', '--ao=null'] : []),
      ], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, NOPPA_CHANNEL: bridgeDirectory },
        windowsHide: true,
      })
      spawnedProcess.on('error', error => { processFailure = error })
      processExit = new Promise<void>(resolve => spawnedProcess.once('close', () => resolve()))
      try {
        // The named pipe appears asynchronously after process creation.
        for (let i = 0; !bridgeDirectory && i < 100 && !processFailure && spawnedProcess.exitCode === null; i++) {
          const candidateSocket = createConnection(endpoint)
          const isConnected = await new Promise<boolean>(resolve => {
            candidateSocket.once('connect', () => resolve(true))
            candidateSocket.once('error', () => resolve(false))
          })
          if (isConnected) { socket = candidateSocket; break }
          candidateSocket.destroy()
          await wait(50)
        }
        if (!socket && !bridgeDirectory) throw processFailure ?? Error('mpv IPC unavailable. Try NOPPA_IPC=lua with a Lua-enabled mpv build.')
        const ipcSocket = socket
        // Test-only endpoint observation lets representative-media checks query
        // the same IPC properties without adding a product command channel.
        if (observeProperties) {
          try {
            process.stderr.write('noppa-observe ' + JSON.stringify({
              event: 'ipc', engine: 'mpv', endpoint, at: Date.now(),
            }) + '\n')
          } catch {
            // Observation is best-effort and must not disturb startup.
          }
        }
        let commandIndex = 0
        sendCommand = (...command: unknown[]) => {
          if (bridgeDirectory) {
            // Atomic publication keeps Lua from reading an incomplete JSON array.
            if (command[0] === 'observe_property') return
            const stagingPath = join(bridgeDirectory, 'pending')
            writeFileSync(stagingPath, JSON.stringify(command))
            renameSync(stagingPath, join(bridgeDirectory, String(commandIndex++)))
          } else ipcSocket!.write(JSON.stringify({ command }) + '\n')
        }
        sigintHandler = () => sendCommand('stop')
        process.on('SIGINT', sigintHandler)
        // A build without Lua support may remain idle forever after ignoring the script.
        startupTimer = setTimeout(() => spawnedProcess.kill(), 30000)
        eventReader = createInterface({ input: ipcSocket ?? spawnedProcess.stdout! })
        // A disappearing pipe during window close can emit EPIPE on the
        // readline interface; capture it so it becomes a normal read failure
        // instead of an unhandled EventEmitter error.
        eventReader.on('error', error => {
          processFailure = processFailure ?? (error instanceof Error ? error : Error(String(error)))
          eventReader?.close()
        })
        ipcSocket?.on('close', () => eventReader?.close())
        sendCommand('observe_property', 1, 'time-pos')
        sendCommand('observe_property', 2, 'pause')
        if (observeProperties) {
          sendCommand('observe_property', 3, 'aid')
          sendCommand('observe_property', 4, 'sid')
        }
        sendCommand('loadfile', request.path)
        options.ready?.(spawnedProcess.pid!, sendCommand)
        emit('ready')
        // Read facts in the background; open() resolves once commands can be sent.
        void readEvents()
      } catch (error) {
        await cleanup()
        throw error
      }
    },
    seek(position: number) {
      sendCommand('seek', position / 1000, 'absolute+exact')
    },
    stop() {
      sendCommand('stop')
    },
    dispose: cleanup,
  }
}

/**
 * Legacy entry point kept for existing callers and real-mpv tests. The plan was
 * created by the caller, so this path skips engine.check() and plan(); CLI
 * playback goes through PlaybackController.open(item) to enforce both.
 */
export async function play(plan: Plan, report: (kind: EventKind, ms: number) => void,
  options: MpvEngineOptions = {}) {
  const playbackController = new PlaybackController({
    engine: createMpvEngine(options),
    library: {
      plan: () => { throw Error('plan was already created') },
      report: (_session, _seq, kind, ms) => {
        report(kind, ms)
        return true
      },
    },
  })
  await playbackController.open(plan)
}
