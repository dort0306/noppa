// Isolate the libmedia 1.4.0 attachment experiment from the original distribution.
// Fail closed on any upstream build change. Never modify a shared runtime.
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'

const source = resolve(process.argv[2])
const target = resolve('.temp', 'attachment-control')
const bundle = 'vendor/node_modules/@libmedia/avplayer/dist/umd'
const chunk = join(bundle, '573.avplayer.js')
const code = readFileSync(join(source, chunk), 'utf8')
const digest = createHash('sha256').update(code).digest('hex')
if (digest !== 'afbf271cfd2d55894999093ffe92db604d0b193cbb4b64351be8f45ddecb9801')
  throw Error('Expected the tested 1.4.0 distribution')

// Leave the 20 MiB limit intact. Advance past the unread payload, then
// prevent the stream initializer from copying an absent byte buffer.
const changes = [
  ['data:d<o?await e.ioReader.readBuffer(Number(BigInt.asIntN(32,d))):null};break;case 9:',
   'data:d<o?await e.ioReader.readBuffer(Number(BigInt.asIntN(32,d))):null};if(d>=o)await e.ioReader.seek(e.ioReader.getPos()+d);break;case 9:'],
  ['t.data)if(p.xz[t.mime])','t.data&&t.data.data)if(p.xz[t.mime])']
]
let patched = code
for (const [before, after] of changes) {
  if (patched.split(before).length !== 2) throw Error('Unexpected Matroska implementation')
  patched = patched.replace(before, after)
}
mkdirSync(target)
for (const dir of [bundle, 'libmedia/dist'])
  cpSync(join(source, dir), join(target, dir), {recursive:true})
writeFileSync(join(target, chunk), patched)
