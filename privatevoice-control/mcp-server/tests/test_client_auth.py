import pytest

from privatevoice_mcp.tts_client import TTSClient

from .conftest import TOKEN


@pytest.mark.asyncio
async def test_token_is_sent_as_x_api_key_on_every_request(backend_factory):
    backend = backend_factory(TOKEN)
    client = TTSClient(backend.url, api_token=TOKEN)

    health = await client.check_health()
    assert health["alive"] is True

    status = await client.get_composite_status()
    assert status["health"]["status"] == "ok"
    assert await client.load_model("0.6b") == {"status": "ok"}
    assert await client.shutdown_backend() == {"status": "ok"}

    assert backend.seen_keys and set(backend.seen_keys) == {TOKEN}


@pytest.mark.asyncio
async def test_missing_token_gives_a_clear_401_not_a_false_alive(backend_factory):
    backend = backend_factory(TOKEN)
    client = TTSClient(backend.url)  # no token

    health = await client.check_health()
    assert health["alive"] is False
    assert health["unauthorized"] is True
    assert "PRIVATEVOICE_API_TOKEN" in health["error"]

    composite = await client.get_composite_status()
    assert all("PRIVATEVOICE_API_TOKEN" in v["error"] for v in composite.values())
    assert "PRIVATEVOICE_API_TOKEN" in (await client.load_model("0.6b"))["error"]


@pytest.mark.asyncio
async def test_wrong_token_is_rejected_and_never_echoed(backend_factory):
    backend = backend_factory(TOKEN)
    wrong = "w" * 40
    client = TTSClient(backend.url, api_token=wrong)
    health = await client.check_health()
    assert health["alive"] is False and health["unauthorized"] is True
    assert wrong not in str(health)


@pytest.mark.asyncio
async def test_no_token_works_against_an_unauthenticated_dev_sidecar(backend_factory):
    backend = backend_factory(None)
    client = TTSClient(backend.url)
    assert (await client.check_health())["alive"] is True
    assert set(backend.seen_keys) == {None}


@pytest.mark.asyncio
async def test_health_alive_requires_status_ok(monkeypatch):
    import httpx

    def handler(request):
        return httpx.Response(200, json={"hello": "world"})

    client = TTSClient("http://test")
    monkeypatch.setattr(
        client, "_client", lambda: httpx.AsyncClient(base_url="http://test", transport=httpx.MockTransport(handler))
    )
    assert (await client.check_health())["alive"] is False


@pytest.mark.asyncio
async def test_unreachable_backend_is_not_alive():
    client = TTSClient("http://127.0.0.1:9")
    assert await client.check_health() == {"alive": False}


def test_generated_audio_lands_in_the_private_directory():
    import httpx

    from privatevoice_mcp import sandbox

    response = httpx.Response(200, content=b"RIFFdata", headers={"content-type": "audio/wav"})
    result = TTSClient._save_audio(response, "wav")
    assert sandbox.is_inside_output_dir(result["audio_path"])
    assert open(result["audio_path"], "rb").read() == b"RIFFdata"
