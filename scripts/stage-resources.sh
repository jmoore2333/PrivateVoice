#!/usr/bin/env bash
# Stage everything the Tauri bundle ships under src-tauri/resources/:
#
#   uv (uv.exe)                 pinned uv for TARGET, SHA-256 verified (download-uv.sh)
#   tts_server/                 python/tts_server: git-tracked files only, no bytecode
#   runtime/pylock.<v>.toml     hash-locked export of python/uv.lock per torch variant
#   runtime/vendor/*.whl        vendored wheels the exports refer to by relative path
#   .uv-target, .stage-info     stamps that build.rs checks in release builds (not bundled)
#
# Usage: scripts/stage-resources.sh [TARGET] [--out DIR]
#   TARGET  Rust target triple; defaults to $UV_TARGET, then to the host triple.
#   --out   Output directory; defaults to src-tauri/resources.
#
# Re-run this after any change under python/ before a release build; build.rs
# refuses a release build whose staged files no longer match the sources.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PYTHON_DIR="$PROJECT_ROOT/python"

die() {
    echo "ERROR: $*" >&2
    exit 1
}

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{print $1}'
    else
        shasum -a 256 "$1" | awk '{print $1}'
    fi
}

host_triple() {
    case "$(uname -s)" in
        Darwin) [ "$(uname -m)" = "x86_64" ] && echo "x86_64-apple-darwin" || echo "aarch64-apple-darwin" ;;
        Linux) echo "$(uname -m)-unknown-linux-gnu" ;;
        MINGW*|MSYS*|CYGWIN*) echo "x86_64-pc-windows-msvc" ;;
        *) die "unsupported host OS: $(uname -s)" ;;
    esac
}

TARGET=""
OUT_DIR="$PROJECT_ROOT/src-tauri/resources"
while [ $# -gt 0 ]; do
    case "$1" in
        --out) OUT_DIR="$2"; shift 2 ;;
        --out=*) OUT_DIR="${1#--out=}"; shift ;;
        -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
        -*) die "unknown option $1" ;;
        *) TARGET="$1"; shift ;;
    esac
done
TARGET="${TARGET:-${UV_TARGET:-$(host_triple)}}"
HOST="$(host_triple)"

case "$TARGET" in
    aarch64-apple-darwin) VARIANTS="mps"; UV_NAME="uv" ;;
    x86_64-pc-windows-msvc) VARIANTS="cpu cu132 cu126"; UV_NAME="uv.exe" ;;
    x86_64-unknown-linux-gnu) VARIANTS="cpu cu132 cu126 rocm"; UV_NAME="uv" ;;
    *) ;; # download-uv.sh below explains why the target is unsupported
esac

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
echo "==> Staging bundle resources for $TARGET into $OUT_DIR"

# 1. uv for the target, checksum-verified. Fails for unsupported targets.
bash "$SCRIPT_DIR/download-uv.sh" "$TARGET" "$OUT_DIR"

# A uv that runs on this machine, for locking and exporting.
TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TEMP_DIR"' EXIT
if [ "$TARGET" = "$HOST" ]; then
    HOST_UV="$OUT_DIR/$UV_NAME"
else
    bash "$SCRIPT_DIR/download-uv.sh" "$HOST" "$TEMP_DIR/host-uv" >/dev/null
    HOST_UV="$TEMP_DIR/host-uv/uv"
    [ -f "$HOST_UV" ] || HOST_UV="$TEMP_DIR/host-uv/uv.exe"
fi

# 2. The lock must match pyproject.toml.
echo "==> Checking python/uv.lock is up to date"
(cd "$PYTHON_DIR" && "$HOST_UV" lock --check --no-config --quiet) \
    || die "python/uv.lock is stale. Run 'uv lock' in python/ (uv $(tr -d ' \r\n' < "$SCRIPT_DIR/uv-version.txt")) and commit it."

# 3. Python source: tracked files only, never bytecode.
echo "==> Staging python/tts_server"
rm -rf "$OUT_DIR/tts_server" "$OUT_DIR/requirements.txt"
mkdir -p "$OUT_DIR/tts_server"
if git -C "$PROJECT_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    UNTRACKED="$(git -C "$PROJECT_ROOT" ls-files --others --exclude-standard -- python/tts_server)"
    if [ -n "$UNTRACKED" ]; then
        die "untracked files under python/tts_server would be left out of the bundle:
