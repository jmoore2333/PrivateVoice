#!/usr/bin/env bash
# Rebuild python/vendor/sox-1.5.0-py3-none-any.whl from the PyPI sdist and
# check that the result is byte-identical to the committed wheel.
#
# sox 1.5.0 is published on PyPI only as an sdist, and qwen-tts depends on it.
# First-run setup installs with --no-build, so the lock points at this
# pure-Python wheel instead. The build is reproducible: the sdist is verified
# by SHA-256, setuptools is pinned, and SOURCE_DATE_EPOCH is the sdist's
# upload time.
#
# Usage:
#   scripts/build-vendored-sox.sh            # rebuild and compare (exit 1 on mismatch)
#   scripts/build-vendored-sox.sh --update   # rebuild and overwrite the vendored wheel
#
# Needs uv on PATH (or UV=/path/to/uv) and network access to PyPI.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
VENDOR_DIR="$PROJECT_ROOT/python/vendor"
WHEEL_NAME="sox-1.5.0-py3-none-any.whl"

SDIST_URL="https://files.pythonhosted.org/packages/3d/a2/d8e0d8fd7abf509ead4a2cb0fb24e5758b5330166bf9223d5cb9f98a7e8d/sox-1.5.0.tar.gz"
SDIST_SHA256="12c7be5bb1f548d891fe11e82c08cf5f1a1d74e225298f60082e5aeb2469ada0"
WHEEL_SHA256="f36611c7228776a7ad357d1db6b573b2a2ff48d8f873e361896433b7f8bce3be"
SDIST_UPLOAD_EPOCH="1710953977" # 2024-03-20T16:59:37Z, the sdist's PyPI upload time
SETUPTOOLS_PIN="setuptools==84.2.1"

UV="${UV:-uv}"
UPDATE=0
if [ "${1:-}" = "--update" ]; then
    UPDATE=1
elif [ $# -gt 0 ]; then
    echo "Usage: $0 [--update]" >&2
    exit 2
fi

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    else
        shasum -a 256 "$1" | awk '{print $1}'
    fi
}

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "Downloading sox 1.5.0 sdist..."
curl -fsSL --retry 3 -o "$WORK/sox-1.5.0.tar.gz" "$SDIST_URL"
actual="$(sha256_of "$WORK/sox-1.5.0.tar.gz")"
if [ "$actual" != "$SDIST_SHA256" ]; then
    echo "ERROR: sdist SHA-256 mismatch: expected $SDIST_SHA256, got $actual" >&2
    exit 1
fi

printf '%s\n' "$SETUPTOOLS_PIN" > "$WORK/build-constraints.txt"
echo "Building wheel with $("$UV" --version)..."
SOURCE_DATE_EPOCH="$SDIST_UPLOAD_EPOCH" "$UV" build --no-config --wheel --python 3.11 \
    --build-constraint "$WORK/build-constraints.txt" \
    --out-dir "$WORK/dist" "$WORK/sox-1.5.0.tar.gz"

built="$WORK/dist/$WHEEL_NAME"
built_sha="$(sha256_of "$built")"
echo "Built $WHEEL_NAME: $built_sha"

if [ "$UPDATE" -eq 1 ]; then
    mkdir -p "$VENDOR_DIR"
    cp "$built" "$VENDOR_DIR/$WHEEL_NAME"
    echo "Updated $VENDOR_DIR/$WHEEL_NAME. Update WHEEL_SHA256 in this script and run 'uv lock' in python/."
    exit 0
fi

if [ "$built_sha" != "$WHEEL_SHA256" ]; then
    echo "ERROR: rebuilt wheel differs from the expected $WHEEL_SHA256" >&2
    exit 1
fi
committed_sha="$(sha256_of "$VENDOR_DIR/$WHEEL_NAME")"
if [ "$committed_sha" != "$WHEEL_SHA256" ]; then
    echo "ERROR: committed $VENDOR_DIR/$WHEEL_NAME is $committed_sha, expected $WHEEL_SHA256" >&2
    exit 1
fi
echo "OK: the vendored wheel is reproducible from the PyPI sdist."
