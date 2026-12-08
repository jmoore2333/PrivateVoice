"""Auth, bind host, body limits, batch names and log privacy in tts_server.main."""

from __future__ import annotations

import io
import zipfile
from unittest.mock import MagicMock, PropertyMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient


SENTINEL = "ZZQ-PRIVATE-SENTINEL-7781"


@pytest.fixture
def anyio_backend():
    return "asyncio"


def _client(**kwargs):
    from tts_server.main import app

    headers = kwargs.pop("headers", {"X-API-Key": "test-token"})
    return TestClient(app, raise_server_exceptions=False, headers=headers, **kwargs)


def _model(model_id="0.6b"):
    m = MagicMock()
    type(m).is_loaded = PropertyMock(return_value=True)
    m.model_id = model_id
    m.config = None
    for name in ("generate_custom_voice", "generate_voice_clone", "generate_voice_design"):
        getattr(m, name).return_value = (b"RIFF-fake", "audio/wav")
    return m


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------


@pytest.mark.anyio
async def test_non_ascii_api_key_is_401_not_500():
    from tts_server.main import app

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
        resp = await client.get("/health", headers=[(b"X-API-Key", b"\xff\xfe\xc3\xa9")])
    assert resp.status_code == 401
    assert resp.json() == {"detail": "Unauthorized"}


def test_wrong_and_right_api_key():
    assert _client(headers={"X-API-Key": "nope"}).get("/health").status_code == 401
    assert _client().get("/health").status_code == 200


# ---------------------------------------------------------------------------
# Bind host (contract C1)
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("dev,extra,expected", [
    (False, {"TTS_HOST": "0.0.0.0"}, "127.0.0.1"),
    (False, {"TTS_SERVER_HOST": "0.0.0.0"}, "127.0.0.1"),
    (True, {"TTS_HOST": "0.0.0.0"}, "0.0.0.0"),
    (True, {"TTS_SERVER_HOST": "192.168.1.5"}, "192.168.1.5"),
    (True, {}, "127.0.0.1"),
])
def test_bind_host_is_loopback_unless_dev(monkeypatch, dev, extra, expected):
    from tts_server import main

    for name in ("TTS_HOST", "TTS_SERVER_HOST"):
        monkeypatch.delenv(name, raising=False)
    for name, value in extra.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setattr(main, "_is_dev", dev)
    assert main.resolve_bind_host() == expected


@pytest.mark.parametrize("value,expected", [
    ("1", True), ("true", True), ("TRUE", True), ("yes", True),
    ("", False), ("0", False), ("false", False), ("no", False),
])
def test_dev_flag_parsing(monkeypatch, value, expected):
    from tts_server import main

    monkeypatch.setenv("TTS_SERVER_DEV", value)
    assert main._env_flag("TTS_SERVER_DEV") is expected


# ---------------------------------------------------------------------------
# Body limits (contract C4)
# ---------------------------------------------------------------------------


def test_declared_oversized_upload_is_refused_before_parsing():
    from tts_server.main import MAX_AUDIO_SIZE

    with patch("tts_server.main.get_whisper_model") as get_whisper:
        resp = _client().post(
            "/transcribe",
            content=b"x",
            headers={
                "X-API-Key": "test-token",
                "Content-Type": "multipart/form-data; boundary=b",
                "Content-Length": str(MAX_AUDIO_SIZE + 5 * 1024 * 1024),
            },
        )
    assert resp.status_code == 413
    assert "too large" in resp.json()["detail"]
    get_whisper.assert_not_called()


@pytest.mark.anyio
async def test_streamed_oversized_body_without_length_is_cut_off():
    from tts_server.main import app

    sent = 0

    async def body():
        nonlocal sent
        chunk = b"y" * (256 * 1024)
        for _ in range(64):  # 16 MB, far over the 2 MB JSON limit
            sent += len(chunk)
            yield chunk

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1",
                                 headers={"X-API-Key": "test-token"}) as client:
        resp = await client.post("/generate/custom-voice", content=body(),
                                 headers={"Content-Type": "application/json"})
    assert resp.status_code == 413


def test_upload_over_limit_is_413():
    from tts_server import main

    model = _model("0.6b-base")
    with patch.object(main, "MAX_AUDIO_SIZE", 1024), patch("tts_server.main.get_model", return_value=model):
        resp = _client().post(
            "/generate/voice-clone",
            data={"text": "hi", "reference_text": "ref"},
            files={"reference_audio": ("r.wav", b"R" * 4096, "audio/wav")},
        )
    assert resp.status_code == 413
    model.generate_voice_clone.assert_not_called()


@pytest.mark.parametrize("field,limit", [
    ("instruction", 500),
])
def test_custom_voice_field_limits_are_422(field, limit):
    with patch("tts_server.main.get_model", return_value=_model()):
        resp = _client().post("/generate/custom-voice",
                              json={"text": "hi", field: "x" * (limit + 1)})
    assert resp.status_code == 422
    assert "maximum length" in resp.json()["detail"]


def test_voice_description_limit_is_422():
    with patch("tts_server.main.get_model", return_value=_model("1.7b-design")):
        resp = _client().post("/generate/voice-design",
                              json={"text": "hi", "voice_description": "x" * 1001})
    assert resp.status_code == 422


def test_too_many_batch_items_is_422():
    with patch("tts_server.main.get_model", return_value=_model()):
        resp = _client().post("/generate/batch", json={
            "mode": "custom-voice",
            "items": [{"text": "a", "output_filename": f"{i}.wav"} for i in range(201)],
        })
    assert resp.status_code == 422
    assert "at most 200" in resp.json()["detail"]


