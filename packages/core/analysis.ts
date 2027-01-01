import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, isAbsolute, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { checkedPath } from './verify.ts'

const execute = promisify(execFile)
const formats = 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,flv,asf,ogg'

/** Bound tool execution and exclude playlists, external protocols and automatic subtitle reads. */
export async function analyze(db:DatabaseSync,kind:string,root:string,path:string,signal?:AbortSignal) {
  const source=checkedPath(root,path)
  const options={timeout:30000,maxBuffer:4*1024*1024,windowsHide:true,signal,encoding:'buffer' as const}
  const args=['-v','error','-protocol_whitelist','file','-format_whitelist',formats]
  const probe=kind==='probe'
  const result=probe ?
    await execute('ffprobe',[...args,'-show_entries',
      'format=duration:stream=index,codec_type,codec_name,width,height:stream_tags=language:chapter=start_time,end_time',
      '-of','json',source.file],options) :
    await execute('ffmpeg',['-nostdin',...args,'-i',source.file,'-frames:v','1','-vf','scale=320:-2',
      '-c:v','mjpeg','-f','image2pipe','pipe:1'],options)
  if (!result.stdout.length || checkedPath(root,path).stamp!==source.stamp) throw Error('Invalid output')
  return result.stdout
}

/** A unique cache name prevents a late job from replacing an already published image. */
export function publish(db:DatabaseSync,asset:string,kind:string,token:string,data:Buffer) {
  if (kind==='probe') {
    const info=JSON.parse(data.toString())
    db.prepare('INSERT INTO analysis(asset,info) VALUES(?,?) ON CONFLICT(asset) DO UPDATE SET info=excluded.info')
      .run(asset,JSON.stringify(info))
    return
  }
  const dir=join(realpathSync.native(dirname(String(db.prepare('PRAGMA database_list').get()!.file))),'noppa-thumbnails')
  for (const row of db.prepare('SELECT root FROM sources').all()) {
    const rel=relative(String(row.root),dir)
    if (!isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep)) throw Error('Cache inside source')
  }
  mkdirSync(dir,{recursive:true})
  if (realpathSync.native(dir)!==dir) throw Error('Unsafe cache')
  const file=join(dir,token+'.jpg')
  writeFileSync(file+'.tmp',data,{flag:'wx'})
  try { renameSync(file+'.tmp',file) }
  catch (error) { unlinkSync(file+'.tmp'); throw error }
  db.prepare('INSERT INTO analysis(asset,thumbnail) VALUES(?,?) ON CONFLICT(asset) DO UPDATE SET thumbnail=excluded.thumbnail')
    .run(asset,file)
}
