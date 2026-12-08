# Stage everything the Tauri bundle ships under src-tauri\resources\.
# PowerShell twin of scripts/stage-resources.sh; see that file for the layout.
#
# Usage: .\scripts\stage-resources.ps1 [-Target <triple>] [-OutDir <dir>]
#   -Target  Rust target triple; defaults to $env:UV_TARGET, then the host.
#   -OutDir  Defaults to src-tauri\resources.
#
# Re-run this after any change under python\ before a release build; build.rs
# refuses a release build whose staged files no longer match the sources.

param(
    [string]$Target = $env:UV_TARGET,
    [string]$OutDir
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$PythonDir = Join-Path $ProjectRoot "python"
if (-not $OutDir) {
    $OutDir = Join-Path (Join-Path $ProjectRoot "src-tauri") "resources"
}

function Fail([string]$Message) {
    Write-Error "ERROR: $Message" -ErrorAction Continue
    exit 1
}

function Get-HostTriple {
    $Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    if ($env:OS -eq "Windows_NT") {
        if ($Arch -eq "X64") { return "x86_64-pc-windows-msvc" }
        return "aarch64-pc-windows-msvc"
    }
    if ($IsMacOS) {
        if ($Arch -eq "Arm64") { return "aarch64-apple-darwin" }
        return "x86_64-apple-darwin"
    }
    if ($Arch -eq "X64") { return "x86_64-unknown-linux-gnu" }
    return "aarch64-unknown-linux-gnu"
}

function Get-Sha256([string]$Path) {
    (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
}

function Write-LfFile([string]$Path, [string[]]$Lines) {
    $Text = ($Lines -join "`n") + "`n"
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding $false))
}

$HostTriple = Get-HostTriple
if (-not $Target) { $Target = $HostTriple }

switch ($Target) {
    "aarch64-apple-darwin" { $Variants = @("mps"); $UvName = "uv" }
    "x86_64-pc-windows-msvc" { $Variants = @("cpu", "cu132", "cu126"); $UvName = "uv.exe" }
    "x86_64-unknown-linux-gnu" { $Variants = @("cpu", "cu132", "cu126", "rocm"); $UvName = "uv" }
    default { $Variants = @(); $UvName = "uv" } # download-uv.ps1 explains the error
}

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$OutDir = (Resolve-Path $OutDir).Path
Write-Host "==> Staging bundle resources for $Target into $OutDir"

