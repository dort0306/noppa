import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Outcome, Task } from './inference.ts'

export type Backend='cpu'|'cuda'
type Failure=Exclude<Outcome['status'],'ok'>
type Request={task:Task,signal:AbortSignal,finish:(outcome:Outcome)=>void}

/** A single in-flight JSONL request. One-shot diagnostics also require a clean EOF. */
export class Session {
  readonly child:ChildProcessWithoutNullStreams
  readonly backend:Backend
  readonly closed:Promise<void>
  private current?:Request
  private stopped=false
  private ready=false
  private timer?:NodeJS.Timeout
  private pending=Buffer.alloc(0)
  private final?:Outcome
  private options:{idle:number,startup:number,request:number,ready:Record<string,unknown>,
    decode:(msg:unknown,task:Task)=>Outcome}

  constructor(child:ChildProcessWithoutNullStreams, backend:Backend, options:Session['options']) {
    this.child=child
    this.backend=backend
    this.options=options
    this.closed=new Promise(resolve=>child.once('close',code=>{
      if (!this.stopped) {
        const clean=code===0 && !this.pending.length && this.final
        this.stop(clean || {status:this.ready?'backend':'startup'})
      }
      resolve()
    }))
    child.on('error',()=>this.fail(this.ready?'backend':'startup'))
    for (const pipe of child.stdio) pipe?.on('error',()=>this.fail('backend'))
    child.stderr.resume()
    child.stdout.on('data',(chunk:Buffer)=>{
      if (this.stopped) return
      try { this.receive(chunk) } catch { this.fail('protocol') }
    })
  }

  get alive() { return !this.stopped }

  // An idle child must not keep a CLI invocation alive. Parent exit closes stdin.
  private reference(on:boolean) {
    const method=on?'ref':'unref'
    this.child[method]()
    for (const pipe of this.child.stdio) {
      const socket=pipe as typeof pipe & {ref?:()=>void,unref?:()=>void}
      socket?.[method]?.()
    }
  }

  request(task:Task,signal:AbortSignal):Promise<Outcome> {
    if (!this.alive) return Promise.resolve({status:'startup'})
    if (this.current) return Promise.resolve({status:'busy'})
    this.reference(true)
    clearTimeout(this.timer)
    return new Promise(resolve=>{
      const abort=()=>this.fail('cancelled')
      this.current={task,signal,finish:result=>{
        signal.removeEventListener('abort',abort)
        resolve(result)
      }}
      if (signal.aborted) return abort()
      signal.addEventListener('abort',abort,{once:true})
      if (this.ready) this.send()
      else this.timer=setTimeout(()=>this.fail('timeout'),this.options.startup)
    })
  }

  private send() {
    const {task,signal}=this.current!
    try {
      if (signal.aborted || (task.canSend && !task.canSend())) return this.fail('cancelled')
      const line=JSON.stringify({v:1,type:'review',id:task.id,revision:task.revision,raw:task.raw})
      if (Buffer.byteLength(line)>65536) return this.fail('too-long')
      clearTimeout(this.timer)
      this.timer=setTimeout(()=>this.fail('timeout'),this.options.request)
      if (this.options.idle) this.child.stdin.write(line+'\n')
      else this.child.stdin.end(line+'\n')
    } catch { this.fail('backend') }
  }

  private receive(chunk:Buffer) {
    if (!this.current || this.final) return this.fail('protocol')
    this.pending=Buffer.concat([this.pending,chunk])
    const n=this.pending.indexOf(10)
    if (n<0 && this.pending.length<=65536) return
    // A second frame cannot be legitimate without another request.
    if (n<0 || n>65536 || n+1!==this.pending.length) return this.fail('protocol')
    const msg=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(this.pending.subarray(0,n)))
    this.pending=Buffer.alloc(0)
    if (!this.ready) {
      if (!Object.entries(this.options.ready).every(([k,v])=>msg[k]===v)) return this.fail('protocol')
      this.ready=true
      return this.send()
    }
    const outcome=this.options.decode(msg,this.current.task)
    if (!this.options.idle) { this.final=outcome; return }
    if (outcome.status!=='ok' && outcome.status!=='too-long') return this.stop(outcome)
    clearTimeout(this.timer)
    this.current.finish(outcome)
    this.current=undefined
    this.reference(false)
    this.timer=setTimeout(()=>this.close(),this.options.idle).unref()
  }

  private fail(status:Failure) { this.stop({status}) }

  private stop(outcome:Outcome) {
    if (this.stopped) return
    this.stopped=true
    clearTimeout(this.timer)
    this.current?.finish(outcome)
    this.current=undefined
    if (this.child.exitCode===null) this.child.kill()
  }

  /** Close idle sessions via EOF, escalating only if the native process stalls. */
  close() {
    if (!this.alive) return
    if (this.current) return this.fail('cancelled')
    this.stopped=true
    clearTimeout(this.timer)
    this.reference(true)
    this.child.stdin.end()
    const kill=setTimeout(()=>this.child.kill(),2000).unref()
    void this.closed.then(()=>clearTimeout(kill))
  }
}
