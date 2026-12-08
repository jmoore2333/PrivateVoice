#!/usr/bin/env bash
# Every crate src-tauri/Cargo.toml pins with `~` (to hold a minor line, see
# the comments there) must have a Dependabot ignore entry, or the weekly
# cargo-minor-patch group proposes crossing the pin. Entries may be globs
# ("tauri-plugin-*"). Patch updates are not checked: they stay within `~`.
#
# Usage: scripts/check-dependabot-pins.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CARGO_TOML="$ROOT/src-tauri/Cargo.toml"
DEPENDABOT="$ROOT/.github/dependabot.yml"

# Crate names with a "~x.y" requirement, inline or in a { version = ... } table.
pinned="$(sed -n -E 's/^([A-Za-z0-9_-]+)[[:space:]]*=[[:space:]]*(\{[[:space:]]*version[[:space:]]*=[[:space:]]*)?"~.*/\1/p' "$CARGO_TOML")"
[ -n "$pinned" ] || { echo "ERROR: found no ~ pins in $CARGO_TOML" >&2; exit 1; }

# dependency-name entries from the cargo block of dependabot.yml.
ignored="$(awk '
    /^  - package-ecosystem:/ { in_cargo = ($3 == "cargo") }
    in_cargo && /dependency-name:/ { gsub(/.*dependency-name:[[:space:]]*"?|"[[:space:]]*$/, ""); print }
' "$DEPENDABOT")"
[ -n "$ignored" ] || { echo "ERROR: found no cargo ignore entries in $DEPENDABOT" >&2; exit 1; }

missing=0
while IFS= read -r crate; do
    covered=0
    while IFS= read -r pattern; do
        # shellcheck disable=SC2254  # the pattern is meant to glob
        case "$crate" in $pattern) covered=1; break ;; esac
    done <<< "$ignored"
    if [ "$covered" -eq 0 ]; then
        echo "ERROR: $crate is pinned with ~ in src-tauri/Cargo.toml but has no cargo ignore entry in .github/dependabot.yml" >&2
        missing=1
    fi
done <<< "$pinned"

[ "$missing" -eq 0 ] && echo "All ~-pinned crates have a Dependabot ignore entry."
exit "$missing"
