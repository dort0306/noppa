import type { EventKind, Plan } from './playback.ts'

export type PlaybackState = 'opening' | 'playing' | 'paused' | 'closing' | 'closed'

/**
 * A fact produced by a player engine. Engines number events where they are
 * produced so transport reordering cannot change their order. `ready` and
 * `started` are handshakes only; the persisted EventKind has no started kind.
 */
export type EngineEvent = {
  session: string
  seq: number
  kind: 'ready' | 'started' | EventKind
  /** File position in milliseconds for position and terminal facts. */
  ms?: number
  /** Present on error facts when the adapter knows why playback failed. */
  error?: Error
}

export type EngineOpenRequest = {
  session: string
  path: string
  resumeMs: number
  /** Lower file-time bound in milliseconds for players with a local seek bar. */
  startMs?: number
  endMs?:number|null
}

/**
 * A player adapter opens the selected file, applies control commands, and
 * reports facts. It must never write history; Core owns persistence.
 */
export interface PlaybackEngine {
  /** Verifies the adapter and dependencies before plan() claims a session. */
  check?(): void | Promise<void>
  /** Resolves once commands can be sent; facts arrive through onEvent. */
  open(request: EngineOpenRequest, onEvent: (event: EngineEvent) => void): void | Promise<void>
  seek(ms: number): void
  stop(): void
  dispose(): void | Promise<void>
}

/** The subset of Library the controller needs; Library stays the persistence owner. */
export type PlaybackLibrary = {
  plan(item: string,timeline?:string): Plan
  report(session: string, seq: number, kind: EventKind, ms: number,binding?:string,seekBinding?:string): boolean | void
}

export type PlaybackControllerOptions = {
  engine: PlaybackEngine
  makeEngine?:()=>PlaybackEngine
  timeline?:string
  library: PlaybackLibrary
  /** Approximate periodic checkpoint interval while playing; default 1000 ms. */
  progressIntervalMs?: number
  /** Injectable clock for deterministic throttling tests. */
  now?: () => number
  onStateChange?: (state: PlaybackState) => void
  onError?: (error: unknown) => void
}

/**
 * Drives one player session: it validates the chosen engine, asks Core for a
 * single plan, gates initialization facts until resume positioning settles,
 * maps engine-numbered facts to Core sequence numbers, and throttles writes.
 * Terminal handling and resource release happen once; failures close the
 * session instead of silently creating another session or switching engines.
 */
export class PlaybackController {
  private readonly options: PlaybackControllerOptions
  private readonly interval: number
  private readonly now: () => number
  private currentState: PlaybackState = 'closed'
  private plan: Plan | undefined
  private opened = false
  private disposed = false
  private closing = false
  private closed = false
  private closeTask: Promise<void> | undefined
  private engineRelease: Promise<unknown> | undefined
  private cancelResolve: ((value: 'cancelled') => void) | undefined
  private readonly cancelled = new Promise<'cancelled'>(resolve => {
    this.cancelResolve = resolve
  })
  private coreSeq = 0
  private loadId=0
  private engineSeq = 0
  private lastValidMs: number | undefined
  private lastCommitAt = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private settle: { resolve: () => void; reject: (error: unknown) => void } | undefined
  private pending: Promise<void> = Promise.resolve()

  constructor(options: PlaybackControllerOptions) {
    this.options = {...options}
    this.interval = options.progressIntervalMs ?? 1000
    this.now = options.now ?? Date.now
  }

  get state(): PlaybackState {
    return this.currentState
  }

  get session(): string | undefined {
    return this.plan?.session
  }

  /**
   * Opens an item through one plan() call after engine.check(), or an already
   * created Plan used by the legacy play() wrapper. Resolves on normal terminal
   * facts (ended/stopped) and rejects on failures.
   */
  open(target: string | Plan): Promise<void> {
    if (this.opened) return Promise.reject(Error('Playback already opened'))
    if (this.disposed || this.closing || this.closed) return Promise.reject(Error('Playback disposed'))
    this.opened = true
    // Bind the public promise before any await. engine.open() may never return,
    // so dispose() must settle the exact promise callers already hold.
    this.pending = new Promise<void>((resolve, reject) => {
      this.settle = { resolve, reject }
    })
    void this.runOpen(target).catch(error => {
      // Local settlement fallback: an unexpected orchestration error still
      // rejects the public request instead of leaking an unhandled promise.
      this.settle?.reject(error)
    })
    return this.pending
  }

