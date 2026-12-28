# cli-desk CPU probe: total CPU seconds across electron processes over a 30s window.
# Usage: powershell -NoProfile -File E:\Workstation\01-apps\CLI-desk\scripts\perf-cpu.ps1
# NOTE: PS 5.1 Measure-Object -Sum rejects TimeSpan; sum TotalSeconds manually.
function Get-ElectronCpuSeconds {
  (Get-Process electron -ErrorAction SilentlyContinue |
    ForEach-Object { $_.TotalProcessorTime.TotalSeconds } |
    Measure-Object -Sum).Sum
}
$a = Get-ElectronCpuSeconds
Start-Sleep 30
$b = Get-ElectronCpuSeconds
"CPU seconds/30s: " + [math]::Round($b - $a, 2)
