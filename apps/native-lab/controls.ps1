# Exercise the Vue bridge with the existing synthetic two-track lab MKV.
param([string]$Lab='D:\workspace\muqi-player')
$ErrorActionPreference='Stop'
$env:NOPPA_UI_CHECK='1'
try {
    $output = & .\.temp\native\native-lab.exe (Join-Path $Lab 'avc.mkv')
    $output
    if ($LASTEXITCODE -or $output -notcontains 'PASS controls') { throw 'Native control test failed' }
} finally { Remove-Item Env:NOPPA_UI_CHECK }
