#!/usr/bin/env bash
# Download the pinned uv release for a Rust target triple, verify it against
# scripts/uv-checksums.txt, and install it as <dest>/uv (or uv.exe).
#
# Usage: scripts/download-uv.sh [TARGET] [DEST_DIR]
#   TARGET    Rust target triple of the app being built. Defaults to $UV_TARGET,
#             then to the host triple. The archive is chosen by TARGET, never
#             by the host, so a cross build bundles the right binary.
#   DEST_DIR  Defaults to src-tauri/resources.
#
# The version comes from scripts/uv-version.txt, which the Rust setup code
# also compiles in. A checksum mismatch, a missing checksum or an unsupported
# target (including Intel macOS) aborts without installing anything.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
CHECKSUMS_FILE="$SCRIPT_DIR/uv-checksums.txt"
UV_VERSION="$(tr -d ' \r\n' < "$SCRIPT_DIR/uv-version.txt")"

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
    local os arch
    os="$(uname -s)"
    arch="$(uname -m)"
    case "$os" in
        Darwin)
            case "$arch" in
                arm64|aarch64) echo "aarch64-apple-darwin" ;;
                x86_64) echo "x86_64-apple-darwin" ;;
                *) die "unsupported macOS architecture: $arch" ;;
            esac
            ;;
        Linux)
            case "$arch" in
                x86_64) echo "x86_64-unknown-linux-gnu" ;;
                *) echo "$arch-unknown-linux-gnu" ;;
            esac
            ;;
        MINGW*|MSYS*|CYGWIN*) echo "x86_64-pc-windows-msvc" ;;
        *) die "unsupported OS: $os" ;;
    esac
}

TARGET="${1:-${UV_TARGET:-}}"
if [ -z "$TARGET" ]; then
    TARGET="$(host_triple)"
fi
DEST_DIR="${2:-$PROJECT_ROOT/src-tauri/resources}"

case "$TARGET" in
    aarch64-apple-darwin|x86_64-unknown-linux-gnu)
        ARCHIVE="uv-$TARGET.tar.gz"
        UV_BINARY="uv"
        ;;
    x86_64-pc-windows-msvc)
        ARCHIVE="uv-$TARGET.zip"
        UV_BINARY="uv.exe"
        ;;
    x86_64-apple-darwin)
        die "Intel Macs are not supported. PrivateVoice ships for Apple Silicon only (aarch64-apple-darwin); PyTorch publishes no current macOS x86_64 wheels."
        ;;
    *)
        die "unsupported target '$TARGET'. Supported: aarch64-apple-darwin, x86_64-pc-windows-msvc, x86_64-unknown-linux-gnu."
        ;;
esac

# The manifest must describe the pinned version, so bumping one file without
# the other fails here instead of downloading an unverified binary.
grep -qx "# uv-version: $UV_VERSION" "$CHECKSUMS_FILE" \
    || die "$CHECKSUMS_FILE does not list uv $UV_VERSION. Update it together with scripts/uv-version.txt."
EXPECTED_SHA="$(awk -v f="$ARCHIVE" '$1 !~ /^#/ && ($2 == f || $2 == "*" f) {print tolower($1)}' "$CHECKSUMS_FILE")"
[[ "$EXPECTED_SHA" =~ ^[0-9a-f]{64}$ ]] || die "no SHA-256 for $ARCHIVE in $CHECKSUMS_FILE"

mkdir -p "$DEST_DIR"
STAMP="$DEST_DIR/.uv-target"
DEST_BIN="$DEST_DIR/$UV_BINARY"

# Reuse an earlier download only if the stamp matches and the binary on disk
# is still byte-for-byte the one that was verified.
if [ -f "$STAMP" ] && [ -f "$DEST_BIN" ]; then
    if grep -qx "target=$TARGET" "$STAMP" && grep -qx "version=$UV_VERSION" "$STAMP" \
        && grep -qx "archive_sha256=$EXPECTED_SHA" "$STAMP" \
        && grep -qx "binary_sha256=$(sha256_of "$DEST_BIN")" "$STAMP"; then
        echo "==> uv $UV_VERSION for $TARGET already staged at $DEST_BIN"
        exit 0
    fi
fi

URL="https://github.com/astral-sh/uv/releases/download/$UV_VERSION/$ARCHIVE"
TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TEMP_DIR"' EXIT

echo "==> Downloading uv $UV_VERSION for $TARGET"
echo "    $URL"
curl -fSL --proto '=https' --tlsv1.2 --retry 4 --retry-delay 2 --retry-all-errors \
    -o "$TEMP_DIR/$ARCHIVE" "$URL" || die "download failed: $URL"

ACTUAL_SHA="$(sha256_of "$TEMP_DIR/$ARCHIVE")"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    die "SHA-256 mismatch for $ARCHIVE: expected $EXPECTED_SHA, got $ACTUAL_SHA. Refusing to install."
fi
echo "==> SHA-256 verified: $ACTUAL_SHA"

mkdir -p "$TEMP_DIR/x"
case "$ARCHIVE" in
    *.tar.gz)
        tar -xzf "$TEMP_DIR/$ARCHIVE" -C "$TEMP_DIR/x"
        EXTRACTED="$TEMP_DIR/x/uv-$TARGET/uv"
        ;;
    *.zip)
        unzip -q -o "$TEMP_DIR/$ARCHIVE" -d "$TEMP_DIR/x"
        EXTRACTED="$TEMP_DIR/x/uv.exe"
        ;;
esac
[ -f "$EXTRACTED" ] || die "archive $ARCHIVE has no ${EXTRACTED#"$TEMP_DIR/x/"}"

# Check the binary is built for TARGET. Run it only when it can run here.
if [ "$TARGET" = "$(host_triple 2>/dev/null || true)" ]; then
    VERSION_LINE="$("$EXTRACTED" --version)"
    case "$VERSION_LINE" in
        "uv $UV_VERSION"|"uv $UV_VERSION "*) echo "==> $VERSION_LINE" ;;
        *) die "downloaded binary reports '$VERSION_LINE', expected uv $UV_VERSION" ;;
    esac
elif command -v file >/dev/null 2>&1; then
    DESCRIPTION="$(file -b "$EXTRACTED")"
    case "$TARGET" in
        aarch64-apple-darwin) WANT="Mach-O 64-bit*arm64" ;;
        x86_64-unknown-linux-gnu) WANT="ELF 64-bit*x86-64" ;;
        x86_64-pc-windows-msvc) WANT="PE32+*x86-64" ;;
    esac
    # shellcheck disable=SC2254
    case "$DESCRIPTION" in
        $WANT*) echo "==> Architecture OK: $DESCRIPTION" ;;
        *) die "binary for $TARGET is '$DESCRIPTION'" ;;
    esac
else
    echo "==> Note: 'file' is unavailable; relying on the checksum for the $TARGET binary"
fi

# Never leave the other platform's binary behind: the bundle globs resources/uv*.
rm -f "$DEST_DIR/uv" "$DEST_DIR/uv.exe" "$STAMP"
cp "$EXTRACTED" "$DEST_BIN.tmp"
chmod +x "$DEST_BIN.tmp"
mv -f "$DEST_BIN.tmp" "$DEST_BIN"

{
    echo "target=$TARGET"
    echo "version=$UV_VERSION"
    echo "archive_sha256=$EXPECTED_SHA"
    echo "binary_sha256=$(sha256_of "$DEST_BIN")"
} > "$STAMP"

echo "==> Installed uv $UV_VERSION ($TARGET) to $DEST_BIN"