  private async runOpen(target: string | Plan): Promise<void> {
    let plan: Plan
    try {
      if (typeof target === 'string') {
        // Validate the chosen adapter before plan() replaces the item's session ownership.
        await this.checkEngine()
        if (this.disposed || this.closing || this.closed) throw Error('Playback disposed')
        plan = this.options.library.plan(target,this.options.timeline)
      } else {
        plan = target
      }
    } catch (error) {
      // Explicit disposal owns cancellation even if a pending check settles late.
      if (this.disposed) {
        await this.releaseEngine()
        this.settle?.reject(Error('Playback disposed'))
        return
      }
      // check/plan failures happen before a new session is opened or history is
      // written. Release any resources acquired by check exactly once and keep
      // the original error so a previously owned session stays reportable.
      const releaseError = await this.releaseEngine()
      if (releaseError !== undefined) this.options.onError?.(releaseError)
      this.closed = true
      this.setState('closed')
      this.settle?.reject(error)
      return
    }
    if (this.disposed || this.closing || this.closed) {
      await this.releaseEngine()
      this.settle?.reject(Error('Playback disposed'))
      return
    }
    this.plan = plan
    // The first valid sample saves immediately; later commits follow the interval.
    this.lastCommitAt = this.now() - this.interval
    this.setState('opening')
    try {
      await this.load(plan)
    } catch (error) {
      // Setup failed before any terminal fact. Persist an error state (Core keeps
      // the checkpoint) and release the engine without retrying or switching.
      if (!this.closing && !this.disposed) {
        this.startClose({ write: { kind: 'error', ms: this.lastValidMs ?? plan.resumeMs }, error })
      }
    }
  }

  private load(plan:Plan) {
    const generation=++this.loadId
    const part=plan.parts?.[plan.index??0]
    return this.options.engine.open({
      session:plan.session,path:plan.path,resumeMs:plan.resumeMs,
      ...(part?.startMs ? {startMs:part.startMs} : {}),
      ...(part?.endMs!=null?{endMs:part.endMs}:{})
    },event=>{ if (generation===this.loadId) this.handleEvent(event) })
  }

  /** Invalidate old callbacks before awaiting disposal. Core has already saved this anchor. */
  private async changePart(index:number,offset:number) {
    const plan=this.plan!
    const part=plan.parts![index]
    this.loadId++
    this.clearTimer()
    this.setState('opening')
    this.lastValidMs=undefined
    this.engineSeq=0
    plan.index=index
    plan.path=part.path
    plan.resumeMs=part.startMs+offset
    try {
      const error=await this.releaseEngine()
      if (error) throw error
      if (this.closing || this.closed) return
      if (!part.path || !this.options.makeEngine) throw Error('Next part unavailable')
      this.options.engine=this.options.makeEngine()
      this.engineRelease=undefined
      await this.checkEngine()
      if (!this.closing && !this.closed) await this.load(plan)
    } catch(error) {
      if (!this.closing) this.startClose({write:{kind:'error',ms:plan.resumeMs},error})
    }
  }

