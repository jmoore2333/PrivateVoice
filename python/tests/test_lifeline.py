"""Parent-death detection over a stdin pipe (tts_server.lifeline).

The Tauri shell holds the child's stdin open for the child's lifetime and sets
TTS_PARENT_LIFELINE=1; EOF on stdin means the app is gone.
"""

from __future__ import annotations

import subprocess
import sys
import time
from unittest.mock import patch

import pytest

from tests.helpers import PYTHON_DIR, clean_env, has_real_module

CHILD = r'''
import time
from tts_server.lifeline import start_parent_lifeline
started = start_parent_lifeline() is not None
print("ready", started, flush=True)
time.sleep(30)
print("still alive", flush=True)
'''


def _spawn(lifeline: bool) -> subprocess.Popen:
    env = clean_env(**({"TTS_PARENT_LIFELINE": "1"} if lifeline else {}))
    proc = subprocess.Popen(
        [sys.executable, "-u", "-c", CHILD],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        env=env, cwd=str(PYTHON_DIR),
    )
    line = proc.stdout.readline().decode().strip()
    assert line.startswith("ready"), (line, proc.stderr.read() if proc.poll() is not None else "")
    proc.ready_line = line  # type: ignore[attr-defined]
    return proc


def test_child_exits_promptly_when_the_parent_closes_stdin():
    proc = _spawn(lifeline=True)
    try:
        assert proc.ready_line == "ready True"
        # Data on the pipe is not EOF: the child keeps running.
        proc.stdin.write(b"keepalive\n")
        proc.stdin.flush()
        time.sleep(0.3)
        assert proc.poll() is None
        start = time.monotonic()
        proc.stdin.close()  # what the kernel does when the app dies
        code = proc.wait(timeout=5)
        assert time.monotonic() - start < 2.0
        assert code == 0
        assert b"still alive" not in proc.stdout.read()
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def test_without_the_variable_closing_stdin_does_nothing():
    proc = _spawn(lifeline=False)
    try:
        assert proc.ready_line == "ready False"
        proc.stdin.close()
        time.sleep(1.0)
        assert proc.poll() is None, "must not exit without TTS_PARENT_LIFELINE=1"
    finally:
        proc.kill()
        proc.wait()


def test_server_main_starts_the_lifeline(monkeypatch):
    import logging

    from tts_server import main as server

    monkeypatch.setattr(logging, "raiseExceptions", logging.raiseExceptions)

    with patch.object(server, "start_parent_lifeline") as lifeline, \
            patch("uvicorn.run") as run:
        server.main()
    lifeline.assert_called_once_with()
    run.assert_called_once()


@pytest.mark.skipif(not (has_real_module("torch") and has_real_module("uvicorn")),
                    reason="needs the real server dependencies")
@pytest.mark.parametrize("when", ["during-imports", "serving"])
def test_real_sidecar_exits_when_stdin_closes(when):
    """python -m tts_server.main, spawned the way the Tauri shell spawns it."""
    env = clean_env(TTS_PARENT_LIFELINE="1", TTS_SERVER_PORT="0",
                    TTS_SERVER_HOST="127.0.0.1", TTS_ACCESS_TOKEN="test-token")
    proc = subprocess.Popen(
        [sys.executable, "-u", "-m", "tts_server.main"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        env=env, cwd=str(PYTHON_DIR),
    )
    try:
        if when == "during-imports":
            time.sleep(0.3)  # still importing torch
        else:
            deadline = time.monotonic() + 120
            seen = b""
            while b"Application startup complete" not in seen:
                line = proc.stdout.readline()
                assert line and time.monotonic() < deadline, seen.decode(errors="replace")
                seen += line
        proc.stdin.close()
        assert proc.wait(timeout=10) == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
