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
let playEngine: 'mpv' | 'native' = 'mpv'
const usage = 'Usage: noppa add <folder> | sources | scan <source-id> | status [scan-id] | list [source-id] | play <item-id> [--engine native] | history <item-id>'
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2))

async function main() {
  // Validate before opening SQLite so help and usage errors never create a catalog.
  if (!command || command === '--help') return console.log(usage)
  if (command === 'play') {
    const rest = args.slice(1)
    // play keeps the external mpv default and accepts only its explicit native option.
    if (rest.length === 0 || rest[0].startsWith('--')) throw Error(usage)
    arg = rest[0]
    const options = rest.slice(1)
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
    switch (command) {
      case 'add': return print(library.add(arg!))
      case 'sources': return print(library.sources())
      case 'list': return print(library.list(arg))
      case 'status': return print(library.status(arg))
      case 'history': return print(library.history(arg!))
      case 'play': {
        // The controller checks the chosen engine before one plan(); Core still
        // decides whether a fact can change durable history.
        const selected = playEngine === 'native'
          ? createNativeEngine()
          : createMpvEngine({ headless: process.env.NOPPA_HEADLESS === '1' })
        // Observation is inert unless a test explicitly opts in; it never adds
        // commands or changes which engine or library operation runs.
        const controller = new PlaybackController({
          engine: process.env.NOPPA_OBSERVE === '1'
            ? observeEngine(selected, playEngine)
            : selected,
          library,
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
