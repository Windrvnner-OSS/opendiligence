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
  Get-Content $o -ErrorAction SilentlyContinue | ForEach-Object { "    $_" }
  "    exit=$($p.ExitCode)" }
foreach($case in 'plain','creator','explicit','protected'){
  $d="$root\$case"; New-Item -ItemType Directory $d | Out-Null
  if($case -eq 'creator'){ icacls $d /inheritance:r /grant '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)M' '*S-1-3-0:(OI)(CI)(IO)F' | Out-Null }
  foreach($v in 'old','new'){
    "== $case / $v"
    $f="$d\$v.xlsx"
    As $alice "$root\make.ps1" "'$f' '$case'"
    As $bob "$root\save.ps1" "'$f' '$v'"
  }
}
