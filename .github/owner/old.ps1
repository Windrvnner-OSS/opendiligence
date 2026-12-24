$ErrorActionPreference = 'Stop'
$phase = 2
try {
  $sections = [System.Security.AccessControl.AccessControlSections]
  $required = $sections::Access -bor $sections::Owner -bor $sections::Group
  $from = [System.IO.File]::GetAccessControl($env:OPENCODE_QA_ORIGINAL, $required)
  $to = [System.IO.File]::GetAccessControl($env:OPENCODE_QA_TEMP, $required)
  $expected = $from.GetSecurityDescriptorSddlForm($required)
  if ($to.GetSecurityDescriptorSddlForm($required) -ceq $expected) { exit 0 }

  # Only mark changed sections for writing. Rewriting an unchanged owner or group can need extra privileges.
  $phase = 3
  foreach ($section in @($sections::Access, $sections::Owner, $sections::Group)) {
    $value = $from.GetSecurityDescriptorSddlForm($section)
    if ($to.GetSecurityDescriptorSddlForm($section) -cne $value) {
      $to.SetSecurityDescriptorSddlForm($value, $section)
    }
  }
  [System.IO.File]::SetAccessControl($env:OPENCODE_QA_TEMP, $to)

  $phase = 4
  $actual = [System.IO.File]::GetAccessControl($env:OPENCODE_QA_TEMP, $required)
  if ($actual.GetSecurityDescriptorSddlForm($required) -cne $expected) { exit $phase }
  exit 0
} catch { $_.Exception.Message; exit $phase }