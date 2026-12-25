# Every 2 s: total CPU, disk queue, and the processes that used the most CPU. Runs beside the tests, never inside them.
$cores = [Environment]::ProcessorCount
$before = @{}
$last = Get-Date
while ($true) {
  Start-Sleep -Milliseconds 2000
  $now = Get-Date
  $span = ($now - $last).TotalSeconds
  $last = $now
  $next = @{}
  $used = foreach ($p in Get-Process -ErrorAction SilentlyContinue) {
    $cpu = $p.TotalProcessorTime.TotalSeconds
    if ($null -eq $cpu) { continue }
    $key = "$($p.Id)"
    $next[$key] = $cpu
    if ($before.ContainsKey($key)) { [pscustomobject]@{ Name = "$($p.Name)/$($p.Id)"; Cpu = $cpu - $before[$key] } }
  }
  $before = $next
  $disk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" -ErrorAction SilentlyContinue
  $mem = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
  $top = ($used | Sort-Object Cpu -Descending | Select-Object -First 6 | ForEach-Object { "$($_.Name)=$([math]::Round($_.Cpu, 1))" }) -join ' '
  $sum = [math]::Round(100 * ($used | Measure-Object Cpu -Sum).Sum / $span / $cores)
  "SAMPLE $($now.ToUniversalTime().ToString('HH:mm:ss')) span=$([math]::Round($span, 1)) cpu=$sum% queue=$($disk.CurrentDiskQueueLength) disk=$($disk.PercentDiskTime)% freeMB=$([math]::Round($mem.FreePhysicalMemory / 1024)) $top"
}
