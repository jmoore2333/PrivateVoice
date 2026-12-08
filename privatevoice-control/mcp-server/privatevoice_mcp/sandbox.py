"""Private output directory for everything the MCP tools write to disk.

Tool callers (an AI agent) never choose where a file goes. Every screenshot,
audio capture and generated clip is created inside one directory that this
process owns, with an unpredictable name and mode 0700, so a prompt-injected
agent cannot make the server overwrite ~/.zshrc or drop files into a synced
folder. Files themselves are created with mode 0600.
"""

from __future__ import annotations

import os
import tempfile
import threading
from pathlib import Path

_lock = threading.Lock()
_out_dir: Path | None = None


def output_dir() -> Path:
    """Return this process's private output directory, creating it on first use."""
    global _out_dir
    with _lock:
        if _out_dir is None or not _out_dir.is_dir():
            # mkdtemp creates the directory with mode 0700.
            _out_dir = Path(tempfile.mkdtemp(prefix="privatevoice-mcp-")).resolve()
        return _out_dir


def new_output_path(prefix: str, suffix: str) -> str:
    """Create an empty, uniquely named file inside the private directory.

    Only the prefix and suffix are chosen by the code, never by a tool caller.
    The returned path is absolute and already exists with mode 0600, so a tool
    that writes to it (including external programs such as screencapture) is
    overwriting a file this process created.
    """
    fd, path = tempfile.mkstemp(dir=output_dir(), prefix=prefix, suffix=suffix)
    os.close(fd)
    return path


def is_inside_output_dir(path: str) -> bool:
    """True if `path` resolves to a location inside the private directory."""
    try:
        Path(path).resolve().relative_to(output_dir())
    except ValueError:
        return False
    return True
