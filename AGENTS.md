# Working on Noppa

Noppa is a local-first media library and player with a focus on anime. Use Noppa for new product references and noppa for repository references. Preserve historical names, external identifiers, and legacy paths where compatibility matters.

## Before making changes

1. Read the root README and inspect the relevant code, tests, manifests, and working tree. Preserve unrelated edits.
2. Some checkouts include Git-ignored Muqi design notes. If available, start with dev-docs/PRD.md and dev-docs/ROADMAP.md, then consult the relevant files under dev-docs/docs/ and the cases in dev-docs/docs/acceptance.md. The consolidated draft duplicates these notes. Files under dev-docs/reference/ describe historical behavior and research. Legacy materials under docs/ may still be read, but do not write new content there.
3. Distinguish adopted decisions, proposed interfaces, and observed behavior. Follow current Noppa decisions when legacy notes disagree. Keep essential contributor instructions in tracked files.
4. Make the smallest change that delivers a verifiable result. Surface unresolved choices that could cause data loss, merge identities, or change watch history before committing to them.

## Git workflow

- The user explicitly authorizes automatic local Git commits after each completed coding task.
- Run relevant tests and type checks before committing.
- Commit only changes made as part of the current task. Preserve unrelated and pre-existing user changes, including staged changes.
- Use Conventional Commits with concise English messages.
- Create one commit per logically independent change.
- Do not commit when relevant tests or type checks fail, unless explicitly instructed by the user.
- Never push, amend, rebase, reset, or force-push without explicit user authorization.
- Report the commit hash and summary after completion. If a commit is blocked, explain why.

## Technical documentation

Keep all documentation produced during development, including setup instructions, commands, design notes, roadmaps, and test reports, under dev-docs/ even though Git ignores it. Do not create or write new content under docs/ unless the user explicitly instructs otherwise. Do not edit the root README.md.

## Code comments

- Write English comments for each meaningful block of new or modified code, including tests, unless its intent is already clear from names and structure.
- Explain why a choice matters, which assumptions must hold, and what happens on failure. Document public API contracts, units, persistence boundaries, and subtle edge cases near the relevant code.
- Prefer a short block comment or JSDoc over line-by-line narration. Update or remove stale comments whenever behavior changes. Keep strict JSON valid by documenting configuration choices under dev-docs/.

## Repository and architecture

Keep all Noppa product code in one monorepo. Change shared contracts, producers, consumers, and tests together. Keep boundaries visible through imports and interfaces. Introduce packages or processes only when a concrete use case warrants them.

- **Core** runs headlessly on Node.js and TypeScript. Keep UI frameworks, window management, and concrete player engines outside Core. Local clients and the server use the same application operations. Only the owning Core accesses its library database.
- **Discovery** uses Source for enumeration and reads, Scanner for changes and coverage, and Scheduler for concurrency, cancellation, and retries. Analysis probes tracks and duration and generates thumbnails independently of browsing.
- **Recognition** preserves raw filename evidence separately from inferred fields. Bundle offline parsing with Core. Keep parser training, annotation, and model experiments in the existing research project. Metadata supplies optional candidates and localized text. Library owns identity, bindings, user choices, and queries.
- **Playback** in Core selects available resources and decides watch state. A client controller drives the player, maps file positions to item positions, and reports events. The player reports facts. Use the legacy PlayerHost only as a regression reference.
- **Server** authenticates clients, authorizes access to specific resources, and transports requests and media. Never accept an arbitrary client path for remote reads. A local SMB source belongs to the local library. A remote library owns its own history.

Use embedded libmpv with native libass for desktop playback. On Windows, use a transparent WebView2 surface for Vue controls and danmaku. Keep the external mpv CLI as the regression control and libmedia + JASSUB for Web. The Windows lab host does not fix the production host language. Validate platform-specific integration on representative media before shipping. Avoid speculative plugin infrastructure.

## Protect the collection

- Treat sources as read-only. Removing a source detaches it from the catalog. Never rename, move, delete, or write to original media during discovery or playback.
- Use stable internal UUIDs. Separate Work, PlayableItem, optional Edition, Asset, and Location. An AssetBinding links an item to an asset and can describe a range or part order. Allow multiple items per file and multiple files per item. Franchise grouping is optional.
- Paths and titles can change. Content hashes can help verify copies but cannot identify a work. Recheck identity when a path is reused. Preserve original evidence and manual overrides. Never guess segment boundaries or transfer exact progress across unverified cuts.
- Commit scans incrementally. Mark a location missing only after successfully enumerating the relevant directory. Report inaccessible subtrees, offline sources, and cancellation separately. Retain prior records and watch history. Reject stale background updates.
- Version persistent schemas. Test interrupted migrations and recovery on disposable copies before touching real data. Keep legacy databases read-only.
- Keep credentials separate from catalog data. Redact secrets, private paths, and viewing history from logs and fixtures. Keep telemetry off by default.

## Delivery and verification

Start with an offline CLI that adds a source, scans it, reports coverage and errors, and lists persisted items. SQLite is the suggested starting point. Defer the GUI, online providers, and remote services until the local path works.

- **First scan (A01-A06).** Use a temporary directory and isolated database. Include a movie, anime episode, unknown video, sidecar subtitle, and unreadable subtree. Check that committed items are visible during scanning and subtitles do not become titles. Scan twice, restart, and compare IDs, counts, file contents, paths, and modification times. Test cancellation, disconnection, and recovery.
- **Playback (A11-A13).** Play real media, exit, restart, and measure resume error. Order events by session and sequence so a backward seek works and stale reports cannot overwrite progress. Test duplicate events, manual stops, crashes, and part boundaries. A crash or the end of one part must not mark the whole item watched.
- **Identity and recovery.** Cover merged episodes, split files, alternate editions, verified copies, manual corrections, and replacement at the same path. Test recovery before enabling migration or automatic relinking.

Use actual workspace commands when available. Document new runnable commands under dev-docs/. Add regression tests for fixes. Report changed behavior, commands run, results, simulated failures, and untested platforms. Keep hardware measurements separate from estimates.
