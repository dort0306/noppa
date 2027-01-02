import type { Library } from '../../packages/core/index.ts'
import type { Provider } from '../../packages/core/metadata.ts'
import type { BatchProgress } from '../../packages/core/batch.ts'
import {basename} from 'node:path'

type Task={source:string,provider:Provider,state:string,progress?:BatchProgress,controller:AbortController}

/** One serial runner, with cancellation scoped to the source/provider pair. */
export function scheduler(library:Library) {
  const tasks=new Map<string,Task>()
  let tail=Promise.resolve()
  function stop(source:string,provider:Provider) {
    const task=tasks.get(source+provider)
    if (task && ['queued','running','waiting'].includes(task.state)) {
      task.controller.abort()
      task.state='cancelled'
    }
  }
  function start(source:string,provider:Provider,attempt=0,rechecking=false) {
    if (!rechecking && !library.scrapeRules().some(r=>r.source===source && r.provider===provider)) throw Error('Unavailable')
    stop(source,provider)
    const task:Task={source,provider,state:'queued',controller:new AbortController()}
    tasks.set(source+provider,task)
    tail=tail.then(async()=>{
      if (task.controller.signal.aborted) return
      task.state='running'
      try {
        const report=(state:BatchProgress)=>{task.progress=state}
        if (rechecking) await library.recheck(source,provider,task.controller.signal,report)
        else await library.batch(source,provider,task.controller.signal,report)
        if (!task.controller.signal.aborted) task.state='complete'
      } catch {
        if (task.controller.signal.aborted) return
        const rule=library.scrapeRules().find(r=>r.source===source && r.provider===provider)
        const delay=Number(rule?.until_ms)-Date.now()
        // Release the serial runner during Retry-After. Never retry a 401 sentinel,
        // a revoked grant, or a timer too large for Node to represent safely.
        if (attempt<2 && delay>0 && delay<=2147483647) {
          task.state='waiting'
          const timer=setTimeout(()=>{
            if (task.controller.signal.aborted) return
            if (library.scrapeRules().some(r=>r.source===source && r.provider===provider))
              start(source,provider,attempt+1,rechecking)
            else task.state='cancelled'
          },delay)
          task.controller.signal.addEventListener('abort',()=>clearTimeout(timer),{once:true})
        } else task.state='failed'
      }
    })
  }
  function schedule(source?:string,provider?:Provider) {
    for (const rule of library.scrapeRules()) {
      if (!rule.automatic || (source && source!==rule.source) || (provider && provider!==rule.provider)) continue
      start(String(rule.source),rule.provider as Provider)
    }
  }
  function sources() {
    const rules=library.scrapeRules()
    return library.sources().map(s=>({
      id:s.id,name:basename(String(s.root)),state:s.state,
      providers:['bangumi','tmdb'].map(provider=>{
        const rule=rules.find(r=>r.source===s.id && r.provider===provider)
        const task=tasks.get(String(s.id)+provider)
        return {provider,allowed:!!rule,automatic:!!rule?.automatic,paused:Number(rule?.until_ms)>Date.now(),
          missing:provider==='tmdb' && !library.hasTmdbToken(),state:task?.state,progress:task?.progress}
      })
    }))
  }
  return {start,stop,schedule,sources,shutdown(){
    for (const task of tasks.values()) task.controller.abort()
    return tail
  }}
}
