#!/usr/bin/env bash
# Tests for scripts/collect-installers.sh.
#
# Runs the script against fake bundle trees. The CRLF cases put a `jq` shim on
# PATH that turns LF into CRLF, which is what the native jq.exe does under Git
# Bash on Windows runners. On a Windows runner the "native" case also runs the
# real jq.exe and cygpath with Windows-style paths.
#
# Usage: scripts/test-collect-installers.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
COLLECT="$SCRIPT_DIR/collect-installers.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

REAL_JQ="$(command -v jq)" || { echo "jq is required" >&2; exit 1; }
FAILED=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1" >&2; FAILED=1; }

# A jq that writes CRLF line endings, like jq.exe without --binary.
mkdir -p "$WORK/crlf-bin"
cat > "$WORK/crlf-bin/jq" <<EOF
#!/usr/bin/env bash
"$REAL_JQ" "\$@" | sed 's/\$/\r/'
EOF
chmod +x "$WORK/crlf-bin/jq"

# Build a fake bundle tree and return its JSON artifact list in $paths_json.
make_tree() {
    local root="$1"
    rm -rf "$root"
    mkdir -p "$root/nsis" "$root/msi" "$root/macos/PrivateVoice.app/Contents" "$root/dir-only"
    echo exe > "$root/nsis/PrivateVoice_1.0.5_x64-setup.exe"
    echo sig > "$root/nsis/PrivateVoice_1.0.5_x64-setup.exe.sig"
    echo msi > "$root/msi/PrivateVoice_1.0.5_x64_en-US.msi"
    echo tgz > "$root/macos/PrivateVoice.app.tar.gz"
    # shellcheck disable=SC2016  # jq, not shell, expands these
    paths_json="$("$REAL_JQ" -cn --arg r "$root" '[
        "\($r)/nsis/PrivateVoice_1.0.5_x64-setup.exe",
        "\($r)/nsis/PrivateVoice_1.0.5_x64-setup.exe.sig",
        "\($r)/msi/PrivateVoice_1.0.5_x64_en-US.msi",
        "\($r)/macos/PrivateVoice.app",
        "\($r)/dir-only"
    ]')"
}

expected_listing() {
    printf '%s\n' \
        PrivateVoice_1.0.5_x64-setup.exe \
        PrivateVoice_1.0.5_x64_en-US.msi \
        PrivateVoice_aarch64.app.tar.gz | LC_ALL=C sort
}

# shellcheck disable=SC2012  # fixed, plain file names
listing() { ls "$1" | LC_ALL=C sort; }

run_case() {
    local name="$1" path_prefix="$2"
    local out="$WORK/out-$name"
    make_tree "$WORK/tree-$name"
    if ! PATH="$path_prefix$PATH" bash "$COLLECT" "$paths_json" aarch64 "$out" >"$WORK/$name.log" 2>&1; then
        cat "$WORK/$name.log" >&2
        fail "$name: collect-installers.sh exited non-zero"
        return
    fi
    if [ "$(listing "$out")" = "$(expected_listing)" ]; then
        pass "$name: collected the installers and the renamed .app archive"
    else
        echo "got:" >&2; ls "$out" >&2
        fail "$name: unexpected output listing"
    fi
    local f
    for f in "$out"/*; do
        case "$f" in
            *$'\r'*) fail "$name: a collected file name contains a carriage return" ;;
        esac
    done
}

run_case lf ""
run_case crlf "$WORK/crlf-bin:"

# Without the fix, the CRLF case must fail: prove the shim reproduces the bug.
# Skipped under Git Bash: there cygpath -u drops the trailing CR itself, so the
# unfixed script happens to work and the "native" case below covers Windows.
if command -v cygpath >/dev/null 2>&1; then
    echo "skip - CRLF reproduction (cygpath strips CR on Windows)"
else
sed -e "s/ | tr -d '\\\\r')\$/)/" -e "/f=\"\${f%\$'\\\\r'}\"/d" "$COLLECT" > "$WORK/unfixed.sh"
if grep -q "tr -d" "$WORK/unfixed.sh"; then
    fail "could not build the unfixed variant of the script"
else
    make_tree "$WORK/tree-unfixed"
    if PATH="$WORK/crlf-bin:$PATH" bash "$WORK/unfixed.sh" "$paths_json" aarch64 "$WORK/out-unfixed" >"$WORK/unfixed.log" 2>&1; then
        fail "the CRLF shim did not reproduce the original failure"
    else
        pass "the CRLF shim reproduces the original 'cannot stat' failure without the fix"
    fi
fi
fi

# Windows/Linux pass an empty app arch (no .app in their bundles).
make_tree "$WORK/tree-noarch"
rm -rf "$WORK/tree-noarch/macos"
noarch_json="$(printf '%s' "$paths_json" | "$REAL_JQ" -c 'map(select(endswith(".app") | not))')"
if PATH="$WORK/crlf-bin:$PATH" bash "$COLLECT" "$noarch_json" "" "$WORK/out-noarch" >"$WORK/noarch.log" 2>&1 \
    && [ "$(listing "$WORK/out-noarch")" = "$(printf '%s\n' PrivateVoice_1.0.5_x64-setup.exe PrivateVoice_1.0.5_x64_en-US.msi | LC_ALL=C sort)" ]; then
    pass "empty app arch works when there is no .app bundle"
else
    cat "$WORK/noarch.log" >&2
    fail "empty app arch works when there is no .app bundle"
fi

# Empty input and an input with nothing to collect must fail.
if bash "$COLLECT" "" aarch64 "$WORK/out-empty" >/dev/null 2>&1; then
    fail "empty artifact list was accepted"
else
    pass "empty artifact list is rejected"
fi
if PATH="$WORK/crlf-bin:$PATH" bash "$COLLECT" '["/nonexistent/x.sig"]' aarch64 "$WORK/out-none" >/dev/null 2>&1; then
    fail "an artifact list with no installers was accepted"
else
    pass "an artifact list with no installers is rejected"
fi

# On Windows (Git Bash), feed Windows-native paths through the real jq.exe and
# cygpath, exactly as release.yml does.
if command -v cygpath >/dev/null 2>&1; then
    make_tree "$WORK/tree-native"
    # shellcheck disable=SC2016  # jq, not shell, expands these
    native_json="$(printf '%s' "$paths_json" | "$REAL_JQ" -c --arg root "$WORK/tree-native" \
        --arg wroot "$(cygpath -w "$WORK/tree-native")" \
        'map(ltrimstr($root) | ($wroot + gsub("/"; "\\")))')"
    if bash "$COLLECT" "$native_json" aarch64 "$WORK/out-native" >"$WORK/native.log" 2>&1 \
        && [ "$(listing "$WORK/out-native")" = "$(expected_listing)" ]; then
        pass "native: Windows paths through jq.exe and cygpath"
    else
        cat "$WORK/native.log" >&2
        fail "native: Windows paths through jq.exe and cygpath"
    fi
fi

exit "$FAILED"
