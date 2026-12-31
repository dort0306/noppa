import { spawnSync } from 'node:child_process'

// Bound both runtime and output. Some older AV1 decoders loop on seek errors.
const [binary, movie, name] = process.argv.slice(2)
if (!['avc','av1','hevc','uhd'].includes(name)) throw Error('Unknown fixture')
const result = spawnSync(binary, [
  '--no-config','--no-osc','--volume=0','--hwdec=auto-safe','--geometry=960x540',
  '--sub-auto=no','--sub-file='+process.env.NOPPA_ASS,'--sid=2',
  '--screenshot-template=.temp/mpv-'+name+'-%n','--screenshot-format=png',
  '--script=apps/player-lab/reference.lua','--msg-level=all=warn,reference=info',
  movie
], {encoding:'utf8',timeout:25000,maxBuffer:256*1024})
console.log(result.stdout?.slice(-400),result.error?.code ?? '')
if (result.status !== 0 || !result.stdout?.includes('[reference] reference')) process.exitCode = 1
