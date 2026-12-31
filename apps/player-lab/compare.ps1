# Compare paused frames with no system fallback supplied to JASSUB.
param([string]$Root='D:\anime',[ValidateSet('electron','edge')][string]$Engine='electron',
      [string]$Python='D:\novelai\ComfyUI-aki-v3\python\python.exe',[string]$Cases='294 306 0 7 26')
$ErrorActionPreference='Stop'
$env:NOPPA_LAB=(Resolve-Path .temp/attachment-control).Path
$env:NOPPA_EDGE='C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$env:NOPPA_MPV='C:\Program Files\BlueberryAirplay\mpv.exe'
& $Python -B apps/player-lab/compare.py $Root $Engine ($Cases.Split(' '))
exit $LASTEXITCODE
