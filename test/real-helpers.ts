import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { TestContext } from 'node:test'
import { Library } from '../packages/core/index.ts'

export const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const cliPath = join(repoRoot, 'apps', 'cli', 'main.ts')
const ctrlCScript = join(repoRoot, 'test', 'win-send-ctrl-c.ps1')
const windowScript = join(repoRoot, 'test', 'win-window.ps1')

export type HistoryRow = {
  item: string
  asset: string
  session: string
  seq: number
  state: string
  position_ms: number
  watched: number
  [key: string]: unknown
}

export type Observed = {
  event: string
  engine?: string
  kind?: string
  seq?: number
  ms?: number
  resumeMs?: number
  at?: number
  name?: string
  value?: unknown
}

type CliResult = ReturnType<typeof spawnSync>

/** Run one short-lived CLI command in the repository with the caller's isolated env. */
export function runCli(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 60000): CliResult {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
  })
}

function requireSuccess(result: CliResult, label: string): string {
  if (result.error) throw new Error(`${label}: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`${label} exited ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
  }
  return String(result.stdout)
}

export function cliJson<T>(args: string[], env: NodeJS.ProcessEnv, label: string): T {
  return JSON.parse(requireSuccess(runCli(args, env), label)) as T
}

export function historyViaCli(env: NodeJS.ProcessEnv, item: string): HistoryRow {
  return cliJson<HistoryRow>(['history', item], env, `history ${item}`)
}

/** Verify FFmpeg exists; real acceptance must fail clearly instead of skipping. */
export function requireFfmpeg(): void {
  const check = spawnSync('ffmpeg', ['-version'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  })
  if (check.error || check.status !== 0) {
    throw new Error(
      'Real playback tests require FFmpeg on PATH. Install FFmpeg or add its bin directory before enabling them.',
    )
  }
}

export function requireExternalMpv(env: NodeJS.ProcessEnv): string {
  requireFfmpeg()
  const mpv = env.NOPPA_MPV || 'mpv'
  const check = spawnSync(mpv, ['--version'], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  })
  if (check.error || check.status !== 0) {
    throw new Error(
      `NOPPA_REAL is set but external mpv is unavailable (${mpv}). Set NOPPA_MPV to a verified mpv executable.`,
    )
  }
  return mpv
}

export function requireNativeReal(): void {
  requireFfmpeg()
  const host = join(repoRoot, '.temp', 'native', 'native-lab.exe')
  if (!existsSync(host)) {
    throw new Error(
      'NOPPA_NATIVE_REAL is set but .temp/native/native-lab.exe is missing. ' +
      'Build the host with apps/native-lab/build.ps1 and explicit -WebSdk, -MpvDll and -VueScript paths.',
    )
  }
  if (!existsSync(join(repoRoot, '.temp', 'native', 'libmpv-2.dll'))) {
    throw new Error('NOPPA_NATIVE_REAL is set but .temp/native/libmpv-2.dll is missing.')
  }
}

/** Generate fixed-GOP synthetic media inside a disposable directory only. */
export function generateMedia(dir: string, longSeconds: number): void {
  mkdirSync(dir, { recursive: true })
  const run = (args: string[]) => {
    const result = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], {
      encoding: 'utf8', windowsHide: true, timeout: 240000,
    })
    if (result.error || result.status !== 0) {
      throw new Error(`ffmpeg failed: ${result.error?.message ?? result.stderr}`)
    }
  }
  for (const [name, seconds] of [['long.mkv', longSeconds], ['short.mkv', 4]] as const) {
    run([
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-c:v', 'mpeg4', '-q:v', '5', '-g', '10', '-keyint_min', '10',
      '-sc_threshold', '0', '-bf', '0', '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
      '-t', String(seconds), '-shortest', join(dir, name),
    ])
  }
  // The scanner trusts the extension; playback must reject this after load.
  writeFileSync(join(dir, 'broken.mkv'), 'not a decodable media stream\n')
}

export type RealFixture = {
  temp: string
  media: string
  db: string
  env: NodeJS.ProcessEnv
  long: string
  short: string
  broken: string
  runs: CliPlay[]
}

/**
 * Create a disposable catalog outside its media directory, scan it through
 * independent CLI processes, and register cleanup for only owned resources.
 */
export async function fixture(
  t: TestContext,
  longSeconds: number,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<RealFixture> {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'noppa-real-cli-')))
  const media = join(temp, 'media')
  const db = join(temp, 'library.sqlite')
  generateMedia(media, longSeconds)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...extraEnv,
    NOPPA_DB: db,
    NOPPA_OBSERVE: '1',
  }
  const source = cliJson<{ id: string }>(['add', media], env, 'add')
  const scan = cliJson<{ state: string; videos: number }>(['scan', source.id], env, 'scan')
  if (scan.state !== 'complete') throw new Error(`fixture scan was ${scan.state}`)
  const rows = cliJson<Array<{ id: string; path: string }>>(['list'], env, 'list')
  const item = (name: string) => {
    const row = rows.find(candidate => basename(candidate.path) === name)
    if (!row) throw new Error(`fixture item missing: ${name}`)
    return String(row.id)
  }
  const runs: CliPlay[] = []
  t.after(async () => {
    for (const run of runs) await run.cleanup()
    rmSync(temp, { recursive: true, force: true })
  })
  return {
    temp,
    media,
    db,
    env,
    long: item('long.mkv'),
    short: item('short.mkv'),
    broken: item('broken.mkv'),
    runs,
  }
}

