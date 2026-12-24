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
foreach($case in 'plain','creator','explicit','protected','moved'){
  $d="$root\$case"; New-Item -ItemType Directory $d | Out-Null
  if($case -eq 'creator'){ icacls $d /inheritance:r /grant '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)M' '*S-1-3-0:(OI)(CI)(IO)F' | Out-Null }
  "== $case"
  As $alice "$root\make.ps1" "'$d\Working.xlsx' '$case'"
  if($case -eq 'moved'){
    $r="$root\restricted"; New-Item -ItemType Directory $r | Out-Null
    icacls $r /inheritance:r /grant '*S-1-5-32-544:(OI)(CI)F' 'alice:(OI)(CI)M' 'bob:(OI)(CI)M' | Out-Null
    Set-Content "$r\Working.xlsx" 'alice'; Remove-Item "$d\Working.xlsx"; Move-Item "$r\Working.xlsx" "$d\Working.xlsx"
    icacls "$d\Working.xlsx" /setowner alice | Out-Null
  }
  if($case -in 'creator','moved'){
    Copy-Item "$d\Working.xlsx" "$d\replaced.xlsx"; $acl=$null
    Set-Content "$root\replace.ps1" "param(`$f); Set-Content `"`$f.tmp`" 'x'; 'original '+(Get-Acl `$f).Sddl; [IO.File]::Replace(`"`$f.tmp`", `$f, [NullString]::Value); 'replaced '+(Get-Acl `$f).Sddl"
    if($case -eq 'moved'){ Remove-Item "$d\replaced.xlsx"; Set-Content "$r\replaced.xlsx" 'a'; Move-Item "$r\replaced.xlsx" "$d\replaced.xlsx" }
    "  windows' own ReplaceFile by bob"; As $bob "$root\replace.ps1" "'$d\replaced.xlsx'"; Remove-Item "$d\replaced.xlsx"
  }
  "  before: $((Get-Acl "$d\Working.xlsx").Sddl)"
  "  bob saves over alice's"; As $bob "$root\run.ps1" "'$d' '$root\bob-$case' 'bob' 'yes'"
  "  bob again"; As $bob "$root\run.ps1" "'$d' '$root\bob-$case' 'bob2' ''"
  "  after:  $((Get-Acl "$d\Working.xlsx").Sddl)"
  "  alice saves over bob's"; As $alice "$root\run.ps1" "'$d' '$root\alice-$case' 'alice2' ''"
}
exit 0
