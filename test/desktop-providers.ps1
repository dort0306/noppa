# Opt-in live API test. Scope all writes and provider grants to a synthetic library.
$ErrorActionPreference='Stop'
if (!$env:NOPPA_TMDB_TOKEN) { throw 'Set NOPPA_TMDB_TOKEN first' }
$base=New-Item -ItemType Directory (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
$media=New-Item -ItemType Directory (Join-Path $base media)
$oldDb=$env:NOPPA_DB
$oldSmoke=$env:NOPPA_DESKTOP_SMOKE
$oldMode=$env:NOPPA_TRACK_TEST
$token=$env:NOPPA_TMDB_TOKEN
try {
  $env:NOPPA_DB=Join-Path $base test.sqlite
  New-Item -ItemType File (Join-Path $media '葬送のフリーレン - 01.mkv') | Out-Null
  $source=(node apps/cli/main.ts add "$media" | ConvertFrom-Json).id
  node apps/cli/main.ts scan $source | Out-Null
  if ($LASTEXITCODE) { throw 'Scan failed' }
  $env:NOPPA_DESKTOP_SMOKE='1'
  $env:NOPPA_TRACK_TEST='providers'
  node apps/desktop/main.ts
  if ($LASTEXITCODE) { throw 'Live provider check failed' }
  $env:NOPPA_TMDB_TOKEN=$null
  $env:NOPPA_TRACK_TEST='offline'
  node apps/desktop/main.ts
  if ($LASTEXITCODE) { throw 'Cached profile check failed' }
} finally {
  $env:NOPPA_TMDB_TOKEN=$token
  $env:NOPPA_DB=$oldDb
  $env:NOPPA_DESKTOP_SMOKE=$oldSmoke
  $env:NOPPA_TRACK_TEST=$oldMode
}
