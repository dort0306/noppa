# Use the same five clips for both variants, with no concurrent playback jobs.
param([ValidateSet('edge','electron')][string]$Engine='electron',
      [string]$Root='D:\anime',[string]$Python='D:\novelai\ComfyUI-aki-v3\python\python.exe')
foreach ($mode in 'baseline','tuned') {
  Write-Output $mode
  $flags = @()
  if ($mode -eq 'baseline') { $flags += '--baseline' }
  & $Python -B apps/player-lab/perf.py $Root $Engine 294 26 250 306 368 @flags
  if ($LASTEXITCODE) { throw 'Performance runner failed' }
}