$UNTRACKED
git add them (or delete them) and re-run."
    fi
    # Ignored files are not staged either, and build.rs would then report the
    # staged copy as stale however often this script runs. Bytecode and
    # dotfiles (.DS_Store, editor swap files) are fine: both sides skip them.
    IGNORED="$(git -C "$PROJECT_ROOT" ls-files --others --ignored --exclude-standard -- python/tts_server \
        | grep -Ev '(^|/)__pycache__/|\.py[co]$|(^|/)\.' || true)"
    if [ -n "$IGNORED" ]; then
        die "git-ignored files under python/tts_server would be left out of the bundle:
$IGNORED
Delete them (or move them out of python/tts_server) and re-run."
    fi
    if [ -n "$(git -C "$PROJECT_ROOT" status --porcelain -- python/tts_server)" ]; then
        echo "WARNING: python/tts_server has uncommitted changes; they are staged as-is."
    fi
    while IFS= read -r -d '' FILE; do
        case "$FILE" in
            */__pycache__/*|*.pyc|*.pyo) continue ;;
        esac
        [ -f "$PROJECT_ROOT/$FILE" ] || die "$FILE is tracked but missing from the working tree"
        REL="${FILE#python/tts_server/}"
        mkdir -p "$OUT_DIR/tts_server/$(dirname "$REL")"
        cp "$PROJECT_ROOT/$FILE" "$OUT_DIR/tts_server/$REL"
    done < <(git -C "$PROJECT_ROOT" ls-files -z -- python/tts_server)
else
    (cd "$PYTHON_DIR/tts_server" && find . -type f ! -path '*/__pycache__/*' ! -name '*.pyc' ! -name '*.pyo' -print) \
        | while IFS= read -r REL; do
            mkdir -p "$OUT_DIR/tts_server/$(dirname "$REL")"
            cp "$PYTHON_DIR/tts_server/$REL" "$OUT_DIR/tts_server/$REL"
        done
fi
[ -f "$OUT_DIR/tts_server/main.py" ] || die "staged tts_server has no main.py"
if [ -n "$(find "$OUT_DIR/tts_server" \( -name '__pycache__' -o -name '*.py[co]' \) -print)" ]; then
    die "bytecode found in the staged tts_server"
fi

# 4. One hash-locked export per torch variant this target can use.
echo "==> Exporting hash-locked dependency sets: $VARIANTS"
rm -rf "$OUT_DIR/runtime"
mkdir -p "$OUT_DIR/runtime/vendor"
cp "$PYTHON_DIR"/vendor/*.whl "$OUT_DIR/runtime/vendor/"
for VARIANT in $VARIANTS; do
    EXTRA_ARGS=()
    if [ "$VARIANT" != "mps" ]; then
        EXTRA_ARGS=(--extra "$VARIANT")
    fi
    PYLOCK="$OUT_DIR/runtime/pylock.$VARIANT.toml"
    {
        echo "# PrivateVoice runtime dependencies, torch variant '$VARIANT'."
        echo "# Generated by scripts/stage-resources.sh from python/uv.lock. Do not edit."
        (cd "$PYTHON_DIR" && "$HOST_UV" export --no-config --frozen --no-header --quiet \
            --format pylock.toml --no-dev --no-emit-project ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"})
    } > "$PYLOCK"
    PACKAGES="$(grep -c '^\[\[packages\]\]' "$PYLOCK" || true)"
    [ "${PACKAGES:-0}" -gt 20 ] || die "export for $VARIANT looks empty ($PACKAGES packages)"
    # Every package must be installable from a hashed wheel (--no-build).
    SOURCE_ONLY="$(awk '
        /^\[\[packages\]\]/ { if (n && !ok) bad = bad " " name; n++; ok = 0; name = "" }
        /^name = / { name = $3 }
        /^(wheels|archive) = / { ok = 1 }
        END { if (n && !ok) bad = bad " " name; print bad }' "$PYLOCK")"
    [ -z "$SOURCE_ONLY" ] || die "export for $VARIANT has packages without wheels:$SOURCE_ONLY"
    echo "    pylock.$VARIANT.toml: $PACKAGES packages"
done

# 5. Stamp for build.rs: which sources these files were staged from.
{
    echo "target=$TARGET"
    echo "variants=$VARIANTS"
    echo "uv_lock_sha256=$(sha256_of "$PYTHON_DIR/uv.lock")"
    echo "pyproject_sha256=$(sha256_of "$PYTHON_DIR/pyproject.toml")"
} > "$OUT_DIR/.stage-info"

echo "==> Staged resources:"
echo "    uv:        $OUT_DIR/$UV_NAME"
echo "    source:    $(find "$OUT_DIR/tts_server" -type f | wc -l | tr -d ' ') files"
echo "    runtime:   $(cd "$OUT_DIR/runtime" && ls pylock.*.toml | tr '\n' ' ')"
