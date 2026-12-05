"""Helpers for tests that must run outside the mocked test process.

conftest.py replaces torch, numpy, soundfile, librosa, huggingface_hub and
friends with MagicMock objects in ``sys.modules``. Tests that need the real
libraries (or a pristine environment) run a fresh interpreter instead.
"""

from __future__ import annotations

import importlib.machinery
import os
import subprocess
import sys
from pathlib import Path

PYTHON_DIR = Path(__file__).resolve().parents[1]

# Variables that would make a child process depend on the developer's shell.
_SCRUBBED_PREFIXES = ("HF_", "HUGGING", "TTS_", "ORT_", "TRANSFORMERS_", "GRADIO_")
_SCRUBBED_NAMES = {"DO_NOT_TRACK", "DISABLE_SAFETENSORS_CONVERSION", "PYTHONPATH"}


def has_real_module(name: str) -> bool:
    """True when ``name`` is installed, ignoring the MagicMocks in sys.modules."""
    return importlib.machinery.PathFinder.find_spec(name) is not None


def clean_env(**overrides: str) -> dict[str, str]:
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(_SCRUBBED_PREFIXES) and key not in _SCRUBBED_NAMES
    }
    env["PYTHONPATH"] = str(PYTHON_DIR)
    env.update(overrides)
    return env


def run_python(
    code: str,
    *,
    env: dict[str, str] | None = None,
    timeout: float = 180,
    cwd: str | os.PathLike[str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run ``code`` in a fresh interpreter with tts_server importable."""
    return subprocess.run(
        [sys.executable, "-c", code],
        env=env if env is not None else clean_env(),
        cwd=str(cwd) if cwd is not None else str(PYTHON_DIR),
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def assert_ok(result: subprocess.CompletedProcess[str]) -> str:
    assert result.returncode == 0, (
        f"child exited with {result.returncode}\n"
        f"--- stdout ---\n{result.stdout}\n--- stderr ---\n{result.stderr}"
    )
    return result.stdout