  /** Forward a validated position in milliseconds to the selected engine. */
  seek(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 0) throw Error('Invalid position')
    if (this.closing || this.currentState === 'opening' || this.currentState === 'closed') return
    const plan=this.plan!
    if (plan.parts) {
      for (const [i,p] of plan.parts.entries()) {
        if (p.endMs===null && i<plan.parts.length-1) throw Error('Unknown part duration')
        const duration=p.endMs===null?Infinity:p.endMs-p.startMs
        if (ms<duration) {
          if (i===plan.index) return this.options.engine.seek(p.startMs+ms)
          const ok=this.options.library.report(plan.session,++this.coreSeq,'progress',ms,
            plan.parts[plan.index!].binding,p.binding)
          if (ok===false) throw Error('Stale plan')
          void this.changePart(i,ms)
          return
        }
        ms-=duration
      }
      throw Error('Seek outside timeline')
    }
    this.options.engine.seek(ms)
  }

  /** Ask the player to stop; the engine reports the resulting terminal fact. */
  stop(): void {
    if (this.closing || this.currentState === 'closed') return
    this.options.engine.stop()
  }

  /** Force-release the engine and timers; an unfinished open() rejects. */
  async dispose(): Promise<void> {
    if (this.closed) return
    if (this.closeTask) return this.closeTask
    this.disposed = true
    this.closing = true
    this.clearTimer()
    this.cancelResolve?.('cancelled')
    // Abort any check wait immediately; late check results must not claim a session.
    this.settle?.reject(Error('Playback disposed'))
    if (this.currentState !== 'closed') this.setState('closing')
    this.closeTask = (async () => {
      const disposeError = await this.releaseEngine()
      if (disposeError !== undefined) this.options.onError?.(disposeError)
      this.closed = true
      this.setState('closed')
    })()
    return this.closeTask
  }

  /** Run the adapter check while allowing explicit disposal to cancel the wait. */
  private async checkEngine(): Promise<void> {
    const check = this.options.engine.check
    if (!check) return
    const run = (async () => {
      if (this.disposed || this.closing) return { status: 'cancelled' as const }
      try {
        await check.call(this.options.engine)
        return { status: 'ok' as const }
      } catch (error) {
        return { status: 'error' as const, error }
      }
    })()
    const outcome = await Promise.race([run, this.cancelled])
    if (outcome === 'cancelled' || this.disposed) throw Error('Playback disposed')
    if (outcome.status === 'error') throw outcome.error
  }

  /** Release the engine at most once across success, failure and explicit disposal. */
  private releaseEngine(): Promise<unknown> {
    if (!this.engineRelease) {
      this.engineRelease = (async () => {
        try {
          await this.options.engine.dispose()
          return undefined
        } catch (error) {
          return error
        }
      })()
    }
    return this.engineRelease
  }

  private handleEvent(event: EngineEvent): void {
    if (!this.plan || this.closing || this.closed) return
    // Filter by session and engine sequence before Core numbering, so stale
    // sessions and reordered duplicates cannot claim a new Core sequence.
    if (event.session !== this.plan.session) return
    if (!Number.isSafeInteger(event.seq) || event.seq <= this.engineSeq) return
    this.engineSeq = event.seq
    switch (event.kind) {
      case 'ready':
        // Process/IPC ready handshake only; resume positioning is still pending.
        return
      case 'started':
        if (this.currentState === 'opening' || this.currentState === 'paused') this.setState('playing')
        return
      case 'progress': {
        if (!this.isPosition(event.ms)) return
        // Initialization samples before the resume handshake must not overwrite history.
        if (this.currentState === 'opening') return
        if (this.currentState !== 'playing' && this.currentState !== 'paused') return
        this.lastValidMs = event.ms
        // While paused, keep the latest fact but do not schedule periodic writes.
        if (this.currentState === 'playing') this.scheduleProgress()
        return
      }
      case 'paused': {
        if (!this.isPosition(event.ms)) return
        if (this.currentState === 'opening') return
        if (this.currentState !== 'playing' && this.currentState !== 'paused') return
        this.lastValidMs = event.ms
        this.clearTimer()
        this.setState('paused')
        this.commit('paused', event.ms)
        return
      }
      case 'ended':
      case 'stopped':
      case 'error':
        this.handleTerminal(event.kind, event)
        return
    }
  }

  private handleTerminal(kind: 'ended' | 'stopped' | 'error', event: EngineEvent): void {
    const plan = this.plan!
    const hasSample = this.lastValidMs !== undefined
    let finalKind: EventKind = kind
    let ms: number
    let error: unknown

    if (kind === 'error') {
      ms = hasSample ? this.lastValidMs! : plan.resumeMs
      error = event.error ?? Error('Playback failed')
    } else if (kind === 'ended') {
      if (!hasSample) {
        // An EOF without a confirmed sample must not mark the item watched or clear its checkpoint.
        finalKind = 'error'
        ms = plan.resumeMs
        error = Error('Playback ended before a valid position')
      } else {
        ms = this.isPosition(event.ms) ? event.ms : this.lastValidMs!
      }
    } else {
      // A normal stop commits the final valid sample; before any sample it writes
      // back the previous checkpoint, never an initialization zero.
      ms = hasSample ? (this.isPosition(event.ms) ? event.ms : this.lastValidMs!) : plan.resumeMs
    }
    if (finalKind==='ended' && plan.parts && plan.index!+1<plan.parts.length) {
      const result=this.write('ended',ms)
      if (result.accepted) void this.changePart(plan.index!+1,0)
      else this.startClose({error:result.error??Error('Unexpected part end')})
      return
    }
    this.startClose({ write: { kind: finalKind, ms }, error })
  }

  private startClose(outcome: { write?: { kind: EventKind; ms: number }; error?: unknown }): void {
    if (this.closeTask) return
    this.closing = true
    this.clearTimer()
    this.setState('closing')
    this.closeTask = this.finish(outcome)
  }

  private async finish(outcome: { write?: { kind: EventKind; ms: number }; error?: unknown }): Promise<void> {
    let error = outcome.error
    if (outcome.write) {
      const result = this.write(outcome.write.kind, outcome.write.ms)
      if (result.error !== undefined) {
        // A failed terminal write is reported and closed, never retried.
        this.options.onError?.(result.error)
        error = result.error
      }
    }
    const disposeError = await this.releaseEngine()
    if (disposeError !== undefined) {
      this.options.onError?.(disposeError)
      error = error ?? disposeError
    }
    this.closed = true
    this.setState('closed')
    if (error !== undefined) this.settle?.reject(error)
    else this.settle?.resolve()
  }

  /** Assigns the next Core sequence only after session and engine-sequence filtering. */
  private write(kind: EventKind, ms: number): { accepted: boolean; error?: unknown } {
    if (!this.plan) return { accepted: false }
    try {
      const part=this.plan.parts?.[this.plan.index??0]
      const offset=ms-(part?.startMs??0)
      if (offset<0 && kind!=='error') return {accepted:false,error:kind==='ended'?Error('Early EOF'):undefined}
      const accepted = this.options.library.report(this.plan.session, ++this.coreSeq, kind,
        Math.max(0,offset),part?.binding)
      if (accepted===false && kind==='ended' && part?.endMs!=null)
        return {accepted:false,error:Error('Unexpected segment end')}
      this.lastCommitAt = this.now()
      // Core returning false means stale or duplicate: the event is never resent.
      return { accepted: accepted !== false }
    } catch (error) {
      return { accepted: false, error }
    }
  }

  private commit(kind: 'progress' | 'paused', ms: number): void {
    const result = this.write(kind, ms)
    if (result.error === undefined) return
    // Persistence failure: surface it once and close; do not retry the write.
    this.options.onError?.(result.error)
    this.startClose({ error: result.error })
  }

  private scheduleProgress(): void {
    if (this.timer) return
    const elapsed = this.now() - this.lastCommitAt
    if (elapsed >= this.interval) {
      this.commit('progress', this.lastValidMs!)
      return
    }
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.closing || this.currentState !== 'playing' || this.lastValidMs === undefined) return
      this.commit('progress', this.lastValidMs)
    }, this.interval - elapsed)
  }

  private clearTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private isPosition(ms: number | undefined): ms is number {
    return ms !== undefined && Number.isSafeInteger(ms) && ms >= 0
  }

  private setState(next: PlaybackState): void {
    if (this.currentState === next) return
    this.currentState = next
    try {
      this.options.onStateChange?.(next)
    } catch (error) {
      this.options.onError?.(error)
    }
  }
}
