param($file,$v)
$t="$file.tmp"; Set-Content $t 'bob'
"original: " + (Get-Acl $file).Sddl
"temp:     " + (Get-Acl $t).Sddl
$env:OPENCODE_QA_ORIGINAL=$file; $env:OPENCODE_QA_TEMP=$t
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PSScriptRoot\$v.ps1"
$c=$LASTEXITCODE
"copy exit: $c"
exit $c
