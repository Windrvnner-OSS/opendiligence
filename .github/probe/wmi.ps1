# Who asked the Windows management service for what, per half minute.
param($names)
$map = Get-Content $names -Raw | ConvertFrom-Json -AsHashtable
wevtutil sl Microsoft-Windows-WMI-Activity/Trace /e:false /q:true
$events = Get-WinEvent -LogName Microsoft-Windows-WMI-Activity/Trace -Oldest -ErrorAction SilentlyContinue | Where-Object Id -eq 11
"WMI requests: $($events.Count)"
$first = ($events | Select-Object -First 1).TimeCreated
$rows = $events | ForEach-Object {
  $m = $_.Message
  $id = if ($m -match 'ClientProcessId = (\d+)') { $Matches[1] }
  $op = if ($m -match 'Operation = (.*?); ') { $Matches[1] }
  [pscustomobject]@{ Slot = [int][math]::Floor(($_.TimeCreated - $first).TotalSeconds / 30) * 30; Who = "$($map[$id])"; Op = $op }
}
$rows | Group-Object Who, Op | Sort-Object Count -Descending | Select-Object -First 25 | ForEach-Object { "WMI $($_.Count) x $($_.Name)" }
$rows | Group-Object Slot | ForEach-Object { "WMISLOT $($_.Name)s $($_.Count)" }
