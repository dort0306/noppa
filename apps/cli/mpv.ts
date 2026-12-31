import { fileURLToPath } from 'node:url'
import { mkdtempSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import type { Plan, EventKind } from '../../packages/core/playback.ts'

/** One private IPC endpoint per player. Headless tests retain the real playback clock. */
export async function play(plan: Plan, report: (kind: EventKind, ms: number) => void,
  options: {headless?: boolean, ready?: (pid: number, send: (...args: unknown[]) => void) => void} = {}) {
  const name = 'noppa-' + randomUUID()
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(),name)
  const channel = process.env.NOPPA_IPC==='lua' ? mkdtempSync(join(tmpdir(),'noppa-ipc-')) : undefined
  const child = spawn(process.env.NOPPA_MPV || 'mpv', [
    '--no-config','--idle=yes','--no-terminal',channel ? '--script='+fileURLToPath(new URL('./bridge.lua',import.meta.url)) : '--input-ipc-server=' + endpoint,
    '--start=' + plan.resumeMs / 1000, ...(options.headless ? ['--vo=null','--ao=null'] : [])
  ], {stdio:['ignore','pipe','ignore'], env:{...process.env,NOPPA_CHANNEL:channel}, windowsHide:true})
  let failure: Error | undefined
  child.on('error', e => { failure = e })
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
  let ms = plan.resumeMs
  let socket
  let startup: NodeJS.Timeout | undefined
  let stop: (() => void) | undefined
  try {
    // The pipe appears asynchronously after process creation.
    for (let i=0; !channel && i<100 && !failure && child.exitCode===null; i++) {
      const candidate = createConnection(endpoint)
      const connected = await new Promise<boolean>(resolve => {
        candidate.once('connect',()=>resolve(true))
        candidate.once('error',()=>resolve(false))
      })
      if (connected) { socket = candidate; break }
      candidate.destroy()
      await wait(50)
    }
    if (!socket && !channel) throw failure ?? Error('mpv IPC unavailable. Try NOPPA_IPC=lua with a Lua-enabled mpv build.')
    const ipc = socket
    let index = 0
    const send = (...command: unknown[]) => {
      if (channel) {
        // Atomic publication keeps Lua from reading an incomplete JSON array.
        if (command[0]==='observe_property') return
        const temp = join(channel,'pending')
        writeFileSync(temp,JSON.stringify(command))
        renameSync(temp,join(channel,String(index++)))
      } else ipc!.write(JSON.stringify({command})+'\n')
    }
    stop = () => send('stop')
    process.on('SIGINT',stop)
    // A build without Lua support may remain idle forever after ignoring the script.
    startup = setTimeout(()=>child.kill(),30000)
    const lines = createInterface({input:ipc ?? child.stdout})
    ipc?.on('close',()=>lines.close())
    send('observe_property',1,'time-pos')
    send('observe_property',2,'pause')
    send('loadfile',plan.path)
    options.ready?.(child.pid!,send)
    let loaded = false
    let last = 0
    for await (const line of lines) {
      const msg = JSON.parse(line)
      if (msg.error && msg.error !== 'success') throw Error('mpv: '+msg.error)
      if (msg.event==='file-loaded') { clearTimeout(startup); loaded = true }
      if (msg.event==='end-file') {
        if (!loaded || !['eof','stop','quit'].includes(msg.reason)) throw Error('Playback failed')
        report(msg.reason==='eof' ? 'ended' : 'stopped',ms)
        return
      }
      if (!loaded || msg.event!=='property-change') continue
      // Keep the latest sample for stop, but avoid writing SQLite on every frame.
      if (msg.name==='time-pos' && Number.isFinite(msg.data)) {
        ms = Math.max(0,Math.round(msg.data*1000))
        if (Date.now()-last>=1000) {
          report('progress',ms)
          last = Date.now()
        }
      }
      if (msg.name==='pause' && msg.data===true) report('paused',ms)
    }
    throw failure ?? Error('mpv disconnected before end-file')
  } catch (error) {
    report('error',ms)
    throw error
  } finally {
    clearTimeout(startup)
    if (stop) process.off('SIGINT',stop)
    if (channel && child.exitCode===null) child.kill()
    socket?.end('{"command":["quit"]}\n')
    const timer = setTimeout(()=>child.kill(),1500)
    await exited
    clearTimeout(timer)
    socket?.destroy()
    if (channel) rmSync(channel,{recursive:true,force:true})
  }
}