function powerShellCommand(script: string, timeoutMs = 15000): string {
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
  ], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`PowerShell helper failed: ${result.stderr || result.stdout}`)
  }
  return String(result.stdout).trim()
}

function powerShellFile(file: string, args: string[], timeoutMs = 15000): void {
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args,
  ], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`PowerShell helper failed: ${result.stderr || result.stdout}`)
  }
}

function numericPid(output: string): number | undefined {
  const value = Number(output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1))
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export async function poll<T>(
  read: () => T | undefined | Promise<T | undefined>,
  timeoutMs: number,
  label: string,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const value = await read()
      if (value !== undefined) return value
    } catch (error) {
      lastError = error
    }
    await wait(intervalMs)
  }
  throw new Error(
    `Timed out after ${timeoutMs} ms waiting for ${label}` +
    (lastError instanceof Error ? `: ${lastError.message}` : ''),
  )
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export async function waitForProcessGone(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await wait(100)
  }
  return !processAlive(pid)
}

/**
 * A CLI playback process started in its own console so tests can deliver a real
 * CTRL_C_EVENT. stdout/stderr/code are redirected to disposable files; the PID
 * is resolved from the unique item id in the command line.
 */
export class CliPlay {
  readonly outPath: string
  readonly errPath: string
  readonly codePath: string
  readonly pidList = new Set<number>()
  private readonly options: {
    temp: string
    db: string
    item: string
    engine: 'mpv' | 'native'
    env: NodeJS.ProcessEnv
    label: string
    headless?: boolean
  }
  private rootPid: number | undefined
  private readonly childPids = new Map<string, number>()

  constructor(options: {
    temp: string
    db: string
    item: string
    engine: 'mpv' | 'native'
    env: NodeJS.ProcessEnv
    label: string
    headless?: boolean
  }) {
    this.options = options
    this.outPath = join(options.temp, `${options.label}.stdout.json`)
    this.errPath = join(options.temp, `${options.label}.stderr.log`)
    this.codePath = join(options.temp, `${options.label}.exit.txt`)
    const env: NodeJS.ProcessEnv = {
      ...options.env,
      NOPPA_DB: options.db,
      NOPPA_OBSERVE: '1',
    }
    if (options.headless) env.NOPPA_HEADLESS = '1'
    else delete env.NOPPA_HEADLESS
    const playArgs = ['play', options.item]
    if (options.engine === 'native') playArgs.push('--engine', 'native')
    // Disposable temp and repository paths do not contain spaces on the lab host.
    // Delayed expansion is required: %ERRORLEVEL% would otherwise be expanded
    // when the whole line is parsed, before the player has exited.
    const inner = `node apps/cli/main.ts ${playArgs.join(' ')} > ${this.outPath} 2> ${this.errPath} & echo !ERRORLEVEL! > ${this.codePath}`
    // Passing start's arguments separately avoids cmd's nested-quote parsing,
    // which otherwise treats the whole command as synchronous.
    const started = spawnSync('cmd.exe', ['/c', 'start', '""', '/min', 'cmd.exe', '/v:on', '/c', inner], {
      cwd: repoRoot,
      env,
      // Ignore inherited handles: the inner cmd stays alive while playback runs
      // and would otherwise keep spawnSync's stdio pipes open until the stop.
      stdio: 'ignore',
      windowsHide: true,
      timeout: 15000,
    })
    if (started.error || started.status !== 0) {
      throw new Error(`could not start CLI playback: ${started.error?.message ?? `cmd exit ${started.status}`}`)
    }
  }

  readStdout(): string {
    try { return readFileSync(this.outPath, 'utf8') } catch { return '' }
  }

  readStderr(): string {
    try { return readFileSync(this.errPath, 'utf8') } catch { return '' }
  }

  readExitCode(): number | undefined {
    try {
      const text = readFileSync(this.codePath, 'utf8').trim()
      if (!text) return undefined
      const value = Number(text)
      return Number.isInteger(value) ? value : undefined
    } catch {
      return undefined
    }
  }

  observed(): Observed[] {
    return this.readStderr().split(/\r?\n/).flatMap(line => {
      if (!line.startsWith('noppa-observe ')) return []
      try { return [JSON.parse(line.slice('noppa-observe '.length)) as Observed] } catch { return [] }
    })
  }

