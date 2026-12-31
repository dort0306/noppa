// Local lab only. FFmpeg never receives a filename from a Matroska attachment.
const { execFileSync } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, statSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

function plan(streams) {
  const tracks = [], fonts = []
  let ordinal = 0
  for (const stream of streams) {
    if (stream.codec_type === 'subtitle') {
      // Keep the original subtitle ordinal even with interleaved PGS or SRT.
      if (['ass','ssa'].includes(stream.codec_name)) {
        tracks.push({ordinal, index:stream.index, key:'embedded-'+ordinal+'.ass',
          language:stream.tags?.language || 'und'})
      }
      ordinal++
    }
    if (stream.codec_type !== 'attachment') continue
    const name = stream.tags?.filename || ''
    if (!['ttf','otf'].includes(stream.codec_name) && !/\.(ttf|otf|ttc|otc)$/i.test(name)
        && !/font|opentype|truetype/i.test(stream.tags?.mimetype || '')) continue
    fonts.push({index:stream.index,key:'font-'+stream.index+'.bin',size:stream.extradata_size})
  }
  return {tracks,fonts}
}

function extract(movie) {
  const options = {windowsHide:true,stdio:['ignore','pipe','ignore'],timeout:90000,maxBuffer:4194304}
  const probe = execFileSync('ffprobe',['-v','error','-show_entries',
    'stream=index,codec_type,codec_name,extradata_size:stream_tags=language,filename,mimetype',
    '-of','json',movie],options)
  const {tracks,fonts} = plan(JSON.parse(probe).streams)
  const data = new Map()
  if (!tracks.length) return {tracks,fonts:[],data}
  const dir = mkdtempSync(join(tmpdir(),'noppa-ass-'))
  try {
    // A single sequential pass copies all subtitle packets without transcoding video.
    const args = ['-v','error','-nostdin','-n']
    for (const font of fonts) args.push('-dump_attachment:'+font.index,join(dir,font.key))
    args.push('-i',movie)
    for (const track of tracks) args.push('-map','0:'+track.index,'-c:s','copy','-f','ass',join(dir,track.key))
    execFileSync('ffmpeg',args,options)
    for (const item of [...tracks,...fonts]) {
      const path = join(dir,item.key)
      if (item.size && statSync(path).size !== item.size) throw Error('Incomplete font')
      data.set(item.key,readFileSync(path))
    }
    return {tracks,fonts,data}
  } finally {
    // Only remove the unique directory created above, including on timeout.
    rmSync(dir,{recursive:true,force:true})
  }
}
module.exports = {extract,plan}

// Run the blocking FFmpeg tools off the Electron main thread. Large dedicated
// buffers transfer ownership to the server instead of crossing by structured clone.
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads')
if (!isMainThread && workerData?.extract) {
  const result = extract(workerData.extract)
  const transfers = [...result.data.values()].filter(b=>b.length>=65536 &&
    b.buffer.byteLength===b.length).map(b=>b.buffer)
  parentPort.postMessage(result,transfers)
}

module.exports.background = movie=>new Promise((resolve,reject)=>{
  const worker = new Worker(__filename,{workerData:{extract:movie}})
  worker.once('message',resolve)
  worker.once('error',reject)
  worker.once('exit',code=>{ if (code) reject(Error('Subtitle extraction failed')) })
})
