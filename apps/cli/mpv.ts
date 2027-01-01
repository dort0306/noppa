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
  ready?: (pid: number, send: (...command: unknown[]) => void) => void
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
  let child: ChildProcess | undefined
  let socket: Socket | undefined
  let channel: string | undefined
  let lines: Interface | undefined
  let startup: NodeJS.Timeout | undefined
  let failure: Error | undefined
  let exited: Promise<void> | undefined
  let stopSignal: (() => void) | undefined
  let onEvent: ((event: EngineEvent) => void) | undefined
  let send: (...command: unknown[]) => void = () => {}
  let session = ''
  let seq = 0
  let ms = 0
  let resumeMs = 0
  let loaded = false
  let resumed = false
  let ended = false
  let disposed = false
  let closing = false
  // Test-only property taps stay disabled unless the CLI explicitly opts in.
  const observeProperties = process.env.NOPPA_OBSERVE === '1' && !process.env.NOPPA_IPC

  const emit = (kind: EngineEvent['kind'], detail: { ms?: number; error?: Error } = {}) => {
    if (closing || disposed || !onEvent) return
    const event: EngineEvent = { session, seq: ++seq, kind }
    if (detail.ms !== undefined) event.ms = detail.ms
    if (detail.error !== undefined) event.error = detail.error
    onEvent(event)
  }

  async function cleanup(): Promise<void> {
    if (disposed) return
    disposed = true
    closing = true
    clearTimeout(startup)
    startup = undefined
    if (stopSignal) {
      process.off('SIGINT', stopSignal)
      stopSignal = undefined
    }
    const proc = child
    // The Lua transport cannot receive a quit command; stop it directly before waiting.
    if (channel && proc && proc.exitCode === null) proc.kill()
    try {
      socket?.end('{"command":["quit"]}\n')
    } catch {
      // The pipe may already be gone after a crash; the kill timer below is the fallback.
    }
    const timer = setTimeout(() => {
      if (proc && proc.exitCode === null) proc.kill()
    }, 1500)
    if (exited) await exited
    clearTimeout(timer)
    socket?.destroy()
    socket = undefined
    lines?.close()
    lines = undefined
    if (channel) rmSync(channel, { recursive: true, force: true })
    channel = undefined
    // Drop listeners so a finished engine cannot keep the parent alive or emit facts.
    proc?.removeAllListeners()
    child = undefined
    exited = undefined
    onEvent = undefined
  }

  async function readEvents(): Promise<void> {
    const input = lines
    if (!input) return
    try {
      for await (const line of input) {
        if (disposed) break
        const msg = JSON.parse(line)
        if (msg.error && msg.error !== 'success') throw Error('mpv: ' + msg.error)
        if (msg.event === 'file-loaded') {
          clearTimeout(startup)
          startup = undefined
          loaded = true
          continue
        }
        if (msg.event === 'end-file') {
          if (!loaded || !['eof', 'stop', 'quit'].includes(msg.reason)) throw Error('Playback failed')
          if (ended) return
          ended = true
          emit(msg.reason === 'eof' ? 'ended' : 'stopped', { ms })
          return
        }
        if (!loaded || msg.event !== 'property-change') continue
        // Native JSON IPC can expose track ids without adding a command channel.
        if (observeProperties && (msg.name === 'aid' || msg.name === 'sid')) {
          try {
            process.stderr.write('noppa-observe ' + JSON.stringify({
              event: 'property', engine: 'mpv', name: msg.name, value: msg.data, at: Date.now(),
            }) + '\n')
          } catch {
            // Observation is best-effort and must not disturb the player loop.
          }
        }
        // Report raw facts; the controller owns throttling and persistence.
        if (msg.name === 'time-pos' && Number.isFinite(msg.data)) {
          const next = Math.max(0, Math.round(msg.data * 1000))
          // Ignore mpv's initialization zero until resume positioning yields a usable sample.
          if (!resumed) {
            if (resumeMs > 0 && next === 0) continue
            resumed = true
            emit('started')
          }
          ms = next
          emit('progress', { ms })
        }
        if (msg.name === 'pause' && typeof msg.data === 'boolean') {
          // Pause is a fact; resume reuses the started handshake to return to playing.
          if (!resumed) continue
          if (msg.data) emit('paused', { ms })
          else emit('started')
        }
      }
      // EOF without end-file means the process died instead of finishing the media.
      if (!loaded || !ended) throw failure ?? Error('mpv disconnected before end-file')
    } catch (error) {
      if (disposed || closing || ended) return
      const cause = error instanceof Error ? error : Error(String(error))
      emit('error', { ms, error: failure ?? cause })
    }
  }

  return {
    check: checkMpv,
    async open(request: EngineOpenRequest, events: (event: EngineEvent) => void) {
      if (disposed) throw Error('Player engine disposed')
      session = request.session
      onEvent = events
      seq = 0
      ms = request.resumeMs
      resumeMs = request.resumeMs
      loaded = false
      resumed = false
      ended = false
      failure = undefined
      const name = 'noppa-' + randomUUID()
      const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name)
      // The Lua bridge is only chosen when requested; it uses stdout instead of a socket.
      channel = process.env.NOPPA_IPC === 'lua' ? mkdtempSync(join(tmpdir(), 'noppa-ipc-')) : undefined
      const proc = child = spawn(process.env.NOPPA_MPV || 'mpv', [
        '--no-config', '--idle=yes', '--no-terminal',
        channel ? '--script=' + fileURLToPath(new URL('./bridge.lua', import.meta.url)) : '--input-ipc-server=' + endpoint,
        '--start=' + request.resumeMs / 1000,
        ...(request.endMs!=null?['--end='+request.endMs/1000]:[]),
        ...(options.headless ? ['--vo=null', '--ao=null'] : []),
      ], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, NOPPA_CHANNEL: channel },
        windowsHide: true,
      })
      proc.on('error', error => { failure = error })
      exited = new Promise<void>(resolve => proc.once('close', () => resolve()))
      try {
        // The named pipe appears asynchronously after process creation.
        for (let i = 0; !channel && i < 100 && !failure && proc.exitCode === null; i++) {
          const candidate = createConnection(endpoint)
          const connected = await new Promise<boolean>(resolve => {
            candidate.once('connect', () => resolve(true))
            candidate.once('error', () => resolve(false))
          })
          if (connected) { socket = candidate; break }
          candidate.destroy()
          await wait(50)
        }
        if (!socket && !channel) throw failure ?? Error('mpv IPC unavailable. Try NOPPA_IPC=lua with a Lua-enabled mpv build.')
        const ipc = socket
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
        let index = 0
        send = (...command: unknown[]) => {
          if (channel) {
            // Atomic publication keeps Lua from reading an incomplete JSON array.
            if (command[0] === 'observe_property') return
            const temp = join(channel, 'pending')
            writeFileSync(temp, JSON.stringify(command))
            renameSync(temp, join(channel, String(index++)))
          } else ipc!.write(JSON.stringify({ command }) + '\n')
        }
        stopSignal = () => send('stop')
        process.on('SIGINT', stopSignal)
        // A build without Lua support may remain idle forever after ignoring the script.
        startup = setTimeout(() => proc.kill(), 30000)
        lines = createInterface({ input: ipc ?? proc.stdout! })
        // A disappearing pipe during window close can emit EPIPE on the
        // readline interface; capture it so it becomes a normal read failure
        // instead of an unhandled EventEmitter error.
        lines.on('error', error => {
          failure = failure ?? (error instanceof Error ? error : Error(String(error)))
          lines?.close()
        })
        ipc?.on('close', () => lines?.close())
        send('observe_property', 1, 'time-pos')
        send('observe_property', 2, 'pause')
        if (observeProperties) {
          send('observe_property', 3, 'aid')
          send('observe_property', 4, 'sid')
        }
        send('loadfile', request.path)
        options.ready?.(proc.pid!, send)
        emit('ready')
        // Read facts in the background; open() resolves once commands can be sent.
        void readEvents()
      } catch (error) {
        await cleanup()
        throw error
      }
    },
    seek(position: number) {
      send('seek', position / 1000, 'absolute+exact')
    },
    stop() {
      send('stop')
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
  const controller = new PlaybackController({
    engine: createMpvEngine(options),
    library: {
      plan: () => { throw Error('plan was already created') },
      report: (_session, _seq, kind, ms) => {
        report(kind, ms)
        return true
      },
    },
  })
  await controller.open(plan)
}