def test_validation_errors_have_a_string_detail():
    with patch("tts_server.main.get_model", return_value=_model()):
        resp = _client().post("/generate/custom-voice", json={"speaker": "serena"})
    assert resp.status_code == 422
    assert isinstance(resp.json()["detail"], str)
    assert "text" in resp.json()["detail"]


def test_oversized_base64_reference_in_batch_is_413():
    from tts_server import main

    model = _model("0.6b-base")
    with patch.object(main, "MAX_AUDIO_SIZE", 1024), patch("tts_server.main.get_model", return_value=model):
        import base64

        resp = _client().post("/generate/batch", json={
            "mode": "voice-clone",
            "reference_text": "ref",
            "reference_audio_base64": base64.b64encode(b"R" * 4096).decode(),
            "items": [{"text": "a", "output_filename": "a.wav"}],
        })
    assert resp.status_code == 413


# ---------------------------------------------------------------------------
# Batch ZIP names
# ---------------------------------------------------------------------------


def _run_batch(names, fmt="wav"):
    model = _model()
    with patch("tts_server.main.get_model", return_value=model):
        resp = _client().post("/generate/batch", json={
            "mode": "custom-voice",
            "format": fmt,
            "items": [{"text": "x", "output_filename": n} for n in names],
        })
    assert resp.status_code == 200, resp.text
    return zipfile.ZipFile(io.BytesIO(resp.content)).namelist()


def test_batch_names_keep_unicode_and_never_collide():
    names = _run_batch([
        "第一章.wav", "第二章.wav", "a b.wav", "a_b.wav", "A.wav", "a.wav",
        "Résumé intro.wav", "output.wav", "output.wav", "OUTPUT.wav",
    ])
    assert names == [
        "第一章.wav", "第二章.wav", "a b.wav", "a_b.wav", "A.wav", "a (2).wav",
        "Résumé intro.wav", "output.wav", "output (2).wav", "OUTPUT (3).wav",
    ]
    assert len({n.casefold() for n in names}) == len(names)


def test_batch_names_are_path_safe_and_extension_follows_format():
    names = _run_batch([
        "../../etc/evil.wav", "..\\..\\win.wav", "/abs/path.wav", "C:\\x\\y.wav",
        "CON.wav", "com1.txt.wav", "chapter1.wav", "a:b*c?.wav", "???", ".hidden.wav", "",
    ], fmt="mp3")
    assert names == [
        "evil.mp3", "win.mp3", "path.mp3", "y.mp3",
        "_CON.mp3", "_com1.txt.mp3", "chapter1.mp3", "a_b_c_.mp3", "item_9.mp3", "hidden.mp3",
        "item_11.mp3",
    ]
    for name in names:
        assert "/" not in name and "\\" not in name and not name.startswith(".")


def test_batch_stem_is_capped():
    names = _run_batch(["x" * 300 + ".wav"])
    assert names == ["x" * 120 + ".wav"]


def test_nfd_and_nfc_names_count_as_the_same_file():
    import unicodedata

    nfd = unicodedata.normalize("NFD", "Café.wav")
    names = _run_batch(["Café.wav", nfd])
    assert names == ["Café.wav", "Café (2).wav"]


# ---------------------------------------------------------------------------
# No user content in logs
# ---------------------------------------------------------------------------


def test_logs_never_contain_user_text():
    from tts_server.log_handler import get_log_buffer

    buffer = get_log_buffer()
    buffer.clear()

    whisper = MagicMock()
    type(whisper).is_loaded = PropertyMock(return_value=True)
    whisper.transcribe.return_value = MagicMock(
        text=f"transcript {SENTINEL}", language="en", language_probability=0.9, duration_seconds=1.0)
    translator = MagicMock()
    type(translator).is_loaded = PropertyMock(return_value=True)
    translator.translate_text.return_value = MagicMock(
        text=f"translated {SENTINEL}", source_language="english", target_language="german")

    failing = _model()
    failing.generate_custom_voice.side_effect = [(b"ok", "audio/wav"), RuntimeError(f"boom {SENTINEL}")]

    client = _client()
    with patch("tts_server.main.get_model", return_value=_model()):
        client.post("/generate/custom-voice", json={"text": SENTINEL, "instruction": SENTINEL})
    with patch("tts_server.main.get_model", return_value=_model("1.7b-design")):
        client.post("/generate/voice-design", json={"text": SENTINEL, "voice_description": SENTINEL})
    with patch("tts_server.main.get_model", return_value=_model("0.6b-base")):
        client.post("/generate/voice-clone", data={"text": SENTINEL, "reference_text": SENTINEL},
                    files={"reference_audio": ("r.wav", b"RIFF", "audio/wav")})
    with patch("tts_server.main.get_model", return_value=failing):
        resp = client.post("/generate/batch", json={
            "mode": "custom-voice",
            "items": [{"text": SENTINEL, "output_filename": f"{SENTINEL}-1.wav"},
                      {"text": SENTINEL, "output_filename": f"{SENTINEL}-2.wav"}],
        })
        # The user still learns which file failed; only the log is clean.
        assert f"{SENTINEL}-2.wav" in resp.json()["detail"]
    with patch("tts_server.main.get_whisper_model", return_value=whisper):
        client.post("/transcribe", files={"audio": ("a.wav", b"RIFF", "audio/wav")})
    with patch("tts_server.main.get_local_translator", return_value=translator):
        client.post("/translate-text", json={"text": SENTINEL, "target_language": "german"})

    messages = [e.message for e in buffer.get_recent(count=500)]
    assert messages, "the routes should have logged something"
    assert not [m for m in messages if SENTINEL in m]
    served = client.get("/logs", params={"count": 500}).json()
    assert not [e for e in served if SENTINEL in e["message"]]
