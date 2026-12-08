import os
import signal
import subprocess

import pytest

from privatevoice_mcp import app_launcher
from privatevoice_mcp.app_launcher import AppLauncher, find_app_pids
from privatevoice_mcp.tts_client import TTSClient

from .test_app_bundle import make_bundle
from .conftest import TOKEN

BUNDLE_EXE = "/Applications/PrivateVoice.app/Contents/MacOS/privatevoice"


class FakeRun:
    """Stand-in for subprocess.run that records commands and answers pgrep/ps."""

    def __init__(self, pgrep_out: str, comm: dict[int, str]):
        self.pgrep_out = pgrep_out
        self.comm = comm
        self.calls: list[list[str]] = []

    def __call__(self, cmd, **kwargs):
        self.calls.append(list(cmd))
        if cmd[0] == "pgrep":
            return subprocess.CompletedProcess(cmd, 0, stdout=self.pgrep_out, stderr="")
        if cmd[0] == "ps":
            return subprocess.CompletedProcess(
                cmd, 0, stdout=self.comm.get(int(cmd[-1]), "") + "\n", stderr=""
            )
        raise AssertionError(f"unexpected command {cmd}")


def test_find_app_pids_uses_exact_name_match_not_command_line(monkeypatch):
    run = FakeRun("", {})
    monkeypatch.setattr(app_launcher.subprocess, "run", run)
    find_app_pids()
    assert run.calls[0] == ["pgrep", "-x", "privatevoice"]
    assert "-f" not in run.calls[0]


def test_find_app_pids_keeps_only_bundle_processes_and_skips_self_and_parent(monkeypatch):
    me, parent = os.getpid(), os.getppid()
    run = FakeRun(
        f"{me}\n{parent}\n111\n222\n333\n",
        {
            me: BUNDLE_EXE,
            parent: BUNDLE_EXE,
            111: BUNDLE_EXE,
            # a dev build or a look-alike that is not inside an .app bundle
            222: "/Users/x/PrivateVoice/src-tauri/target/debug/privatevoice",
            333: "/usr/local/bin/privatevoice",
        },
    )
    monkeypatch.setattr(app_launcher.subprocess, "run", run)
    assert find_app_pids() == [111]


@pytest.mark.asyncio
async def test_force_kill_is_refused_unless_enabled(monkeypatch):
    monkeypatch.delenv("PRIVATEVOICE_MCP_ALLOW_FORCE_KILL", raising=False)
    killed = []
    monkeypatch.setattr(app_launcher.os, "kill", lambda pid, sig: killed.append((pid, sig)))
    launcher = AppLauncher("/x/PrivateVoice.app", "http://127.0.0.1:9")
    result = await launcher.shutdown(TTSClient("http://127.0.0.1:9"), force=True)
    assert "disabled" in result["error"]
    assert killed == []


@pytest.mark.asyncio
async def test_force_kill_terminates_only_matched_pids_and_reports_truthfully(monkeypatch):
    signals = []
    alive = {111}
    monkeypatch.setattr(app_launcher, "find_app_pids", lambda: sorted(alive))

    def fake_kill(pid, sig):
        signals.append((pid, sig))
        if sig == signal.SIGKILL:
            alive.discard(pid)

    monkeypatch.setattr(app_launcher.os, "kill", fake_kill)
    # ignore SIGTERM so the escalation to SIGKILL is exercised, but keep it quick
    orig_sleep = app_launcher.asyncio.sleep
    monkeypatch.setattr(app_launcher.asyncio, "sleep", lambda s: orig_sleep(0))
    times = iter(range(10_000))
    monkeypatch.setattr(app_launcher.time, "monotonic", lambda: next(times) * 0.5)

    assert await AppLauncher._force_kill() is True
    assert signals[0] == (111, signal.SIGTERM)
    assert (111, signal.SIGKILL) in signals
    assert {pid for pid, _ in signals} == {111}


@pytest.mark.asyncio
async def test_force_kill_reports_failure_when_process_survives(monkeypatch):
    monkeypatch.setattr(app_launcher, "find_app_pids", lambda: [111])
    monkeypatch.setattr(app_launcher.os, "kill", lambda pid, sig: None)
    orig_sleep = app_launcher.asyncio.sleep
    monkeypatch.setattr(app_launcher.asyncio, "sleep", lambda s: orig_sleep(0))
    times = iter(range(10_000))
    monkeypatch.setattr(app_launcher.time, "monotonic", lambda: next(times) * 0.5)
    assert await AppLauncher._force_kill() is False


@pytest.mark.asyncio
async def test_launch_refuses_a_bundle_that_is_not_privatevoice(tmp_path, monkeypatch, backend_factory):
    app = make_bundle(tmp_path, "Terminal.app", "com.apple.Terminal")
    popen_calls = []
    monkeypatch.setattr(app_launcher.subprocess, "Popen", lambda *a, **k: popen_calls.append(a))
    launcher = AppLauncher(str(app), "http://127.0.0.1:9")  # nothing listening
    result = await launcher.launch_and_wait(timeout_seconds=1)
    assert "com.apple.Terminal" in result["error"]
    assert popen_calls == []


@pytest.mark.asyncio
async def test_launch_opens_only_the_validated_bundle_path(tmp_path, monkeypatch):
    app = make_bundle(tmp_path)
    opened = []

    class P:
        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(app_launcher.subprocess, "Popen", lambda cmd, **k: opened.append(cmd) or P())
    launcher = AppLauncher(str(app), "http://127.0.0.1:9")
    await launcher.launch_and_wait(timeout_seconds=0)
    assert opened == [["open", "-a", str(app.resolve())]]


@pytest.mark.asyncio
async def test_launch_reports_token_problem_immediately(backend_factory):
    backend = backend_factory(TOKEN)
    launcher = AppLauncher("/nonexistent/PrivateVoice.app", backend.url)  # no token configured
    result = await launcher.launch_and_wait(timeout_seconds=30)
    assert "PRIVATEVOICE_API_TOKEN" in result["error"]


@pytest.mark.asyncio
async def test_launch_sees_running_backend_with_correct_token(backend_factory):
    backend = backend_factory(TOKEN)
    launcher = AppLauncher("/nonexistent/PrivateVoice.app", backend.url, api_token=TOKEN)
    result = await launcher.launch_and_wait(timeout_seconds=30)
    assert result["status"] == "already_running"
    assert TOKEN not in str(result)
