param($file,$case)
Set-Content $file 'alice'
if($case -eq 'explicit'){ icacls $file /grant '*S-1-5-11:(R)' }
if($case -eq 'protected'){ icacls $file /inheritance:r /grant '*S-1-5-32-545:(M)' '*S-1-5-11:(R)' }
"made by $(whoami)"
