# Full release build for PrivateVoice — deferred dependency installer
#
# No longer builds a PyInstaller sidecar. Instead, bundles:
#   - uv binary (Python package manager, pinned and SHA-256 verified)
#   - tts_server/ Python source
#   - runtime\pylock.<variant>.toml (hash-locked dependency sets from python\uv.lock)
#
# On first launch, the app uses uv to install Python + dependencies
# into the user's app data directory (no admin required).
#
# Usage:
#   .\scripts\build-release.ps1                  # Default NSIS build
#   .\scripts\build-release.ps1 -Bundle msi      # MSI instead of NSIS

param(
    [string]$Bundle = "nsis"     # Installer format: "nsis" (default) or "msi"
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$ResourcesDir = Join-Path (Join-Path $ProjectRoot "src-tauri") "resources"

Write-Host "=============================================="
Write-Host "  PrivateVoice Release Build (Windows)"
Write-Host "  (Deferred Dependency Installer)"
Write-Host "=============================================="
Write-Host ""
Write-Host "Project root: $ProjectRoot"
Write-Host "Bundle format: $Bundle"
Write-Host ""

# -------------------------------------------------------
# Steps 1-2: Stage bundle resources (uv, server source, dependency locks)
# -------------------------------------------------------
Write-Host "=== Steps 1-2/4: Staging Bundle Resources ==="
Write-Host ""
& "$ScriptDir\stage-resources.ps1"
if ($LASTEXITCODE -ne 0) {
    Write-Error "Staging bundle resources failed"
    exit 1
}
$TtsServerDst = Join-Path $ResourcesDir "tts_server"
Write-Host ""

# -------------------------------------------------------
# Step 3: Install frontend dependencies
# -------------------------------------------------------
Write-Host "=== Step 3/4: Installing Frontend Dependencies ==="
Write-Host ""
Set-Location $ProjectRoot
pnpm install --frozen-lockfile
Write-Host ""

# -------------------------------------------------------
# Step 4: Build Tauri app
# -------------------------------------------------------
Write-Host "=== Step 4/4: Building Tauri Application ==="
Write-Host ""

# Resources are configured in tauri.conf.json — no extra config needed
pnpm tauri build --bundles $Bundle

if ($LASTEXITCODE -ne 0) {
    Write-Error "Tauri build failed"
    exit 1
}

# -------------------------------------------------------
# Done — show results
# -------------------------------------------------------
Write-Host ""
Write-Host "=============================================="
Write-Host "  Build Complete!"
Write-Host "=============================================="
Write-Host ""

# Show resource sizes
$UvExe = Join-Path $ResourcesDir "uv.exe"
if (Test-Path $UvExe) {
    $UvSizeMB = [math]::Round((Get-Item $UvExe).Length / 1MB, 1)
    Write-Host "Bundled resources:"
    Write-Host "  uv binary:     $UvSizeMB MB"
}
$TtsSrcSize = [math]::Round((Get-ChildItem $TtsServerDst -Recurse -File | Measure-Object -Property Length -Sum).Sum / 1MB, 1)
Write-Host "  tts_server/:   $TtsSrcSize MB"
Write-Host ""

$BundleDir = Join-Path (Join-Path (Join-Path (Join-Path $ProjectRoot "src-tauri") "target") "release") "bundle"

if ($Bundle -eq "nsis") {
    $Installer = Get-ChildItem -Path (Join-Path $BundleDir "nsis") -Filter "*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($Installer) {
        $SizeMB = [math]::Round($Installer.Length / 1MB, 1)
        Write-Host "NSIS installer: $($Installer.FullName)"
        Write-Host "Size: $SizeMB MB"
    }
} else {
    $Installer = Get-ChildItem -Path (Join-Path $BundleDir "msi") -Filter "*.msi" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($Installer) {
        $SizeMB = [math]::Round($Installer.Length / 1MB, 1)
        Write-Host "MSI installer: $($Installer.FullName)"
        Write-Host "Size: $SizeMB MB"
    }
}

Write-Host ""
Write-Host "The installer is lightweight (~15-30 MB). On first launch,"
Write-Host "the app will download and install Python + dependencies"
Write-Host "into the user's app data directory."
Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Run the installer"
Write-Host "  2. Launch PrivateVoice"
Write-Host "  3. First launch will set up the Python environment (~5 min)"
Write-Host "  4. Test TTS generation"