# 1. uv for the target, checksum-verified. Fails for unsupported targets.
$global:LASTEXITCODE = 0
& (Join-Path $ScriptDir "download-uv.ps1") -Target $Target -DestDir $OutDir
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) "pv-stage-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
try {
    # A uv that runs on this machine, for locking and exporting.
    if ($Target -eq $HostTriple) {
        $HostUv = Join-Path $OutDir $UvName
    }
    else {
        $HostUvDir = Join-Path $TempDir "host-uv"
        $global:LASTEXITCODE = 0
        & (Join-Path $ScriptDir "download-uv.ps1") -Target $HostTriple -DestDir $HostUvDir | Out-Null
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
        $HostUv = Join-Path $HostUvDir "uv"
        if (-not (Test-Path $HostUv)) { $HostUv = Join-Path $HostUvDir "uv.exe" }
    }

    # 2. The lock must match pyproject.toml.
    Write-Host "==> Checking python/uv.lock is up to date"
    Push-Location $PythonDir
    try {
        & $HostUv lock --check --no-config --quiet
        if ($LASTEXITCODE -ne 0) {
            Fail "python/uv.lock is stale. Run 'uv lock' in python/ and commit it."
        }
    }
    finally { Pop-Location }

    # 3. Python source: tracked files only, never bytecode.
    Write-Host "==> Staging python/tts_server"
    $StagedSource = Join-Path $OutDir "tts_server"
    foreach ($Stale in @($StagedSource, (Join-Path $OutDir "requirements.txt"))) {
        if (Test-Path $Stale) { Remove-Item -Recurse -Force $Stale }
    }
    New-Item -ItemType Directory -Path $StagedSource -Force | Out-Null

    git -C $ProjectRoot rev-parse --is-inside-work-tree 2>$null | Out-Null
    $InGit = ($LASTEXITCODE -eq 0)
    if ($InGit) {
        $Untracked = git -C $ProjectRoot -c core.quotepath=off ls-files --others --exclude-standard -- python/tts_server
        if ($Untracked) {
            Fail "untracked files under python/tts_server would be left out of the bundle: $($Untracked -join ', '). git add them (or delete them) and re-run."
        }
        # Ignored files are not staged either, and build.rs would then report
        # the staged copy as stale however often this script runs. Bytecode
        # and dotfiles (.DS_Store, editor swap files) are fine: both sides
        # skip them.
        $Ignored = @(git -C $ProjectRoot -c core.quotepath=off ls-files --others --ignored --exclude-standard -- python/tts_server |
            Where-Object { $_ -notmatch '(^|/)__pycache__/' -and $_ -notmatch '\.py[co]$' -and $_ -notmatch '(^|/)\.' })
        if ($Ignored.Count -gt 0) {
            Fail "git-ignored files under python/tts_server would be left out of the bundle: $($Ignored -join ', '). Delete them (or move them out of python/tts_server) and re-run."
        }
        if (git -C $ProjectRoot status --porcelain -- python/tts_server) {
            Write-Host "WARNING: python/tts_server has uncommitted changes; they are staged as-is."
        }
        $Files = git -C $ProjectRoot -c core.quotepath=off ls-files -- python/tts_server
    }
    else {
        $SourceRoot = (Resolve-Path (Join-Path $PythonDir "tts_server")).Path
        $Files = Get-ChildItem -Path $SourceRoot -Recurse -File |
            ForEach-Object { "python/tts_server/" + $_.FullName.Substring($SourceRoot.Length + 1).Replace("\", "/") }
    }
    foreach ($File in $Files) {
        if ($File -match "/__pycache__/" -or $File -match "\.py[co]$") { continue }
        $Source = Join-Path $ProjectRoot $File
        if (-not (Test-Path $Source -PathType Leaf)) {
            Fail "$File is tracked but missing from the working tree"
        }
        $Rel = $File.Substring("python/tts_server/".Length)
        $Dest = Join-Path $StagedSource $Rel
        New-Item -ItemType Directory -Path (Split-Path -Parent $Dest) -Force | Out-Null
        Copy-Item -Path $Source -Destination $Dest -Force
    }
    if (-not (Test-Path (Join-Path $StagedSource "main.py"))) {
        Fail "staged tts_server has no main.py"
    }
    $Bytecode = Get-ChildItem -Path $StagedSource -Recurse -Force |
        Where-Object { $_.Name -eq "__pycache__" -or $_.Name -match "\.py[co]$" }
    if ($Bytecode) { Fail "bytecode found in the staged tts_server" }

    # 4. One hash-locked export per torch variant this target can use.
    Write-Host "==> Exporting hash-locked dependency sets: $($Variants -join ' ')"
    $RuntimeDir = Join-Path $OutDir "runtime"
    if (Test-Path $RuntimeDir) { Remove-Item -Recurse -Force $RuntimeDir }
    $VendorDir = Join-Path $RuntimeDir "vendor"
    New-Item -ItemType Directory -Path $VendorDir -Force | Out-Null
    Copy-Item -Path (Join-Path (Join-Path $PythonDir "vendor") "*.whl") -Destination $VendorDir

    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
    foreach ($Variant in $Variants) {
        $ExtraArgs = @()
        if ($Variant -ne "mps") { $ExtraArgs = @("--extra", $Variant) }
        Push-Location $PythonDir
        try {
            $Exported = & $HostUv export --no-config --frozen --no-header --quiet `
                --format pylock.toml --no-dev --no-emit-project @ExtraArgs
            if ($LASTEXITCODE -ne 0) { Fail "uv export failed for $Variant" }
        }
        finally { Pop-Location }
        $Lines = @(
            "# PrivateVoice runtime dependencies, torch variant '$Variant'.",
            "# Generated by scripts/stage-resources.sh from python/uv.lock. Do not edit."
        ) + $Exported
        $Pylock = Join-Path $RuntimeDir "pylock.$Variant.toml"
        Write-LfFile $Pylock $Lines

        # Every package must be installable from a hashed wheel (--no-build).
        $Packages = 0; $Current = $null; $HasWheel = $true; $SourceOnly = @()
        foreach ($Line in $Exported) {
            if ($Line -eq "[[packages]]") {
                if ($Packages -gt 0 -and -not $HasWheel) { $SourceOnly += $Current }
                $Packages++; $HasWheel = $false; $Current = $null
            }
            elseif ($Line -match '^name = "(.+)"') { $Current = $Matches[1] }
            elseif ($Line -match '^(wheels|archive) = ') { $HasWheel = $true }
        }
        if ($Packages -gt 0 -and -not $HasWheel) { $SourceOnly += $Current }
        if ($Packages -le 20) { Fail "export for $Variant looks empty ($Packages packages)" }
        if ($SourceOnly) { Fail "export for $Variant has packages without wheels: $($SourceOnly -join ' ')" }
        Write-Host "    pylock.$Variant.toml: $Packages packages"
    }

    # 5. Stamp for build.rs: which sources these files were staged from.
    Write-LfFile (Join-Path $OutDir ".stage-info") @(
        "target=$Target",
        "variants=$($Variants -join ' ')",
        "uv_lock_sha256=$(Get-Sha256 (Join-Path $PythonDir 'uv.lock'))",
        "pyproject_sha256=$(Get-Sha256 (Join-Path $PythonDir 'pyproject.toml'))"
    )

    Write-Host "==> Staged resources:"
    Write-Host "    uv:      $(Join-Path $OutDir $UvName)"
    Write-Host "    source:  $((Get-ChildItem -Recurse -File $StagedSource).Count) files"
    Write-Host "    runtime: $((Get-ChildItem $RuntimeDir -Filter 'pylock.*.toml' | ForEach-Object Name) -join ' ')"
}
finally {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
