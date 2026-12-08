"""Validation of the PrivateVoice application bundle the launcher may open."""

from __future__ import annotations

import os
import plistlib

BUNDLE_ID = "com.privatevoice.desktop"
"""CFBundleIdentifier of PrivateVoice (release builds and dev bundles alike)."""


def validate_app_bundle(path: str) -> tuple[str | None, str | None]:
    """Check that `path` is a real PrivateVoice.app bundle.

    Returns (resolved_path, None) when it is, or (None, reason) when it is not.
    The check is by bundle identifier rather than by location, so both
    /Applications/PrivateVoice.app and a development bundle under
    src-tauri/target/.../bundle/macos pass, while any other application does not.
    """
    if not path:
        return None, "No application path configured. Set PRIVATEVOICE_APP_PATH."

    real = os.path.realpath(os.path.expanduser(path))
    if not real.endswith(".app"):
        return None, f"Not an application bundle (expected a .app directory): {real}"
    if not os.path.isdir(real):
        return None, f"Application not found at: {real}"

    info_path = os.path.join(real, "Contents", "Info.plist")
    try:
        with open(info_path, "rb") as f:
            info = plistlib.load(f)
    except (OSError, plistlib.InvalidFileException, ValueError) as exc:
        return None, f"Cannot read {info_path}: {exc}"

    found = info.get("CFBundleIdentifier") if isinstance(info, dict) else None
    if found != BUNDLE_ID:
        return None, (
            f"Refusing to launch {real}: its bundle identifier is {found!r}, "
            f"not {BUNDLE_ID!r}."
        )
    return real, None
