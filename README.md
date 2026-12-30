# Noppa

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE) [![declauded](https://raw.githubusercontent.com/delip/declauded/main/declauded.svg)](https://github.com/delip/declauded)

Your personal media library, with a love for anime.

Noppa is a local-first media library and player for movies, TV shows, and anime on your computer or NAS. The goal is to let you browse by title and episode while keeping your files exactly where you put them.

**M1 preview** — The offline scanner and SQLite catalog are available through the CLI. Playback, metadata services, the desktop UI, and remote access are planned.

## Try the local library

Use Node.js 24.17 or later. Run these commands from the repository root. Node runs the TypeScript sources directly and provides SQLite. No dependency installation or build is needed.

~~~sh
node apps/cli/main.ts add "./videos"
node apps/cli/main.ts sources
node apps/cli/main.ts scan <source-id>
node apps/cli/main.ts status [scan-id]
node apps/cli/main.ts list [source-id]
~~~

Replace ./videos with an existing folder and use the ID returned by add. Omit optional arguments to see the latest scan or all items. Run status from another terminal during a scan. Ctrl+C cancels at a directory boundary. Commands print JSON. Exit code 2 indicates an incomplete scan and 1 indicates a command error.

The default catalog is ~/.noppa/library.sqlite. Set NOPPA_DB to a separate database file outside your media folders to try a disposable library. Keep the same setting across commands. CLI output contains local paths, so redact it before sharing.

M1 scans by video extension, skips symbolic links and subtitle files, and suggests episode numbers from common filenames. Unknown videos keep their filenames. Scans compare size and modification time. Replacements with identical attributes may go undetected. Moves and changed files can receive new IDs. Missing records remain visible with their availability status.

## One episode, several files

Imagine you have the TV broadcast of episode 3, a Blu-ray cut split across two files, and a backup of that cut on your NAS. Noppa should show episode 3 once. You can choose a cut, and Noppa will play its parts in order. If the local copy goes offline, a verified copy on the NAS can take its place.

With a single copy, you can just press play.

## What we're building

- **Offline browsing.** Add a folder without an account or API key. Browse videos by filename even when recognition fails, or open a file directly.
- **Anime recognition.** Read fansub filenames, season and episode ranges, and specials. Choose a display language and keep manual corrections across metadata refreshes.
- **Playback and resume.** Pick up where you left off, including halfway through an episode that shares a file with another episode. Desktop plans include multiple audio tracks, ASS subtitles, and danmaku.
- **Flexible collections.** Group related movies and series into a franchise when useful. Scanning leaves filenames, folders, and file contents untouched.

## Local and NAS libraries

A local library can use a folder on your computer or a network share. Your computer manages the catalog and watch history in both cases.

A separate headless mode is planned for NAS devices. The NAS would manage the library and serve media to authorized clients. The first target is direct playback with decoding on the client, so a low-power NAS can serve compatible files without video transcoding.

## Development

Noppa uses one monorepo for the Node.js and TypeScript Core, CLI, server, clients, and playback integrations. The desktop shell and playback engine are still under evaluation.

Run `npm ci` to install the development tools, then `npm run typecheck` to check Core, CLI, and tests without emitting JavaScript. Node executes the TypeScript files without checking their types.

Run `npm test` to exercise offline scanning, partial results, process restarts, disconnection, permission failures, cancellation, and directory recovery. Tests use temporary folders and isolated databases. The next milestone is to play a real episode, exit, and resume after a restart.

See [AGENTS.md](AGENTS.md) for architecture, data safety, and testing guidelines.

## License

Noppa is licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
