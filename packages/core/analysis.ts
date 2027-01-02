import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, isAbsolute, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { checkedPath } from './verify.ts'

const executeTool = promisify(execFile)
const allowedFormats = 'matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,flv,asf,ogg'

/** Bound tool execution and exclude playlists, external protocols and automatic subtitle reads. */
export async function analyze(db:DatabaseSync,jobKind:string,root:string,path:string,signal?:AbortSignal) {
  const checkedSource=checkedPath(root,path)
  const toolOptions={timeout:30000,maxBuffer:4*1024*1024,windowsHide:true,signal,encoding:'buffer' as const}
  const safeInputArguments=['-v','error','-protocol_whitelist','file','-format_whitelist',allowedFormats]
  const isProbe=jobKind==='probe'
  const toolResult=isProbe ?
    await executeTool('ffprobe',[...safeInputArguments,'-show_entries',
      'format=duration:stream=index,codec_type,codec_name,width,height:stream_tags=language:chapter=start_time,end_time',
      '-of','json',checkedSource.file],toolOptions) :
    await executeTool('ffmpeg',['-nostdin',...safeInputArguments,'-i',checkedSource.file,'-frames:v','1','-vf','scale=320:-2',
      '-c:v','mjpeg','-f','image2pipe','pipe:1'],toolOptions)
  // Reject both empty output and a result produced while the source file was replaced.
  if (!toolResult.stdout.length || checkedPath(root,path).stamp!==checkedSource.stamp) throw Error('Invalid output')
  return toolResult.stdout
}

/** A unique cache name prevents a late job from replacing an already published image. */
export function publish(db:DatabaseSync,assetId:string,kind:string,cacheToken:string,payload:Buffer) {
  if (kind==='probe') {
    const mediaInfo=JSON.parse(payload.toString())
    db.prepare('INSERT INTO analysis(asset,info) VALUES(?,?) ON CONFLICT(asset) DO UPDATE SET info=excluded.info')
      .run(assetId,JSON.stringify(mediaInfo))
    return
  }
  // Thumbnail bytes live beside the catalog, never in a media source. The real
  // path check also rejects a cache directory redirected through a symlink.
  const thumbnailDirectory=join(realpathSync.native(dirname(String(db.prepare('PRAGMA database_list').get()!.file))),'noppa-thumbnails')
  for (const sourceRow of db.prepare('SELECT root FROM sources').all()) {
    const relativeCachePath=relative(String(sourceRow.root),thumbnailDirectory)
    if (!isAbsolute(relativeCachePath) && relativeCachePath!=='..' && !relativeCachePath.startsWith('..'+sep))
      throw Error('Cache inside source')
  }
  mkdirSync(thumbnailDirectory,{recursive:true})
  if (realpathSync.native(thumbnailDirectory)!==thumbnailDirectory) throw Error('Unsafe cache')
  const thumbnailPath=join(thumbnailDirectory,cacheToken+'.jpg')
  // Publish through an exclusive temporary file so a retried job cannot overwrite
  // a completed thumbnail and a crash never exposes a partially written image.
  writeFileSync(thumbnailPath+'.tmp',payload,{flag:'wx'})
  try { renameSync(thumbnailPath+'.tmp',thumbnailPath) }
  catch (error) { unlinkSync(thumbnailPath+'.tmp'); throw error }
  db.prepare('INSERT INTO analysis(asset,thumbnail) VALUES(?,?) ON CONFLICT(asset) DO UPDATE SET thumbnail=excluded.thumbnail')
    .run(assetId,thumbnailPath)
}
