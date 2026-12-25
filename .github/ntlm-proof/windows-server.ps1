# A test proxy where Windows itself checks the sign-in (.NET NegotiateAuthentication, the server side of SSPI).
param([int]$Port, [string]$Package)
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
$listener.Start()
while ($true) {
  $client = $listener.AcceptTcpClient()
  $stream = $client.GetStream()
  $options = [System.Net.Security.NegotiateAuthenticationServerOptions]::new()
  $options.Package = $Package
  $auth = [System.Net.Security.NegotiateAuthentication]::new($options)
  $bytes = [byte[]]::new(131072)
  while (($read = $stream.Read($bytes, 0, $bytes.Length)) -gt 0) {
    $text = [System.Text.Encoding]::ASCII.GetString($bytes, 0, $read)
    $reply = "HTTP/1.1 407 Sign in`r`nProxy-Authenticate: $Package`r`nContent-Length: 0`r`n`r`n"
    if ($text -match "Proxy-Authorization: $Package (\S+)") {
      $status = [System.Net.Security.NegotiateAuthenticationStatusCode]::GenericFailure
      $token = $auth.GetOutgoingBlob($Matches[1], [ref]$status)
      if ($status -eq 'Completed') { Write-Host "proxy: signed in as $($auth.RemoteIdentity.Name) with $($auth.Package)"; $reply = "HTTP/1.1 200 Connected`r`n`r`nsigned in as $($auth.RemoteIdentity.Name) with $($auth.Package)" }
      elseif ($status -eq 'ContinueNeeded') { $reply = "HTTP/1.1 407 Sign in`r`nProxy-Authenticate: $Package $token`r`nContent-Length: 0`r`n`r`n" }
      else { $reply = "HTTP/1.1 407 Sign in`r`nX-Status: $status`r`nProxy-Authenticate: $Package`r`nContent-Length: 0`r`n`r`n" }
    }
    $out = [System.Text.Encoding]::ASCII.GetBytes($reply)
    $stream.Write($out, 0, $out.Length)
    if ($reply -match '^HTTP/1.1 200') { break }
  }
  $client.Close()
}
