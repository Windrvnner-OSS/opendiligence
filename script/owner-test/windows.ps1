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
if ($env:OD_CANDIDATE -cnotin @('F', 'X')) { throw 'Set OD_CANDIDATE to F or X.' }
foreach ($name in @('OPENCODE_RUNE_CLI_BIN', 'OPENDILIGENCE_ENGINES')) {
    $path = [Environment]::GetEnvironmentVariable($name)
    if (!$path -or ![IO.Path]::IsPathFullyQualified($path) -or !(Test-Path -LiteralPath $path)) {
        throw "Set $name to an absolute path to the native build input."
    }
}

function Assert-X64PE([string] $Path) {
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($Path))
    try {
        if ($reader.ReadUInt16() -ne 0x5A4D) { throw "Invalid DOS signature in $Path." }
        $reader.BaseStream.Position = 0x3C
        $reader.BaseStream.Position = $reader.ReadUInt32()
        if ($reader.ReadUInt32() -ne 0x00004550 -or $reader.ReadUInt16() -ne 0x8664) {
            throw "Expected an x64 PE file at $Path."
        }
    } finally {
        $reader.Dispose()
    }
}

function Get-Sha256([string] $Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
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
    $exe = Join-Path $stage 'opencode-desktop.exe'
    $cli = Join-Path $stage 'opencode-cli.exe'
    $officeDir = Join-Path $stage 'engines/office/OpenCode Office Engine'
    $office = Join-Path $officeDir 'opencode-office-engine.exe'
    $workbook = Join-Path $officeDir 'opencode-workbook.exe'
    $browser = Join-Path $stage 'engines/browser/OpenCode Browser Engine'
    $binaries = @($exe, (Join-Path $stage 'opencode-desktop.dll'), $cli, $office)
    foreach ($file in @('opencode-browser-engine.exe', 'opencode-browser-engine.dll', 'chrome_elf.dll', 'libcef.dll')) {
        $binaries += Join-Path $browser $file
    }
    foreach ($binary in $binaries) {
        Assert-X64PE $binary
    }
    # As in Rune's --version check, pipe the GUI executable to a consumer
    # so PowerShell waits for it and captures stdout before comparing pins.
    $backendPin = (& $exe --backend-sha256 | Out-String).Trim()
    if ($backendPin -cnotmatch '^[0-9a-f]{64}$') { throw 'Desktop did not report a valid backend digest.' }
    if ((Get-Sha256 $cli) -cne $backendPin) { throw 'Wrong packaged backend digest.' }
    $officePin = (& $cli --office-sha256 | Out-String).Trim()
    if ($officePin -cnotmatch '^[0-9a-f]{64}$') { throw 'Backend did not report a valid Office digest.' }
    if ((Get-Sha256 $office) -cne $officePin) { throw 'Wrong packaged Office digest.' }
    if ($env:OD_CANDIDATE -ceq 'X') {
        Assert-X64PE $workbook
        if ((Get-Sha256 $workbook) -cne $env:OPENDILIGENCE_WORKBOOK_SHA256) { throw 'Wrong packaged workbook digest.' }
    } elseif (Test-Path -LiteralPath $workbook) {
        throw 'Unexpected workbook component in F.'
    }
    & $exe --office-check | Out-Host

    # Embed the validated stage into the setup executable using the Rune installer recipe.
    $payload = Join-Path $work 'install.tar.zst'
    $entries = @(Get-ChildItem -Force -LiteralPath $stage | Sort-Object Name | ForEach-Object Name)
    & "$env:SystemRoot/System32/tar.exe" --format paxr --zstd --options 'zstd:compression-level=19,zstd:threads=0' -cf $payload -C $stage -- @entries
    & $recipe -Out $work -Arch x64 -Profile release-thin -Payload $payload
    $setup = Join-Path $work "OpenDiligence-$version-windows-x64-setup.exe"
    Assert-X64PE $setup
    New-Item -ItemType Directory -Force -Path $output | Out-Null
    Copy-Item -LiteralPath $setup -Destination $output -Force
} finally {
    Pop-Location
    Remove-Item -LiteralPath $work -Recurse -Force
}
