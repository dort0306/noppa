# Run from the repository root. The lab reads disposable clips and never opens a catalog.
param(
  [string]$Lab = 'D:\workspace\muqi-player',
  [ValidateSet('electron','edge','mpv')][string]$Engine = 'electron',
  [string]$Electron = '.temp\electron\electron.exe',
  [string]$Mpv = 'C:\Program Files\BlueberryAirplay\mpv.exe'
)
$ErrorActionPreference = 'Stop'
$env:NOPPA_LAB = (Resolve-Path $Lab).Path
$env:NOPPA_ASS = Join-Path $env:NOPPA_LAB 'sample.ass'
if (Test-Path "$env:WINDIR\Fonts\msyh.ttc") { $env:NOPPA_FONT = "$env:WINDIR\Fonts\msyh.ttc" }
$env:NOPPA_EDGE = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$failed = @()
foreach ($name in 'avc','hevc','av1','uhd') {
  $movie = Join-Path $env:NOPPA_LAB "$name.mkv"
  Write-Output "$Engine $name"
  if ($Engine -eq 'mpv') {
    # A fixed timestamp produces a subtitle reference independent of playback speed.
    node apps/player-lab/reference.mjs $Mpv $movie $name
  } elseif ($Engine -eq 'edge') {
    node apps/player-lab/main.cjs $movie --smoke
  } else {
    & $Electron apps/player-lab/main.cjs $movie --smoke 2>&1 | Out-String
  }
  if ($LASTEXITCODE -ne 0) { $failed += "$name ($LASTEXITCODE)" }
}
if ($failed.Count) { throw "Failed clips: $failed" }
