#Requires -Version 7.4
# Drive the browser engine over its private socket (AF_UNIX on macOS and Windows): open one loopback
# page in the given context, keep it visible for a while, then shut the engine down. Small events go
# to the log so the caller can confirm the page loaded. Used by egress.py (issue #51).
param(
  [Parameter(Mandatory)][string]$Socket,
  [Parameter(Mandatory)][string]$Url,
  [Parameter(Mandatory)][int]$Seconds,
  [Parameter(Mandatory)][ValidateSet('default', 'private')][string]$Context,
  [Parameter(Mandatory)][string]$Log
)
$ErrorActionPreference = 'Stop'
$out = [IO.StreamWriter]::new($Log)
$out.AutoFlush = $true
$deadline = [DateTime]::UtcNow.AddSeconds(30)
$sock = $null
while (-not $sock -and [DateTime]::UtcNow -lt $deadline) {
  try {
    $s = [Net.Sockets.Socket]::new([Net.Sockets.AddressFamily]::Unix, [Net.Sockets.SocketType]::Stream, [Net.Sockets.ProtocolType]::Unspecified)
    $s.Connect([Net.Sockets.UnixDomainSocketEndPoint]::new($Socket))
    $sock = $s
  } catch {
    Start-Sleep -Milliseconds 200
  }
}
if (-not $sock) { $out.WriteLine('no connection'); exit 1 }
$out.WriteLine('connected')
$stream = [Net.Sockets.NetworkStream]::new($sock, $true)
$writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
$writer.NewLine = "`n"
$reader = [IO.StreamReader]::new($stream)
function Send($message) { $writer.WriteLine(($message | ConvertTo-Json -Compress -Depth 5)) }
function Open-Page {
  Send @{ type = 'open_tab'; tab_id = 1; url = $Url; width_pt = 900; height_pt = 700; scale = 1.0; focused = $true; context = @{ kind = $Context } }
  Send @{ type = 'set_visible_tabs'; tab_ids = @(1) }
}

Send @{ type = 'hello'; mach_service = $null; pid = $PID; software_frames = $true; tab_lifecycle = $true }
$opened = $false
$openBy = [DateTime]::UtcNow.AddSeconds(15)
$end = [DateTime]::UtcNow.AddSeconds($Seconds)
$pending = $reader.ReadLineAsync()
while ([DateTime]::UtcNow -lt $end) {
  if (-not $opened -and [DateTime]::UtcNow -gt $openBy) { Open-Page; $opened = $true; $out.WriteLine('opened without ready') }
  if (-not $pending.Wait(500)) { continue }
  $line = $pending.Result
  if ($null -eq $line) { $out.WriteLine('engine closed the socket'); break }
  # Frames are large base64 images; keep only small control events.
  if ($line.Length -lt 4000) { $out.WriteLine($line) }
  if (-not $opened -and $line -match '"type"\s*:\s*"ready"') { Open-Page; $opened = $true }
  $pending = $reader.ReadLineAsync()
}
try {
  Send @{ type = 'close_tab'; tab_id = 1 }
  Send @{ type = 'shutdown' }
} catch {
  $out.WriteLine('shutdown not sent')
}
Start-Sleep -Seconds 3
$sock.Dispose()
$out.Dispose()
