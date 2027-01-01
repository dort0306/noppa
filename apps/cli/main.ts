import { createMpvEngine } from './mpv.ts'
import { createNativeEngine } from './native.ts'
import { observeEngine } from './observe.ts'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Library } from '../../packages/core/index.ts'
import { PlaybackController } from '../../packages/core/controller.ts'

const args = process.argv.slice(2)
const command = args[0]
let arg: string | undefined
let timeline:string|undefined
let playEngine: 'mpv' | 'native' = 'mpv'
const usage = 'Usage: noppa add <folder> | sources | scan <source-id> | status [scan-id] | list [source-id] | play <item-id> [--engine native] [--timeline id] | history <item-id>'
// Structured commands accept one JSON object so shell quoting never changes a title.
const operations = {
  preview: (l:Library,p:Input)=>l.preview(p),
  arrange: (l:Library,p:Input)=>l.arrange(p),
  groups: (l:Library)=>l.groups(),
  createGroup: (l:Library,p:Input)=>l.createGroup(p.kind,p.title),
  assign: (l:Library,p:Input)=>l.assign(p.item,p.revision,p.work),
  members: (l:Library,p:Input)=>l.members(p.franchise,p.works),
  verify: (l:Library,p:Input,signal:AbortSignal)=>l.verify(p.evidence,signal),
  linkCopy: (l:Library,p:Input)=>l.linkCopy(p.evidence,p.asset),
  items: (l:Library,p:Input)=>l.items(p.source,p.limit,p.offset),
  detail: (l:Library,p:Input)=>l.detail(p.item),
  review: (l:Library,p:Input)=>l.review(p.item),
  edit: (l:Library,p:Input)=>l.edit(p.item,p.revision,p.field,p.value),
  unlock: (l:Library,p:Input)=>l.unlock(p.item,p.revision,p.field),
  confirm: (l:Library,p:Input)=>l.confirm(p.item,p.revision,p.candidate),
  authorize: (l:Library,p:Input)=>l.authorize(p.source,p.provider,p.enable),
  installInference: (l:Library,p:Input,signal:AbortSignal)=>l.installInference(p.archive,signal),
  configureInference: (l:Library,p:Input)=>l.configureInference(p.enable,p.budget),
  inferenceStatus: (l:Library)=>l.inferenceStatus(),
  enhance: (l:Library,p:Input,signal:AbortSignal)=>l.enhance(p.item,p.source,signal),
  search: (l:Library,p:Input,signal:AbortSignal)=>l.search(p.item,p.source,p.provider,p.language,p.category,undefined,p.refresh,signal),
  localized: (l:Library,p:Input)=>l.localized(p.item,p.language),
  jobs: (l:Library)=>l.jobs(),
  worker: (l:Library,_p:Input,signal:AbortSignal)=>l.worker(signal),
  retry: (l:Library,p:Input)=>l.retry(p.id),
}
type Input = Parameters<Library['arrange']>[0] & {kind:'work'|'franchise',title:string,work:string|null,franchise:string,works:string[],evidence:string,asset:string,item:string,source:string,revision:number,field:string,value:unknown,candidate:string,
  provider:'tmdb'|'bangumi',language:string,enable:boolean,budget?:number,archive:string,category?:'tv'|'movie',refresh?:boolean,limit?:number,offset?:number,id:number}
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2))

async function main() {
  // Validate before opening SQLite so help and usage errors never create a catalog.
  if (!command || command === '--help') {
    console.log(usage+' | '+Object.keys(operations).join(' | ')+' [JSON]')
    console.log('This product uses the TMDB API but is not endorsed or certified by TMDB.')
    return
  }
  const operation = Object.hasOwn(operations,command) ? operations[command as keyof typeof operations] : undefined
  let input:Input
  if (operation) {
    if (args.length>2) throw Error(usage)
    input = JSON.parse(args[1] ?? '{}')
    if (!input || typeof input!=='object' || Array.isArray(input)) throw Error(usage)
  } else if (command === 'play') {
    const rest = args.slice(1)
    // Require explicit selection for ambiguous cuts, independently of the player.
    if (rest.length === 0 || rest[0].startsWith('--')) throw Error(usage)
    arg = rest[0]
    const options = rest.slice(1)
    const axis=options.indexOf('--timeline')
    if (axis>=0) {
      timeline=options[axis+1]
      if (!timeline || timeline.startsWith('--')) throw Error(usage)
      options.splice(axis,2)
    }
    if (options.length > 0) {
      if (options.length !== 2 || options[0] !== '--engine' || options[1] !== 'native') {
        throw Error(usage)
      }
      playEngine = 'native'
    }
  } else {
    arg = args[1]
    const extra = args.slice(2)
    if (extra.length || !['add','sources','scan','status','list','history'].includes(command) ||
        (command === 'sources' && arg) || (['add','scan','history'].includes(command) && !arg)) {
      throw Error(usage)
    }
  }
  // Separate invocations share a catalog. Tests override the path to isolate their data.
  const library = new Library(process.env.NOPPA_DB || join(homedir(),'.noppa','library.sqlite'))
  try {
    if (operation) {
      const controller = new AbortController()
      const cancel = () => controller.abort()
      if (['worker','verify','enhance','search','installInference'].includes(command)) process.once('SIGINT',cancel)
      try { return print(await operation(library,input!,controller.signal)) }
      finally { process.off('SIGINT',cancel) }
    }
    switch (command) {
      case 'add': return print(library.add(arg!))
      case 'sources': return print(library.sources())
      case 'list': return print(library.list(arg))
      case 'status': return print(library.status(arg))
      case 'history': return print(library.history(arg!))
      case 'play': {
        // The controller checks the chosen engine before one plan(); Core still
        // decides whether a fact can change durable history.
        const makeEngine = () => {
          const selected = playEngine === 'native'
            ? createNativeEngine()
            : createMpvEngine({ headless: process.env.NOPPA_HEADLESS === '1' })
          // Observe the same adapter on every load, including cross-part seeks.
          return process.env.NOPPA_OBSERVE === '1' ? observeEngine(selected, playEngine) : selected
        }
        const controller = new PlaybackController({
          engine: makeEngine(), makeEngine, timeline, library,
        })
        await controller.open(arg!)
        return print(library.history(arg!))
      }
      case 'scan': {
        const controller = new AbortController()
        // Let Core stop at a directory boundary and persist the cancellation report.
        process.once('SIGINT', () => controller.abort())
        const result = await library.scan(arg!, { signal: controller.signal })
        print(result)
        // Exit 2 indicates an incomplete scan with a report. Command errors use 1.
        if (result.state !== 'complete') process.exitCode = 2
      }
    }
  } finally {
    library.close()
  }
}

main().catch(error => {
  // Keep diagnostics off stdout so callers can parse JSON results.
  console.error(error.code ?? error.message)
  process.exitCode = 1
})
