# Download the pinned uv release for a Rust target triple, verify it against
# scripts\uv-checksums.txt, and install it as <DestDir>\uv.exe (or uv).
#
# Usage: .\scripts\download-uv.ps1 [-Target <triple>] [-DestDir <dir>]
#   -Target   Rust target triple of the app being built. Defaults to
#             $env:UV_TARGET, then to x86_64-pc-windows-msvc. The archive is
#             chosen by target, never by the host.
#   -DestDir  Defaults to src-tauri\resources.
#
# The version comes from scripts\uv-version.txt, which the Rust setup code
# also compiles in. A checksum mismatch, a missing checksum or an unsupported
# target (including Intel macOS) aborts without installing anything.

param(
    [string]$Target = $env:UV_TARGET,
    [string]$DestDir
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$ChecksumsFile = Join-Path $ScriptDir "uv-checksums.txt"
$UvVersion = (Get-Content -Raw (Join-Path $ScriptDir "uv-version.txt")).Trim()

if (-not $DestDir) {
    $DestDir = Join-Path (Join-Path $ProjectRoot "src-tauri") "resources"
}

function Fail([string]$Message) {
    Write-Error "ERROR: $Message" -ErrorAction Continue
    exit 1
}

if (-not $Target) {
    $Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    if ($Arch -ne "X64") {
        Fail "unsupported host architecture $Arch. Pass -Target explicitly."
    }
    $Target = "x86_64-pc-windows-msvc"
}

switch ($Target) {
    "x86_64-pc-windows-msvc" { $Archive = "uv-$Target.zip"; $UvBinary = "uv.exe" }
    "aarch64-apple-darwin" { $Archive = "uv-$Target.tar.gz"; $UvBinary = "uv" }
    "x86_64-unknown-linux-gnu" { $Archive = "uv-$Target.tar.gz"; $UvBinary = "uv" }
    "x86_64-apple-darwin" {
        Fail "Intel Macs are not supported. PrivateVoice ships for Apple Silicon only (aarch64-apple-darwin); PyTorch publishes no current macOS x86_64 wheels."
    }
    default {
        Fail "unsupported target '$Target'. Supported: aarch64-apple-darwin, x86_64-pc-windows-msvc, x86_64-unknown-linux-gnu."
    }
}

# The manifest must describe the pinned version, so bumping one file without
# the other fails here instead of downloading an unverified binary.
$ChecksumLines = Get-Content $ChecksumsFile | ForEach-Object { $_.Trim() }
if (-not ($ChecksumLines -contains "# uv-version: $UvVersion")) {
    Fail "$ChecksumsFile does not list uv $UvVersion. Update it together with scripts\uv-version.txt."
}
$ExpectedSha = $null
foreach ($Line in $ChecksumLines) {
    if ($Line.StartsWith("#") -or -not $Line) { continue }
    $Fields = $Line -split "\s+"
    if ($Fields.Count -ge 2 -and ($Fields[1] -eq $Archive -or $Fields[1] -eq "*$Archive")) {
        $ExpectedSha = $Fields[0].ToLowerInvariant()
    }
}
if (-not ($ExpectedSha -match "^[0-9a-f]{64}$")) {
    Fail "no SHA-256 for $Archive in $ChecksumsFile"
}

New-Item -ItemType Directory -Path $DestDir -Force | Out-Null
$Stamp = Join-Path $DestDir ".uv-target"
$DestBin = Join-Path $DestDir $UvBinary

function Get-Sha256([string]$Path) {
    (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
}

# Reuse an earlier download only if the stamp matches and the binary on disk
# is still byte-for-byte the one that was verified.
if ((Test-Path $Stamp) -and (Test-Path $DestBin)) {
    $StampLines = Get-Content $Stamp | ForEach-Object { $_.Trim() }
    $Wanted = @(
        "target=$Target",
        "version=$UvVersion",
        "archive_sha256=$ExpectedSha",
        "binary_sha256=$(Get-Sha256 $DestBin)"
    )
    $Missing = $Wanted | Where-Object { $StampLines -notcontains $_ }
    if (-not $Missing) {
        Write-Host "==> uv $UvVersion for $Target already staged at $DestBin"
        exit 0
    }
}

$Url = "https://github.com/astral-sh/uv/releases/download/$UvVersion/$Archive"
$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) "uv-download-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    $ArchivePath = Join-Path $TempDir $Archive
    Write-Host "==> Downloading uv $UvVersion for $Target"
    Write-Host "    $Url"

    $MaxAttempts = 4
    for ($Attempt = 1; $Attempt -le $MaxAttempts; $Attempt++) {
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            Invoke-WebRequest -Uri $Url -OutFile $ArchivePath -UseBasicParsing
            break
        }
        catch {
            if ($Attempt -eq $MaxAttempts) {
                Fail "download failed after $MaxAttempts attempts: $_"
            }
            $Delay = [math]::Pow(2, $Attempt)
            Write-Host "==> Retry $Attempt, waiting ${Delay}s..."
            Start-Sleep -Seconds $Delay
        }
    }

    $ActualSha = Get-Sha256 $ArchivePath
    if ($ActualSha -ne $ExpectedSha) {
        Fail "SHA-256 mismatch for ${Archive}: expected $ExpectedSha, got $ActualSha. Refusing to install."
    }
    Write-Host "==> SHA-256 verified: $ActualSha"

    $ExtractDir = Join-Path $TempDir "x"
    New-Item -ItemType Directory -Path $ExtractDir -Force | Out-Null
    if ($Archive.EndsWith(".zip")) {
        Expand-Archive -Path $ArchivePath -DestinationPath $ExtractDir -Force
        $Extracted = Join-Path $ExtractDir "uv.exe"
    }
    else {
        tar -xzf $ArchivePath -C $ExtractDir
        if ($LASTEXITCODE -ne 0) { Fail "could not extract $Archive" }
        $Extracted = Join-Path (Join-Path $ExtractDir "uv-$Target") "uv"
    }
    if (-not (Test-Path $Extracted)) {
        Fail "archive $Archive does not contain the uv binary"
    }

    # Run the binary only when it can run on this host; otherwise the checksum
    # (which pins the exact official archive for $Target) is the check.
    $HostIsWindowsX64 = ($env:OS -eq "Windows_NT") -and `
        ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq "X64")
    if ($Target -eq "x86_64-pc-windows-msvc" -and $HostIsWindowsX64) {
        $VersionLine = (& $Extracted --version | Out-String).Trim()
        if (-not ($VersionLine -eq "uv $UvVersion" -or $VersionLine.StartsWith("uv $UvVersion "))) {
            Fail "downloaded binary reports '$VersionLine', expected uv $UvVersion"
        }
        Write-Host "==> $VersionLine"
    }

    # Never leave the other platform's binary behind: the bundle globs resources/uv*.
    foreach ($Name in @("uv", "uv.exe", ".uv-target")) {
        $Stale = Join-Path $DestDir $Name
        if (Test-Path $Stale) { Remove-Item -Force $Stale }
    }
    Copy-Item -Path $Extracted -Destination "$DestBin.tmp" -Force
    Move-Item -Path "$DestBin.tmp" -Destination $DestBin -Force
    if ($UvBinary -eq "uv" -and $env:OS -ne "Windows_NT") {
        chmod +x $DestBin
    }

    # Write the stamp with LF line endings so the bash script and build.rs read
    # it the same way on every OS.
    $StampText = "target=$Target`nversion=$UvVersion`narchive_sha256=$ExpectedSha`nbinary_sha256=$(Get-Sha256 $DestBin)`n"
    [System.IO.File]::WriteAllText($Stamp, $StampText)

    Write-Host "==> Installed uv $UvVersion ($Target) to $DestBin"
}
finally {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
