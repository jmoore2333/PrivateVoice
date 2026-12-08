#!/usr/bin/env bash
# Copy the installers tauri-action built into a flat directory for upload.
#
# Usage: scripts/collect-installers.sh <artifact-paths-json> <app-arch> [out-dir]
#
#   artifact-paths-json  tauri-action's `artifactPaths` output: a JSON array of
#                        bundle paths (Windows-native paths on Windows runners)
#   app-arch             names the macOS archive PrivateVoice_<app-arch>.app.tar.gz;
#                        may be empty where there is no .app (Windows, Linux)
#   out-dir              defaults to release-assets
#
# On macOS the array holds the .app directory; tauri-action also packs it into
# <name>.app.tar.gz next to it, and the release has always shipped that archive
# as PrivateVoice_<arch>.app.tar.gz. Updater signatures (*.sig) are skipped.
#
# On Windows, `shell: bash` is Git Bash but the jq on PATH is the native
# jq.exe, which writes CRLF line endings unless given --binary (and --binary's
# behaviour differs between jq builds). `read` keeps the trailing CR, so every
# path would end in "\r" and cp would fail. Strip CRs from jq's output instead.
set -euo pipefail

ARTIFACT_PATHS="${1-}"
APP_ARCH="${2-}"
OUT="${3:-release-assets}"

if [ -z "$ARTIFACT_PATHS" ]; then
    echo "::error::tauri-action reported no build artifacts"
    exit 1
fi

mkdir -p "$OUT"
count=0
while IFS= read -r f; do
    f="${f%$'\r'}"
    [ -n "$f" ] || continue
    if command -v cygpath >/dev/null 2>&1; then f="$(cygpath -u "$f")"; fi
    if [ -d "$f" ]; then
        case "$f" in
            *.app)
                [ -n "$APP_ARCH" ] || { echo "::error::$f needs an app arch to name its archive"; exit 1; }
                [ -f "$f.tar.gz" ] || { echo "::error::$f.tar.gz was not created"; exit 1; }
                cp -- "$f.tar.gz" "$OUT/PrivateVoice_${APP_ARCH}.app.tar.gz"
                count=$((count + 1))
                ;;
            *) echo "Skipping directory $f" ;;
        esac
        continue
    fi
    case "$f" in
        *.sig) echo "Skipping signature file $f"; continue ;;
    esac
    cp -- "$f" "$OUT/"
    count=$((count + 1))
done < <(printf '%s' "$ARTIFACT_PATHS" | jq -r '.[]' | tr -d '\r')
[ "$count" -gt 0 ] || { echo "::error::No installers were collected"; exit 1; }
ls -l "$OUT"
