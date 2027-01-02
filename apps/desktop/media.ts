import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { EngineEvent, EngineOpenRequest, PlaybackEngine } from '../../packages/core/controller.ts'

/** One capability per load, including transitions within the same Core session. */
export class MediaEngine implements PlaybackEngine {
  readonly key = randomUUID()
  request?: EngineOpenRequest
  private emit?: (event: EngineEvent) => void
  private seq = 0

  open(request: EngineOpenRequest, emit: (event: EngineEvent) => void) {
    this.request = request
    this.emit = emit
  }

  describe() {
    if (!this.request) return
    const {path, resumeMs, endMs, startMs} = this.request
    const suffix = extname(path).toLowerCase()
    return {key:this.key, resumeMs, endMs, startMs, media:this.key + (/^\.[a-z0-9]+$/.test(suffix) ? suffix : '')}
  }

  fact(kind:string, ms?:number) {
    if (!this.request || !this.emit || !['started','progress','paused','ended','error','stopped'].includes(kind)) return false
    if (ms !== undefined && (!Number.isSafeInteger(ms) || ms < 0)) return false
    this.emit({session:this.request.session, seq:++this.seq, kind:kind as EngineEvent['kind'], ms})
    return true
  }

  // The renderer seeks within the current file. Never interpret item time as file time.
  seek() { throw Error('Item seek unavailable') }
  stop() { this.fact('stopped') }
  dispose() { this.emit = undefined; this.request = undefined }
}

/** Inclusive byte offsets for a single HTTP range. */
export function byteRange(size:number, header?:string) {
  if (!header) return {start:0,end:size-1}
  const match = /^bytes=(\d+)-(\d*)$/.exec(header)
  if (!match) return
  const start = Number(match[1])
  const end = Math.min(size-1, match[2] ? Number(match[2]) : size-1)
  if (start <= end) return {start,end}
}
