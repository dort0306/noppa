import { createMpvEngine } from './mpv.ts'
import { createNativeEngine } from './native.ts'
import { observeEngine } from './observe.ts'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Library } from '../../packages/core/index.ts'
import { PlaybackController } from '../../packages/core/controller.ts'

const args = process.argv.slice(2)
const command = args[0]
let positionalArgument: string | undefined
let timeline:string|undefined
let playEngine: 'mpv' | 'native' = 'mpv'
const usage = 'Usage: noppa add <folder> | sources | scan <source-id> | status [scan-id] | list [source-id] | play <item-id> [--engine native] [--timeline id] | history <item-id>'
// Structured commands accept one JSON object so shell quoting never changes a title.
const operations = {
  preview: (library:Library,input:Input)=>library.preview(input),
  arrange: (library:Library,input:Input)=>library.arrange(input),
  groups: (library:Library)=>library.groups(),
  createGroup: (library:Library,input:Input)=>library.createGroup(input.kind,input.title),
  assign: (library:Library,input:Input)=>library.assign(input.item,input.revision,input.work),
  members: (library:Library,input:Input)=>library.members(input.franchise,input.works),
  verify: (library:Library,input:Input,signal:AbortSignal)=>library.verify(input.evidence,signal),
  linkCopy: (library:Library,input:Input)=>library.linkCopy(input.evidence,input.asset),
  items: (library:Library,input:Input)=>library.items(input.source,input.limit,input.offset),
  detail: (library:Library,input:Input)=>library.detail(input.item),
  review: (library:Library,input:Input)=>library.review(input.item),
  edit: (library:Library,input:Input)=>library.edit(input.item,input.revision,input.field,input.value),
  unlock: (library:Library,input:Input)=>library.unlock(input.item,input.revision,input.field),
  confirm: (library:Library,input:Input)=>library.confirm(input.item,input.revision,input.candidate),
  authorize: (library:Library,input:Input)=>library.authorize(input.source,input.provider,input.enable),
  installInference: (library:Library,input:Input,signal:AbortSignal)=>library.installInference(input.archive,signal),
  configureInference: (library:Library,input:Input)=>library.configureInference(input.enable,input.budget),
  inferenceStatus: (library:Library)=>library.inferenceStatus(),
  enhance: (library:Library,input:Input,signal:AbortSignal)=>library.enhance(input.item,input.source,signal),
  search: (library:Library,input:Input,signal:AbortSignal)=>library.search(input.item,input.source,input.provider,input.language,input.category,undefined,input.refresh,signal),
  localized: (library:Library,input:Input)=>library.localized(input.item,input.language),
  jobs: (library:Library)=>library.jobs(),
  worker: (library:Library,_input:Input,signal:AbortSignal)=>library.worker(signal),
  retry: (library:Library,input:Input)=>library.retry(input.id),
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
    const restArguments = args.slice(1)
    // Require explicit selection for ambiguous cuts, independently of the player.
    if (restArguments.length === 0 || restArguments[0].startsWith('--')) throw Error(usage)
    positionalArgument = restArguments[0]
    const playerOptions = restArguments.slice(1)
    // Remove the timeline option before validating the rest so --timeline and
    // --engine may appear in either order, but no other option is accepted.
    const timelineOptionIndex=playerOptions.indexOf('--timeline')
    if (timelineOptionIndex>=0) {
      timeline=playerOptions[timelineOptionIndex+1]
      if (!timeline || timeline.startsWith('--')) throw Error(usage)
      playerOptions.splice(timelineOptionIndex,2)
    }
    if (playerOptions.length > 0) {
      if (playerOptions.length !== 2 || playerOptions[0] !== '--engine' || playerOptions[1] !== 'native') {
        throw Error(usage)
      }
      playEngine = 'native'
    }
  } else {
    positionalArgument = args[1]
    const extraArguments = args.slice(2)
    if (extraArguments.length || !['add','sources','scan','status','list','history'].includes(command) ||
        (command === 'sources' && positionalArgument) || (['add','scan','history'].includes(command) && !positionalArgument)) {
      throw Error(usage)
    }
  }
  // Separate invocations share a catalog. Tests override the path to isolate their data.
  const library = new Library(process.env.NOPPA_DB || join(homedir(),'.noppa','library.sqlite'))
  try {
    if (operation) {
      const abortController = new AbortController()
      const abortOnInterrupt = () => abortController.abort()
      if (['worker','verify','enhance','search','installInference'].includes(command)) process.once('SIGINT',abortOnInterrupt)
      try { return print(await operation(library,input!,abortController.signal)) }
      finally { process.off('SIGINT',abortOnInterrupt) }
    }
    switch (command) {
      case 'add': return print(library.add(positionalArgument!))
      case 'sources': return print(library.sources())
      case 'list': return print(library.list(positionalArgument))
      case 'status': return print(library.status(positionalArgument))
      case 'history': return print(library.history(positionalArgument!))
      case 'play': {
        // The controller checks the chosen engine before one plan(); Core still
        // decides whether a fact can change durable history.
        const makeEngine = () => {
          const selectedEngine = playEngine === 'native'
            ? createNativeEngine()
            : createMpvEngine({ headless: process.env.NOPPA_HEADLESS === '1' })
          // Observe the same adapter on every load, including cross-part seeks.
          return process.env.NOPPA_OBSERVE === '1' ? observeEngine(selectedEngine, playEngine) : selectedEngine
        }
        const playbackController = new PlaybackController({
          engine: makeEngine(), makeEngine, timeline, library,
        })
        await playbackController.open(positionalArgument!)
        return print(library.history(positionalArgument!))
      }
      case 'scan': {
        const abortController = new AbortController()
        // Let Core stop at a directory boundary and persist the cancellation report.
        process.once('SIGINT', () => abortController.abort())
        const result = await library.scan(positionalArgument!, { signal: abortController.signal })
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
