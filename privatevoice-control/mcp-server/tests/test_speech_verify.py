import pytest

from privatevoice_mcp.speech_verify import WHISPER_MODELS, SpeechVerifier, resolve_whisper_model


@pytest.mark.parametrize("short,repo", sorted(WHISPER_MODELS.items()))
def test_shorthands_resolve(short, repo):
    assert resolve_whisper_model(short) == repo


def test_arbitrary_repo_ids_are_refused_by_default(monkeypatch):
    monkeypatch.delenv("PRIVATEVOICE_MCP_ALLOW_CUSTOM_WHISPER", raising=False)
    with pytest.raises(ValueError, match="PRIVATEVOICE_MCP_ALLOW_CUSTOM_WHISPER"):
        resolve_whisper_model("attacker/whisper-x")


def test_custom_repo_can_be_enabled_explicitly(monkeypatch):
    monkeypatch.setenv("PRIVATEVOICE_MCP_ALLOW_CUSTOM_WHISPER", "1")
    assert resolve_whisper_model("me/my-whisper") == "me/my-whisper"


@pytest.mark.asyncio
async def test_verify_reports_refused_model_as_an_error(tmp_path, monkeypatch):
    monkeypatch.delenv("PRIVATEVOICE_MCP_ALLOW_CUSTOM_WHISPER", raising=False)
    wav = tmp_path / "a.wav"
    wav.write_bytes(b"x")
    result = await SpeechVerifier().verify(str(wav), "hello", model="attacker/whisper-x")
    assert "Unknown whisper model" in result["error"]
