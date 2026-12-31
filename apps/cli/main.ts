import { play } from './mpv.ts'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Library } from '../../packages/core/index.ts'

const [command, arg, extra] = process.argv.slice(2)
const usage = 'Usage: noppa add <folder> | sources | scan <source-id> | status [scan-id] | list [source-id] | play <item-id> | history <item-id>'
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2))

async function main() {
  // Validate before opening SQLite so help and usage errors never create a catalog.
  if (!command || command === '--help') return console.log(usage)
  if (extra || !['add','sources','scan','status','list','play','history'].includes(command) ||
      (command === 'sources' && arg) || (['add','scan','play','history'].includes(command) && !arg)) throw Error(usage)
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
        // Only Core decides whether a player event can change durable history.
        const plan = library.plan(arg!)
        let seq = 0
        await play(plan,(kind,ms)=>library.report(plan.session,++seq,kind,ms), {headless: process.env.NOPPA_HEADLESS==='1'})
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

