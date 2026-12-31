import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { plan } = createRequire(import.meta.url)('../apps/player-lab/ass.cjs')

test('MKV subtitle ordinal includes non-ASS streams', () => {
  // FFmpeg maps absolute stream indices, while subtitle selection counts only subtitles.
  const { tracks } = plan([
    { index: 0, codec_type: 'video' },
    { index: 1, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle' },
    { index: 2, codec_type: 'audio' },
    { index: 3, codec_type: 'subtitle', codec_name: 'ass', tags: { language: 'jpn' } },
    { index: 4, codec_type: 'subtitle', codec_name: 'ssa' }
  ])
  assert.deepEqual(tracks, [
    { ordinal: 1, index: 3, language: 'jpn', key: 'embedded-1.ass' },
    { ordinal: 2, index: 4, language: 'und', key: 'embedded-2.ass' }
  ])
})

test('large fonts survive discovery and untrusted attachment names never become paths', () => {
  // Include duplicate names, an image, and a font identified only by MIME.
  const { fonts } = plan([
    { index: 3, codec_type: 'attachment', extradata_size: 21767952, tags: { filename: '../x.TTC' } },
    { index: 4, codec_type: 'attachment', extradata_size: 100, tags: { filename: '../x.TTC' } },
    { index: 5, codec_type: 'attachment', tags: { mimetype: 'image/png' } },
    { index: 6, codec_type: 'attachment', tags: { mimetype: 'application/vnd.ms-opentype' } }
  ])
  assert.equal(fonts[0].size, 21767952)
  assert.deepEqual(fonts.map((font: { key: string }) => font.key),
    ['font-3.bin', 'font-4.bin', 'font-6.bin'])
})

test('worker preserves subtitle bytes and attachment contents through transfer', {
  skip: !process.env.NOPPA_ASS_TEST
}, async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const { extract, background } = createRequire(import.meta.url)('../apps/player-lab/ass.cjs')
  const dir = mkdtempSync(join(tmpdir(),'noppa-worker-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file = join(dir,'sample.mkv')
  const track = join(dir,'sample.ass')
  const font = join(dir,'sample.ttf')
  // Large opaque bytes exercise transfer ownership without shipping a font.
  const payload = Buffer.alloc(128*1024,42)
  writeFileSync(font,payload)
  writeFileSync(track,'[Script Info]\nScriptType: v4.00+\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:00.90,Default,,0,0,0,,Test\n')
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=size=64x64:duration=1',
    '-i',track,'-map','0:v','-map','1:s','-c:s','copy','-attach',font,
    '-metadata:s:t:0','mimetype=application/x-truetype-font',file])
  const sync = extract(file)
  const worker = await background(file)
  assert.deepEqual(worker.tracks,sync.tracks)
  assert.equal(worker.tracks.length,1)
  assert.deepEqual(Buffer.from(worker.data.get(worker.fonts[0].key)),payload)
  for (const [key,value] of sync.data) assert.deepEqual(Buffer.from(worker.data.get(key)),value)
  // A failed worker must reject rather than hanging the manifest response.
  await assert.rejects(background(join(dir,'absent.mkv')))
})
