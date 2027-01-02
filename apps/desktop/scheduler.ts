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
    if (!rechecking && !library.scrapeRules().some(rule=>rule.source===source && rule.provider===provider)) throw Error('Unavailable')
    stop(source,provider)
    const task:Task={source,provider,state:'queued',controller:new AbortController()}
    tasks.set(source+provider,task)
    tail=tail.then(async()=>{
      // A queued task may have been stopped or superseded while waiting behind
      // another task; never start work after its controller was aborted.
      if (task.controller.signal.aborted) return
      task.state='running'
      try {
        const report=(state:BatchProgress)=>{task.progress=state}
        if (rechecking) await library.recheck(source,provider,task.controller.signal,report)
        else await library.batch(source,provider,task.controller.signal,report)
        if (!task.controller.signal.aborted) task.state='complete'
      } catch {
        if (task.controller.signal.aborted) return
        const rule=library.scrapeRules().find(candidateRule=>candidateRule.source===source && candidateRule.provider===provider)
        const delay=Number(rule?.until_ms)-Date.now()
        // Release the serial runner during Retry-After. Never retry a 401 sentinel,
        // a revoked grant, or a timer too large for Node to represent safely.
        if (attempt<2 && delay>0 && delay<=2147483647) {
          task.state='waiting'
          const timer=setTimeout(()=>{
            if (task.controller.signal.aborted) return
            if (library.scrapeRules().some(candidateRule=>candidateRule.source===source && candidateRule.provider===provider))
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
    return library.sources().map(source=>({
      id:source.id,name:basename(String(source.root)),state:source.state,
      providers:['bangumi','tmdb'].map(provider=>{
        const rule=rules.find(candidateRule=>candidateRule.source===source.id && candidateRule.provider===provider)
        const task=tasks.get(String(source.id)+provider)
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
