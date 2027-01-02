# Generate only synthetic streams in a new catalog. Never reuse the user's history.
$ErrorActionPreference='Stop'
$base=New-Item -ItemType Directory (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
$media=New-Item -ItemType Directory (Join-Path $base media)
$oldDb=$env:NOPPA_DB
$oldSmoke=$env:NOPPA_DESKTOP_SMOKE
$oldTracks=$env:NOPPA_TRACK_TEST
try {
  $env:NOPPA_DB=Join-Path $base test.sqlite
  $env:NOPPA_DESKTOP_SMOKE='1'
  $env:NOPPA_TRACK_TEST='1'
  $sub=Join-Path $base sample.srt
  "1`n00:00:00,100 --> 00:00:19,000`nEmbedded test`n" | Set-Content $sub -Encoding utf8
  ffmpeg -v error -f lavfi -i testsrc2=size=320x180:rate=30 -f lavfi -i sine=frequency=440 -f lavfi -i sine=frequency=660 -i $sub -map 0:v -map 1:a -map 2:a -map 3:s -metadata:s:a:0 language=jpn -metadata:s:a:1 language=eng -t 20 -c:v libopenh264 -c:a aac -c:s srt (Join-Path $media 'Sample S01E01.mkv')
  if ($LASTEXITCODE) { throw 'Fixture generation failed' }
  $source=(node apps/cli/main.ts add "$media" | ConvertFrom-Json).id
  node apps/cli/main.ts scan $source | Out-Null
  if ($LASTEXITCODE) { throw 'Scan failed' }
  node apps/desktop/main.ts
  if ($LASTEXITCODE) { throw 'Desktop check failed' }
  $item=(node apps/cli/main.ts items | ConvertFrom-Json)[0].id
  $history=node apps/cli/main.ts history $item | ConvertFrom-Json
  if ($history.state -ne 'stopped' -or $history.watched -or $history.position_ms -lt 4200) { throw 'Invalid history' }
  Write-Output "Stopped at $($history.position_ms) ms"
} finally {
  $env:NOPPA_DB=$oldDb
  $env:NOPPA_DESKTOP_SMOKE=$oldSmoke
  $env:NOPPA_TRACK_TEST=$oldTracks
}
