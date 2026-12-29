#Requires -Version 7.4
# Build the native x64 owner-test installer from the pinned native inputs.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
    [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Run in native x64 Windows Developer PowerShell.'
}
if ($env:OPENCODE_RUNE_BUILD_CHANNEL -cne 'stable') { throw 'Set OPENCODE_RUNE_BUILD_CHANNEL=stable.' }
$version = $env:OPENCODE_RUNE_VERSION
if ($version -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$') { throw 'Invalid build version.' }
if (!$env:OPENCODE_CLI_VERSION) { throw 'Set the bundled service version.' }
if (!$env:OD_OUTPUT) { throw 'Set the package output directory with OD_OUTPUT.' }
foreach ($name in @('OPENCODE_RUNE_CLI_BIN', 'OPENDILIGENCE_ENGINES')) {
    $path = [Environment]::GetEnvironmentVariable($name)
    if (!$path -or ![IO.Path]::IsPathFullyQualified($path) -or !(Test-Path -LiteralPath $path)) {
        throw "Set $name to an absolute path to the native build input."
    }
}

$env:OPENCODE_RUNE_ONE_FILE = '0'
$env:OPENCODE_RUNE_PGO_GENERATE = '0'
Remove-Item Env:GITHUB_HEAD_REF, Env:OPENCODE_RUNE_PGO_PROFILE, Env:OPENCODE_RUNE_PGO_STAMP -ErrorAction SilentlyContinue
$output = [IO.Path]::GetFullPath($env:OD_OUTPUT)
$desktop = Join-Path $PSScriptRoot '../../packages/desktop'
$work = [IO.Directory]::CreateTempSubdirectory('od-windows-').FullName
Push-Location $desktop
try {
    $recipe = './apps/installer/scripts/package.ps1'
    & $recipe -Out $work -Arch x64 -Profile release-thin -NoPgo -StageOnly
    $stage = Join-Path $work 'stage'

    # Rune counts directories and PAX extension headers as entries. Budget
    # one additional header per path, including all engines and the desktop.
    $items = @(Get-ChildItem -LiteralPath $stage -Force -Recurse)
    $sizes = $items | Where-Object { !$_.PSIsContainer } | Measure-Object -Property Length -Sum -Maximum
    if (2 * $items.Count -gt 32768 -or $sizes.Sum -gt 2GB -or $sizes.Maximum -gt 1GB) {
        throw "Stage exceeds setup budget: $($items.Count) paths, $($sizes.Sum) bytes"
    }
    Write-Host "Setup stage: $($items.Count) paths, $($sizes.Sum) bytes"

    # Embed the stage into the setup executable using the Rune installer recipe.
    $payload = Join-Path $work 'install.tar.zst'
    $entries = @(Get-ChildItem -Force -LiteralPath $stage | Sort-Object Name | ForEach-Object Name)
    & "$env:SystemRoot/System32/tar.exe" --format paxr --zstd --options 'zstd:compression-level=19,zstd:threads=0' -cf $payload -C $stage -- @entries
    if (!(Test-Path -LiteralPath $payload -PathType Leaf) -or (Get-Item -LiteralPath $payload).Length -eq 0) {
        throw 'Missing or empty setup payload.'
    }
    # Free the unpacked stage before Cargo embeds the archive in the installer.
    Remove-Item -LiteralPath $stage -Recurse -Force
    & $recipe -Out $output -Arch x64 -Profile release-thin -Payload $payload
} finally {
    Pop-Location
    Remove-Item -LiteralPath $work -Recurse -Force
}
