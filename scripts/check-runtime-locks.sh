#!/usr/bin/env bash
# Check that every torch variant of the runtime lock can be installed on every
# shipped platform, without downloading the multi-GB GPU wheels:
#
#   1. stage-resources.sh for each target (uv lock --check, export, wheel check)
#   2. `uv pip sync --dry-run --require-hashes --no-build --python-platform`
#      of each exported pylock.<variant>.toml for its target
#   3. a HEAD request for every download.pytorch.org wheel the exports use,
#      since the dry run does not download and PyTorch has removed wheels before
#
# Usage: scripts/check-runtime-locks.sh
# Needs network access. Uses the pinned, checksum-verified uv.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

die() {
    echo "ERROR: $*" >&2
    exit 1
}

host_triple() {
    case "$(uname -s)" in
        Darwin) echo "aarch64-apple-darwin" ;;
        Linux) echo "x86_64-unknown-linux-gnu" ;;
        MINGW*|MSYS*|CYGWIN*) echo "x86_64-pc-windows-msvc" ;;
        *) die "unsupported host OS: $(uname -s)" ;;
    esac
}

HOST="$(host_triple)"
bash "$SCRIPT_DIR/download-uv.sh" "$HOST" "$WORK/uv" >/dev/null
UV="$WORK/uv/uv"
[ -f "$UV" ] || UV="$WORK/uv/uv.exe"

# Keep everything this check downloads (a CPython for the scratch venv, cache)
# inside the temporary directory.
export UV_NO_CONFIG=1
export UV_CACHE_DIR="$WORK/cache"
export UV_PYTHON_INSTALL_DIR="$WORK/python"
export UV_PYTHON_INSTALL_BIN=0
export UV_PYTHON_INSTALL_REGISTRY=0

PYTHON_VERSION="$(tr -d ' \r\n' < "$SCRIPT_DIR/../python/.python-version")"
"$UV" venv --quiet --python "$PYTHON_VERSION" "$WORK/venv"
if [ -x "$WORK/venv/bin/python" ]; then
    VENV_PYTHON="$WORK/venv/bin/python"
else
    VENV_PYTHON="$WORK/venv/Scripts/python.exe"
fi

FAILED=0
for TARGET in aarch64-apple-darwin x86_64-pc-windows-msvc x86_64-unknown-linux-gnu; do
    echo "=== $TARGET"
    bash "$SCRIPT_DIR/stage-resources.sh" "$TARGET" --out "$WORK/stage/$TARGET" >"$WORK/stage-$TARGET.log" 2>&1 \
        || { cat "$WORK/stage-$TARGET.log"; die "staging failed for $TARGET"; }
    for PYLOCK in "$WORK/stage/$TARGET"/runtime/pylock.*.toml; do
        VARIANT="$(basename "$PYLOCK" .toml)"
        VARIANT="${VARIANT#pylock.}"
        # PyTorch and onnxruntime publish macOS wheels for 14.0+ only; uv's
        # default deployment target for this platform is older.
        if OUTPUT="$(MACOSX_DEPLOYMENT_TARGET=14.0 "$UV" pip sync --preview-features pylock --dry-run \
            --require-hashes --no-build --python "$VENV_PYTHON" --python-platform "$TARGET" "$PYLOCK" 2>&1)"; then
            TORCH="$(printf '%s\n' "$OUTPUT" | sed -n 's/^ + \(torch==.*\)$/\1/p')"
            COUNT="$(printf '%s\n' "$OUTPUT" | sed -n 's/^Would install \([0-9]*\) packages$/\1/p')"
            echo "    $VARIANT: OK ($COUNT packages, $TORCH)"
            case "$VARIANT:$TORCH" in
                mps:torch==2.*|cpu:torch==*+cpu|cu132:torch==*+cu132|cu126:torch==*+cu126|rocm:torch==*+rocm*) ;;
                *) echo "    $VARIANT: unexpected torch build '$TORCH'"; FAILED=1 ;;
            esac
        else
            printf '%s\n' "$OUTPUT" | tail -20
            echo "    $VARIANT: FAILED"
            FAILED=1
        fi
    done
done

echo "=== PyTorch-hosted wheels"
grep -ho 'https://download[a-z0-9-]*\.pytorch\.org/[^"]*\.whl' "$WORK"/stage/*/runtime/pylock.*.toml | sort -u > "$WORK/urls.txt"
while IFS= read -r URL; do
    if curl -fsSIL --retry 3 --retry-all-errors -o /dev/null "$URL"; then
        echo "    OK   ${URL##*/}"
    else
        echo "    GONE $URL"
        FAILED=1
    fi
done < "$WORK/urls.txt"

[ "$FAILED" -eq 0 ] || die "one or more runtime lock checks failed"
echo "All runtime lock checks passed."
