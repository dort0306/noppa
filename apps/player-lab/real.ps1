param([string]$Root='D:\anime',[string]$Engine='edge',[string]$Python='D:\novelai\ComfyUI-aki-v3\python\python.exe',[string]$Cases='50 56 26 318 232 239 306 112 368 14 250 7 100')
if (!$env:NOPPA_LAB) { $env:NOPPA_LAB=(Resolve-Path .temp/attachment-control).Path }
$env:NOPPA_FONT="$env:WINDIR\Fonts\msyh.ttc"
$env:NOPPA_EDGE='C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$env:NOPPA_MPV='C:\Program Files\BlueberryAirplay\mpv.exe'
& $Python -B apps/player-lab/real.py $Root $Engine ($Cases.Split(' '))
exit $LASTEXITCODE


