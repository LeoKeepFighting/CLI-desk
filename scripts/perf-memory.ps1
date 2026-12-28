# cli-desk memory by process role (same methodology as 2026-12-28 baseline: 434MB total).
# Usage: powershell -NoProfile -File E:\Workstation\01-apps\CLI-desk\scripts\perf-memory.ps1
# NOTE: keep this file PURE ASCII (PS 5.1 mis-parses BOM-less UTF-8 with CJK).
Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | ForEach-Object {
  $cl = $_.CommandLine
  # electron.exe without a --type flag IS the main process
  $role = if ($cl -match '--type=([a-z-]+)') { $Matches[1] } else { 'main' }
  $p = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
  if ($p) { "{0,-6} {1,-14} {2,5} MB WS  {3,5} MB Priv" -f $_.ProcessId, $role, [math]::Round($p.WorkingSet64/1MB), [math]::Round($p.PrivateMemorySize64/1MB) }
}
Get-Process electron -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum | ForEach-Object { "TOTAL WS: {0} MB" -f [math]::Round($_.Sum/1MB) }
