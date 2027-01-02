import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Outcome, Task } from './inference.ts'

export type Backend='cpu'|'cuda'
type FailureStatus=Exclude<Outcome['status'],'ok'>
type InFlightRequest={task:Task,signal:AbortSignal,finish:(outcome:Outcome)=>void}

/** A single in-flight JSONL request. One-shot diagnostics also require a clean EOF. */
export class Session {
  readonly child:ChildProcessWithoutNullStreams
  readonly backend:Backend
  readonly closed:Promise<void>
  private inFlight?:InFlightRequest
  private stopped=false
  private isReady=false
  private timeoutTimer?:NodeJS.Timeout
  private pendingBytes=Buffer.alloc(0)
  private oneShotOutcome?:Outcome
  private options:{idle:number,startup:number,request:number,ready:Record<string,unknown>,
    decode:(message:unknown,task:Task)=>Outcome}

  constructor(childProcess:ChildProcessWithoutNullStreams, selectedBackend:Backend,
    sessionOptions:Session['options']) {
    this.child=childProcess
    this.backend=selectedBackend
    this.options=sessionOptions
    this.closed=new Promise(resolve=>childProcess.once('close',exitCode=>{
      if (!this.stopped) {
        // A one-shot request is complete only after its final frame and a clean
        // EOF. Without that proof, an early exit is a backend/startup failure.
        const cleanExit=exitCode===0 && !this.pendingBytes.length && this.oneShotOutcome
        this.stop(cleanExit || {status:this.isReady?'backend':'startup'})
      }
      resolve()
    }))
    childProcess.on('error',()=>this.fail(this.isReady?'backend':'startup'))
    for (const stream of childProcess.stdio) stream?.on('error',()=>this.fail('backend'))
    // Drain stderr so a verbose native helper cannot block on a full pipe. Its
    // contents are intentionally not surfaced: they may contain local paths.
    childProcess.stderr.resume()
    childProcess.stdout.on('data',(chunk:Buffer)=>{
      if (this.stopped) return
      try { this.receive(chunk) } catch { this.fail('protocol') }
    })
  }

  get alive() { return !this.stopped }

  // An idle child must not keep a CLI invocation alive. Parent exit closes stdin.
  private reference(referenced:boolean) {
    const method=referenced?'ref':'unref'
    this.child[method]()
    for (const stream of this.child.stdio) {
      const socket=stream as typeof stream & {ref?:()=>void,unref?:()=>void}
      socket?.[method]?.()
    }
  }

  request(task:Task,signal:AbortSignal):Promise<Outcome> {
    if (!this.alive) return Promise.resolve({status:'startup'})
    if (this.inFlight) return Promise.resolve({status:'busy'})
    this.reference(true)
    clearTimeout(this.timeoutTimer)
    return new Promise(resolve=>{
      const cancelRequest=()=>this.fail('cancelled')
      this.inFlight={task,signal,finish:outcome=>{
        signal.removeEventListener('abort',cancelRequest)
        resolve(outcome)
      }}
      if (signal.aborted) return cancelRequest()
      signal.addEventListener('abort',cancelRequest,{once:true})
      if (this.isReady) this.send()
      else this.timeoutTimer=setTimeout(()=>this.fail('timeout'),this.options.startup)
    })
  }

  private send() {
    const {task,signal}=this.inFlight!
    try {
      if (signal.aborted || (task.canSend && !task.canSend())) return this.fail('cancelled')
      const requestLine=JSON.stringify({v:1,type:'review',id:task.id,revision:task.revision,raw:task.raw})
      if (Buffer.byteLength(requestLine)>65536) return this.fail('too-long')
      clearTimeout(this.timeoutTimer)
      this.timeoutTimer=setTimeout(()=>this.fail('timeout'),this.options.request)
      if (this.options.idle) this.child.stdin.write(requestLine+'\n')
      else this.child.stdin.end(requestLine+'\n')
    } catch { this.fail('backend') }
  }

  private receive(incomingChunk:Buffer) {
    if (!this.inFlight || this.oneShotOutcome) return this.fail('protocol')
    this.pendingBytes=Buffer.concat([this.pendingBytes,incomingChunk])
    const newlineIndex=this.pendingBytes.indexOf(10)
    if (newlineIndex<0 && this.pendingBytes.length<=65536) return
    // A second frame cannot be legitimate without another request.
    if (newlineIndex<0 || newlineIndex>65536 || newlineIndex+1!==this.pendingBytes.length)
      return this.fail('protocol')
    const message=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(this.pendingBytes.subarray(0,newlineIndex)))
    this.pendingBytes=Buffer.alloc(0)
    if (!this.isReady) {
      if (!Object.entries(this.options.ready).every(([field,expected])=>message[field]===expected))
        return this.fail('protocol')
      this.isReady=true
      return this.send()
    }
    const outcome=this.options.decode(message,this.inFlight.task)
    // One-shot sessions wait for EOF so a duplicate second result cannot commit.
    if (!this.options.idle) { this.oneShotOutcome=outcome; return }
    if (outcome.status!=='ok' && outcome.status!=='too-long') return this.stop(outcome)
    clearTimeout(this.timeoutTimer)
    this.inFlight.finish(outcome)
    this.inFlight=undefined
    this.reference(false)
    this.timeoutTimer=setTimeout(()=>this.close(),this.options.idle).unref()
  }

  private fail(status:FailureStatus) { this.stop({status}) }

  private stop(outcome:Outcome) {
    if (this.stopped) return
    this.stopped=true
    clearTimeout(this.timeoutTimer)
    this.inFlight?.finish(outcome)
    this.inFlight=undefined
    if (this.child.exitCode===null) this.child.kill()
  }

  /** Close idle sessions via EOF, escalating only if the native process stalls. */
  close() {
    if (!this.alive) return
    if (this.inFlight) return this.fail('cancelled')
    this.stopped=true
    clearTimeout(this.timeoutTimer)
    this.reference(true)
    this.child.stdin.end()
    // Prefer EOF so the helper can flush, then force termination after a bound.
    const forceKillTimer=setTimeout(()=>this.child.kill(),2000).unref()
    void this.closed.then(()=>clearTimeout(forceKillTimer))
  }
}
