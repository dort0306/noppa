# Live API smoke with a temporary source. No existing source IDs or paths are read.
$ErrorActionPreference='Stop'
if (!$env:NOPPA_TMDB_TOKEN) { throw 'Set NOPPA_TMDB_TOKEN first' }
$base=New-Item -ItemType Directory (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
$media=New-Item -ItemType Directory (Join-Path $base media)
$oldDb=$env:NOPPA_DB
$oldSmoke=$env:NOPPA_DESKTOP_SMOKE
$oldMode=$env:NOPPA_TRACK_TEST
try {
  $env:NOPPA_DB=Join-Path $base test.sqlite
  foreach ($name in '葬送のフリーレン - 01 [1080p].mkv','葬送のフリーレン - 02 [1080p].mkv','Inception.mkv') {
    New-Item -ItemType File -Path (Join-Path $media $name) | Out-Null
  }
  $source=(node apps/cli/main.ts add "$media" | ConvertFrom-Json).id
  node apps/cli/main.ts scan $source | Out-Null
  if ($LASTEXITCODE) { throw 'Scan failed' }
  $env:NOPPA_DESKTOP_SMOKE='1'
  $env:NOPPA_TRACK_TEST='batch'
  node apps/desktop/main.ts
  if ($LASTEXITCODE) { throw 'Desktop batch smoke failed' }
} finally {
  $env:NOPPA_DB=$oldDb
  $env:NOPPA_DESKTOP_SMOKE=$oldSmoke
  $env:NOPPA_TRACK_TEST=$oldMode
}
