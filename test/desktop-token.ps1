# Test real OS encryption with a disposable placeholder, never a user credential.
$ErrorActionPreference='Stop'
$base=New-Item -ItemType Directory (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
$oldDb=$env:NOPPA_DB
$oldSmoke=$env:NOPPA_DESKTOP_SMOKE
$oldMode=$env:NOPPA_TRACK_TEST
$oldToken=$env:NOPPA_TMDB_TOKEN
try {
  $env:NOPPA_DB=Join-Path $base test.sqlite
  $env:NOPPA_DESKTOP_SMOKE='1'
  $env:NOPPA_TMDB_TOKEN=$null
  $env:NOPPA_TRACK_TEST='tokenSave'
  node apps/desktop/main.ts
  if ($LASTEXITCODE) { throw 'Token save failed' }
  $path=Join-Path $base noppa-tmdb.bin
  foreach ($file in $path,$env:NOPPA_DB) {
    if ([Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($file)).Contains('noppa-fixture-only')) {throw 'Plaintext token'}
  }
  $env:NOPPA_TRACK_TEST='tokenRead'
  node apps/desktop/main.ts
  if ($LASTEXITCODE -or (Test-Path $path)) {throw 'Token reload or removal failed'}
} finally {
  $env:NOPPA_DB=$oldDb
  $env:NOPPA_DESKTOP_SMOKE=$oldSmoke
  $env:NOPPA_TRACK_TEST=$oldMode
  $env:NOPPA_TMDB_TOKEN=$oldToken
}
