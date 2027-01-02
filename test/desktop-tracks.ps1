# Generate only synthetic streams in a new catalog. Never reuse the user's history.
param([switch]$Details)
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
  if ($Details) {
    $env:NOPPA_TRACK_TEST='details'
    foreach ($episode in 'S01E02','S01E03','S02E01') {
      Copy-Item -LiteralPath (Join-Path $media 'Sample S01E01.mkv') -Destination (Join-Path $media "Sample $episode.mkv")
    }
  }
  $source=(node apps/cli/main.ts add "$media" | ConvertFrom-Json).id
  node apps/cli/main.ts scan $source | Out-Null
  if ($LASTEXITCODE) { throw 'Scan failed' }
  if ($Details) {
    # Bind only the four synthetic items, independent of local parser versions.
    $item=node --input-type=module -e @'
import {Library} from './packages/core/index.ts'
const library=new Library(process.env.NOPPA_DB)
await library.worker()
const work=library.createGroup('work','星海航线')
for (const row of library.browse('home','',0)) {
  const [,season,episode]=row.filename.match(/S(\d+)E(\d+)/)
  let revision=Number(library.detail(row.id).item.revision)
  library.edit(row.id,revision++,'season',Number(season))
  library.edit(row.id,revision++,'episode',Number(episode))
  library.assign(row.id,revision,work.id)
  if (season==='01' && episode==='02') console.log(row.id)
}
library.close()
'@
    if ($LASTEXITCODE -or !$item) { throw 'Series setup failed' }
  }
  node apps/desktop/main.ts
  if ($LASTEXITCODE) { throw 'Desktop check failed' }
  if (!$Details) { $item=(node apps/cli/main.ts items | ConvertFrom-Json)[0].id }
  $history=node apps/cli/main.ts history $item | ConvertFrom-Json
  if ($history.state -ne 'stopped' -or $history.watched -or $history.position_ms -lt 4200) { throw 'Invalid history' }
  Write-Output "Stopped at $($history.position_ms) ms"
} finally {
  $env:NOPPA_DB=$oldDb
  $env:NOPPA_DESKTOP_SMOKE=$oldSmoke
  $env:NOPPA_TRACK_TEST=$oldTracks
}
