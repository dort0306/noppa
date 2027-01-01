# Noppa

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE) [![declauded](https://raw.githubusercontent.com/delip/declauded/main/declauded.svg)](https://github.com/delip/declauded)

[简体中文](docs/README_zhCN.md)

Noppa is a local-first media library and player for anime, movies and TV shows. Point it at a folder on your computer or a mounted network share. Noppa keeps the catalog and watch history on your computer and leaves the media files untouched.

**M3 preview** · The CLI is the main interface. You can scan, recognize filenames and resume playback offline. The Windows player is experimental. A full desktop library and remote server are still planned.

## Scan a folder

Use **Node.js 24.17.0 or later** from the repository root. The CLI runs TypeScript directly with Node’s built-in SQLite. Scanning needs no package installation or build.

The default database is `~/.noppa/library.sqlite`. Opening an older catalog can upgrade it in place, so back it up first. To try a separate catalog, set `NOPPA_DB` to a new file outside the media folder and keep the same setting across commands. Redact local paths before sharing output.

In PowerShell 7, replace `./videos` with an existing directory. The first command captures the source ID returned by `add`.

~~~powershell
$source = (node apps/cli/main.ts add "./videos" | ConvertFrom-Json).id
node apps/cli/main.ts scan $source
node apps/cli/main.ts list $source
~~~

Scans find videos by extension and skip symlinks and sidecar subtitles. Run `node apps/cli/main.ts status` in another terminal to check progress. Ctrl+C stops at a directory boundary. Completed directories stay in the catalog. Exit code 2 means the scan was incomplete. Code 1 indicates a command error.

Use `sources` to recover a source ID and repeat `scan` after changes. Missing files retain their records. Scans compare size and modification time, so a replacement with identical attributes can go unnoticed. Use `verify` and `linkCopy` to verify and associate copies explicitly.

## Recognize and organize

Run `worker` to process queued jobs. The bundled noppa-parser v0.1.0-rc.1 runs on the CPU without Python or CUDA. Put `ffprobe` and `ffmpeg` on PATH for track and duration analysis and thumbnail generation. Check `jobs` for failures.

~~~powershell
node apps/cli/main.ts worker
node apps/cli/main.ts jobs
node apps/cli/main.ts items
~~~

Choose an **item ID** from `items` (first 50 by default). Structured commands take a single JSON object. For example, inspect the original filename evidence and review candidates in PowerShell 7.3+.

~~~powershell
$item = 'REPLACE_WITH_ITEM_ID'
$query = @{item=$item} | ConvertTo-Json -Compress
node apps/cli/main.ts detail $query
node apps/cli/main.ts review $query
~~~

- Use `confirm` to accept a candidate or `edit` to lock a corrected field. Use `unlock` to allow updates again. Group episodes into works and order related works in a franchise.

- Online lookup is optional. Authorize each source and provider with `authorize` before contacting Bangumi or TMDB. TMDB requires `NOPPA_TMDB_TOKEN`. Searches reuse cached results unless you request a refresh.

## Play and resume

Put mpv on PATH or set `NOPPA_MPV` to its executable path. Use the item ID from the previous step. Stop playback before checking history, then run `play` again to resume.

~~~powershell
node apps/cli/main.ts play $item
node apps/cli/main.ts history $item
~~~

For a split episode or a file containing several episodes, use `preview` to check ordered parts and explicit ranges in milliseconds. Save the edition with `arrange` and pass its returned ID to `play $item --timeline <id>`. Playback resumes across parts. Finishing an intermediate part does not mark the episode watched.

On Windows, `--engine native` selects the experimental libmpv host with WebView2 controls. See the [build script](apps/native-lab/build.ps1) for required WebView2, libmpv and Vue paths. Set `NOPPA_NATIVE_HOST` to override the host executable.

## Development

~~~sh
npm ci
npm run typecheck
npm test
~~~

Run `node apps/cli/main.ts --help` for the command list. Tests use temporary libraries. Real player and live provider tests are opt-in. See [AGENTS.md](AGENTS.md) for contribution guidelines.

## License

Noppa is licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).

This product uses the TMDB API but is not endorsed or certified by TMDB.
