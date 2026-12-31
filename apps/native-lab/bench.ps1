# Run sequentially to avoid contending for the decoder or the same WebView profile.
param([string]$Root='D:\anime',[string]$Python='D:\novelai\ComfyUI-aki-v3\python\python.exe',
      [ValidateSet('electron','native','edge')][string]$Engine='electron',[switch]$Frames)
$ErrorActionPreference='Stop'
if ($Frames) {
  if ($Engine -eq 'native') { throw 'Choose the JASSUB host for paired screenshots.' }
  $env:NOPPA_EMBEDDED='1'
  try {
    & ./apps/player-lab/compare.ps1 -Root $Root -Python $Python -Engine $Engine -Cases '294 306 0 7 26'
  } finally { Remove-Item Env:NOPPA_EMBEDDED }
} else {
  & $Python -B apps/player-lab/perf.py $Root $Engine 294 26 250 306 368 --overlay
}
exit $LASTEXITCODE
