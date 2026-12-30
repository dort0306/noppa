import { readdir, lstat } from 'node:fs/promises'
import { join, extname, basename } from 'node:path'

/** Read one level. Propagate errors so the scanner never reconciles a partial listing. */
export async function readDirectory(path: string) {
  // Use lstat and directory entry types to skip symbolic links and avoid traversal cycles.
  if (!(await lstat(path)).isDirectory()) throw Error('Not a directory')
  const directories: string[] = []
  const videos = []
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) directories.push(entry.name)
    // M1 filters by extension without opening media. Sidecar subtitles stay out of the catalog.
    if (!entry.isFile() || !/^\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|mpg|mpeg|wmv|flv|vob|ogm)$/i.test(extname(entry.name))) continue
    const info = await lstat(join(path, entry.name))
    if (info.isFile()) videos.push({ name: entry.name, bytes: info.size, modified: info.mtimeMs })
  }
  return { directories, videos }
}

/** Suggest a single episode while retaining the full filename for unknown videos. */
export function recognize(name: string) {
  const stem = basename(name, extname(name))
  // Accept a trailing number, E03, EP03, or S01E03 plus an optional bracketed suffix.
  // Capture the title and episode only. Season extraction is deferred.
  const episode = /^(.+?)(?:[ ._-]+)(?:S\d{1,3}E|EP?)?(\d{1,3})(?:\s*\[.*\])?$/i.exec(stem)
  // A range like 01-03 could otherwise be mistaken for episode 3.
  if (!episode || /\d\s*[-–]\s*\d/.test(stem)) return { title: name, number: null, state: 'unknown' }
  // Strip the leading release group only from the candidate title. The path stays intact.
  return { title: episode[1].replace(/^\[.*?\]\s*/, ''), number: Number(episode[2]), state: 'candidate' }
}

