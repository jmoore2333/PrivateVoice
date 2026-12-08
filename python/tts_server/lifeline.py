"""Parent-death detection for the sidecar.

The Tauri shell spawns the server with ``TTS_PARENT_LIFELINE=1`` and keeps the
write end of the child's stdin pipe open for the child's whole life. When the
app exits for any reason (normal quit, crash, force quit, SIGKILL) the kernel
closes that pipe and the server reads EOF on stdin. The server then exits at
once, so an orphan never keeps port 8765 or gigabytes of model memory.

Without the variable nothing happens: dev runs and tests may have a terminal,
or a closed stdin, on fd 0.

This module imports only the standard library so it can start before torch.
"""

from __future__ import annotations

import logging
import os
import sys
import threading
from typing import Callable, Optional

LIFELINE_ENV = "TTS_PARENT_LIFELINE"
# Exit status when the parent is gone. Nobody is left to read it.
PARENT_GONE_EXIT_CODE = 0

logger = logging.getLogger("tts_server")

_started = False
_start_lock = threading.Lock()


def lifeline_enabled() -> bool:
    return os.environ.get(LIFELINE_ENV, "").strip() == "1"


def _watch(stream, exit_fn: Callable[[int], None]) -> None:
    try:
        while True:
            chunk = stream.read1(65536) if hasattr(stream, "read1") else stream.read(65536)
            if not chunk:
                break
    except (OSError, ValueError):
        # The pipe broke rather than closed; either way the parent is gone.
        pass
    try:
        logger.warning("Parent process is gone (stdin closed); exiting")
        for handler in logging.getLogger().handlers + logger.handlers:
            try:
                handler.flush()
            except Exception:
                pass
    finally:
        exit_fn(PARENT_GONE_EXIT_CODE)


def start_parent_lifeline(
    stream=None, exit_fn: Callable[[int], None] = os._exit,
) -> Optional[threading.Thread]:
    """Start the stdin watcher if TTS_PARENT_LIFELINE=1. Returns the thread, or None.

    Safe to call more than once; only the first call starts a thread.
    """
    global _started
    if not lifeline_enabled():
        return None
    with _start_lock:
        if _started:
            return None
        if stream is None:
            stdin = sys.stdin
            stream = getattr(stdin, "buffer", None) if stdin is not None else None
        if stream is None:
            logger.warning("%s=1 but stdin is not available; parent-death detection is off",
                           LIFELINE_ENV)
            return None
        thread = threading.Thread(target=_watch, args=(stream, exit_fn),
                                  name="parent-lifeline", daemon=True)
        thread.start()
        _started = True
    logger.info("Parent lifeline active: exiting when stdin closes")
    return thread
