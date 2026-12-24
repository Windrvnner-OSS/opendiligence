$ErrorActionPreference='Stop'
function New-User($n){ $p=ConvertTo-SecureString ("Aa1!" + [guid]::NewGuid()) -AsPlainText -Force; New-LocalUser $n -Password $p -PasswordNeverExpires | Out-Null; Add-LocalGroupMember -Group Users -Member $n -ErrorAction SilentlyContinue; New-Object System.Management.Automation.PSCredential("$env:COMPUTERNAME\$n",$p) }
$alice=New-User 'alice'; $bob=New-User 'bob'
$root='C:\probe'; New-Item -ItemType Directory $root | Out-Null
icacls $root /inheritance:r /grant '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)M' | Out-Null
Copy-Item "$PSScriptRoot\*.ps1" $root
function As($cred,$script,$argv){ 
  $o="$root\out-$([guid]::NewGuid()).txt"
  $line = "& '$script' $argv *> '$o'; exit `$LASTEXITCODE"
  $e=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($line))
  $p=Start-Process powershell.exe -Credential $cred -WorkingDirectory $root -Wait -PassThru -ArgumentList "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $e"
  Get-Content $o -ErrorAction SilentlyContinue | Where-Object { $_ -notmatch 'CLIXML|<Objs' } | ForEach-Object { "    $_" }
  "    exit=$($p.ExitCode)" }
$bun=(Get-Command bun.exe).Source; Copy-Item $bun "$root\bun.exe"
$core="$env:GITHUB_WORKSPACE\packages\core"
Set-Content "$root\run.ps1" "param(`$dir,`$data,`$text,`$restore); Set-Location '$core'; `$env:TEMP=`$data; `$env:TMP=`$data; New-Item -ItemType Directory -Force `$data | Out-Null; & '$root\bun.exe' ./test/diligence/zz-owner.ts `$dir `$data `$text `$restore; exit `$LASTEXITCODE"
foreach($case in 'plain','creator','explicit','protected'){
  $d="$root\$case"; New-Item -ItemType Directory $d | Out-Null
  if($case -eq 'creator'){ icacls $d /inheritance:r /grant '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)M' '*S-1-3-0:(OI)(CI)(IO)F' | Out-Null }
  "== $case"
  As $alice "$root\make.ps1" "'$d\Working.xlsx' '$case'"
  "  before: $((Get-Acl "$d\Working.xlsx").Sddl)"
  "  bob saves over alice's"; As $bob "$root\run.ps1" "'$d' '$root\bob-$case' 'bob' 'yes'"
  "  bob again"; As $bob "$root\run.ps1" "'$d' '$root\bob-$case' 'bob2' ''"
  "  after:  $((Get-Acl "$d\Working.xlsx").Sddl)"
  "  alice saves over bob's"; As $alice "$root\run.ps1" "'$d' '$root\alice-$case' 'alice2' ''"
}
exit 0