  hostObserved(): Array<Record<string, unknown>> {
    return this.readStderr().split(/\r?\n/).flatMap(line => {
      if (!line.startsWith('noppa-host-observe ')) return []
      try {
        return [JSON.parse(line.slice('noppa-host-observe '.length)) as Record<string, unknown>]
      } catch {
        return []
      }
    })
  }

  async waitForObserved(
    predicate: (event: Observed) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<Observed> {
    return this.waitForObservedAfter(0, predicate, timeoutMs, label)
  }

  /** Wait for a fact that arrives after an observation mark, not an old sample. */
  async waitForObservedAfter(
    mark: number,
    predicate: (event: Observed) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<Observed> {
    return poll(() => {
      const found = this.observed().slice(mark).find(predicate)
      if (found) return found
      const code = this.readExitCode()
      if (code !== undefined) {
        throw new Error(
          `CLI exited ${code} before ${label}; stderr:\n${this.readStderr().slice(-2000)}`,
        )
      }
      return undefined
    }, timeoutMs, label)
  }

  async waitForExit(timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
    const code = await poll(() => this.readExitCode(), timeoutMs, `CLI playback exit`)
    await wait(100)
    return { code, stdout: this.readStdout(), stderr: this.readStderr() }
  }

  async findPid(timeoutMs = 15000): Promise<number> {
    if (this.rootPid !== undefined) return this.rootPid
    const item = this.options.item
    const script =
      `$found = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ` +
      `Where-Object { $_.CommandLine -like '*${item}*' -and $_.CommandLine -like '*apps/cli/main.ts play*' } | ` +
      `Sort-Object CreationDate | Select-Object -Last 1; if ($found) { $found.ProcessId }`
    const pid = await poll(() => numericPid(powerShellCommand(script)), timeoutMs, `CLI PID ${item}`)
    this.rootPid = pid
    this.pidList.add(pid)
    return pid
  }

  async findChild(name: string, timeoutMs = 15000): Promise<number> {
    const cached = this.childPids.get(name)
    if (cached !== undefined) return cached
    const parent = await this.findPid(timeoutMs)
    const script =
      `$found = Get-CimInstance Win32_Process -Filter "ParentProcessId=${parent} AND Name='${name}'" | ` +
      `Select-Object -First 1; if ($found) { $found.ProcessId }`
    const pid = await poll(() => numericPid(powerShellCommand(script)), timeoutMs, `child ${name}`)
    this.childPids.set(name, pid)
    this.pidList.add(pid)
    return pid
  }

  async sendCtrlC(): Promise<void> {
    const pid = await this.findPid()
    powerShellFile(ctrlCScript, [String(pid)])
  }

  async closeWindow(pid: number): Promise<void> {
    powerShellFile(windowScript, [String(pid), 'close'])
  }

  async sendSeekKeys(pid: number, action: 'left' | 'right', repeat: number): Promise<void> {
    powerShellFile(windowScript, [
      String(pid), action, String(repeat),
    ])
  }

  async kill(pid: number): Promise<void> {
    try { process.kill(pid) } catch { /* already gone */ }
    if (!(await waitForProcessGone(pid, 5000))) {
      throw new Error(`owned process ${pid} did not exit`)
    }
  }

  /** Reclaim only this run's process tree; safe to call after normal exit too. */
  async cleanup(): Promise<void> {
    if (this.readExitCode() === undefined) {
      let root = this.rootPid
      if (root === undefined) {
        try { root = await this.findPid(1500) } catch { /* it may never have started */ }
      }
      if (root !== undefined) {
        spawnSync('taskkill', ['/PID', String(root), '/T', '/F'], {
          encoding: 'utf8', windowsHide: true, timeout: 10000,
        })
      }
      for (const pid of this.pidList) {
        if (!processAlive(pid)) continue
        try { process.kill(pid) } catch { /* best-effort cleanup */ }
      }
      const deadline = Date.now() + 3000
      while (Date.now() < deadline && [...this.pidList].some(processAlive)) await wait(100)
    } else {
      // A normal exit must still leave no owned player/host child alive.
      for (const pid of this.pidList) {
        if (processAlive(pid)) {
          try { process.kill(pid) } catch { /* best-effort cleanup */ }
        }
      }
    }
  }
}

/** Seed a durable checkpoint through the public Library API on a disposable DB. */
export function seedCheckpoint(db: string, item: string, ms: number): void {
  const library = new Library(db)
  try {
    const plan = library.plan(item)
    if (!library.report(plan.session, 1, 'progress', ms)) throw new Error('seed progress rejected')
    if (!library.report(plan.session, 2, 'stopped', ms)) throw new Error('seed stop rejected')
  } finally {
    library.close()
  }
}

export async function waitForHistory(
  env: NodeJS.ProcessEnv,
  item: string,
  predicate: (history: HistoryRow) => boolean,
  timeoutMs: number,
): Promise<HistoryRow> {
  return poll(() => {
    const history = historyViaCli(env, item)
    return predicate(history) ? history : undefined
  }, timeoutMs, 'history condition', 200)
}
