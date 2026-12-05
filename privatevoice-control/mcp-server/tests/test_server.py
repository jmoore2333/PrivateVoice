import json
import os
import sys

import pytest

from privatevoice_mcp import server, sandbox


@pytest.mark.asyncio
async def test_no_tool_accepts_a_caller_chosen_path_or_launch_target():
    tools = {t.name: t for t in await server.mcp.list_tools()}
    assert set(tools) == {
        "app_launch_and_verify",
        "app_capture_view",
        "app_trigger_action",
        "app_get_status",
        "app_listen_audio",
        "verify_speech_accuracy",
        "app_shutdown",
    }
    for forbidden in ("save_path", "binary_path", "full_window", "output_path", "filename"):
        for tool in tools.values():
            assert forbidden not in tool.inputSchema.get("properties", {}), (tool.name, forbidden)


@pytest.mark.asyncio
async def test_capture_view_writes_inside_the_private_directory(monkeypatch):
    seen = {}

    class FakeBridge:
        async def take_screenshot(self, save_path):
            seen["path"] = save_path
            return {"path": save_path, "method": "fake"}

    monkeypatch.setattr(server, "_get_bridge", lambda: FakeBridge())
    out = json.loads(await server.app_capture_view())
    assert out["path"] == seen["path"]
    assert sandbox.is_inside_output_dir(out["path"])
    assert out["path"].endswith(".png")


@pytest.mark.asyncio
async def test_listen_audio_writes_inside_the_private_directory(monkeypatch):
    seen = {}

    class FakeAudio:
        async def capture(self, duration, save_path):
            seen["path"] = save_path
            return {"success": True, "path": save_path}

    monkeypatch.setattr(server, "_get_audio", lambda: FakeAudio())
    out = json.loads(await server.app_listen_audio(1.0))
    assert sandbox.is_inside_output_dir(out["path"])
    assert out["path"].endswith(".wav")
    assert json.loads(await server.app_listen_audio(99))["error"]


def test_env_int_tolerates_empty_and_invalid_values(monkeypatch):
    monkeypatch.setenv("X_PORT", "")
    assert server._env_int("X_PORT", 8765) == 8765
    monkeypatch.setenv("X_PORT", "abc")
    assert server._env_int("X_PORT", 8765) == 8765
    monkeypatch.setenv("X_PORT", "8766")
    assert server._env_int("X_PORT", 8765) == 8766


@pytest.mark.asyncio
async def test_status_explains_a_rejected_token(monkeypatch, backend_factory):
    backend = backend_factory("t" * 40)
    from privatevoice_mcp.tts_client import TTSClient

    monkeypatch.setattr(server, "_tts", TTSClient(backend.url))  # no token
    out = json.loads(await server.app_get_status())
    assert out["backend"] == "running but rejecting the API token"
    assert "PRIVATEVOICE_API_TOKEN" in out["hint"]


@pytest.mark.asyncio
async def test_stdio_server_starts_and_lists_tools():
    """End to end: spawn the server the way the plugin does and talk MCP to it."""
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    params = StdioServerParameters(
        command=sys.executable,
        args=["-m", "privatevoice_mcp.server"],
        env={**os.environ, "PRIVATEVOICE_API_PORT": "", "PRIVATEVOICE_BRIDGE_PORT": ""},
    )
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            listed = await session.list_tools()
            assert len(listed.tools) == 7
