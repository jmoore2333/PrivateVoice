"""Concurrency, busy (409) and cancel behaviour of the real app (contract C4).

These drive tts_server.main through httpx.ASGITransport with the real
ModelGate and worker threads. Only the model is fake: it sleeps in small
steps and checks the request's cancel event at each one, exactly like the
talker forward pre-hook does on the real model.
"""

from __future__ import annotations

import asyncio
import threading
import time
from unittest.mock import patch

import httpx
import pytest

from tts_server.operations import OperationCancelled

TOKEN_HEADERS = {"X-API-Key": "test-token"}


@pytest.fixture
def anyio_backend():
    return "asyncio"


class SlowModel:
    """Stands in for TTSModel. Every generate call takes ``duration`` seconds."""

    def __init__(self, model_id: str = "0.6b", duration: float = 1.5):
        self.model_id = model_id
        self.duration = duration
        self.is_loaded = True
        self.config = None
        self.calls = 0
        self.active = 0
        self.max_active = 0
        self.loads: list[str] = []
        self._lock = threading.Lock()

    def _work(self, cancel_event):
        with self._lock:
            self.calls += 1
            self.active += 1
            self.max_active = max(self.max_active, self.active)
        try:
            deadline = time.monotonic() + self.duration
            while time.monotonic() < deadline:
                if cancel_event is not None and cancel_event.is_set():
                    raise OperationCancelled()
                time.sleep(0.01)
            return b"RIFF-fake", "audio/wav"
        finally:
            with self._lock:
                self.active -= 1

    def generate_custom_voice(self, cancel_event=None, **kwargs):
        return self._work(cancel_event)

    def generate_voice_design(self, cancel_event=None, **kwargs):
        return self._work(cancel_event)

    def generate_voice_clone(self, cancel_event=None, **kwargs):
        return self._work(cancel_event)

    def load(self, model_id, on_download_start=None, **kwargs):
        time.sleep(self.duration)
        self.loads.append(model_id)
        self.model_id = model_id
        self.is_loaded = True

    def unload(self):
        self.is_loaded = False


def _client():
    from tts_server.main import app

    transport = httpx.ASGITransport(app=app)
    return httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1", headers=TOKEN_HEADERS,
                             timeout=30)


def _custom(text="hello"):
    return {"text": text, "speaker": "serena", "language": "english"}


def _batch(n):
    return {
        "mode": "custom-voice",
        "speaker": "serena",
        "items": [{"text": f"item {i}", "output_filename": f"item{i}.wav"} for i in range(n)],
    }


@pytest.fixture
def slow_model():
    model = SlowModel()
    with patch("tts_server.main.get_model", return_value=model):
        yield model
    from tts_server.main import get_gate

    assert get_gate().current() is None, "the gate must be released after every test"


@pytest.mark.anyio
async def test_health_and_progress_answer_during_generation(slow_model):
    async with _client() as client:
        gen = asyncio.create_task(client.post("/generate/custom-voice", json=_custom()))
        await asyncio.sleep(0.2)
        latencies = []
        for path in ("/health", "/download-progress", "/batch-progress", "/model-status"):
            start = time.perf_counter()
            resp = await client.get(path)
            latencies.append(time.perf_counter() - start)
            assert resp.status_code == 200, path
        assert not gen.done(), "generation should still be running"
        assert max(latencies) < 0.2, latencies
        resp = await gen
        assert resp.status_code == 200


@pytest.mark.parametrize("path,body", [
    ("/generate/custom-voice", _custom()),
    ("/load-model", {"model_id": "1.7b"}),
    ("/unload-model", None),
])
@pytest.mark.anyio
async def test_second_operation_gets_409_while_generating(slow_model, path, body):
    async with _client() as client:
        gen = asyncio.create_task(client.post("/generate/custom-voice", json=_custom()))
        await asyncio.sleep(0.2)
        resp = await client.post(path, json=body) if body is not None else await client.post(path)
        assert resp.status_code == 409
        assert "generation is already running" in resp.json()["detail"]
        assert (await gen).status_code == 200
    assert slow_model.max_active == 1
    assert slow_model.loads == []


@pytest.mark.anyio
async def test_model_switch_during_batch_gets_409_and_batch_finishes(slow_model):
    slow_model.duration = 0.3
    async with _client() as client:
        batch = asyncio.create_task(client.post("/generate/batch", json=_batch(3)))
        await asyncio.sleep(0.15)
        resp = await client.post("/load-model", json={"model_id": "1.7b"})
        assert resp.status_code == 409
        assert "batch is running" in resp.json()["detail"]
        result = await batch
        assert result.status_code == 200
        assert result.headers["content-type"] == "application/zip"
    assert slow_model.loads == []


@pytest.mark.anyio
async def test_cancel_stops_a_running_generation_quickly(slow_model):
    slow_model.duration = 5.0
    async with _client() as client:
        gen = asyncio.create_task(client.post("/generate/custom-voice", json=_custom()))
        await asyncio.sleep(0.2)
        start = time.perf_counter()
        cancel = await client.post("/cancel-generation")
        assert cancel.status_code == 200
        assert cancel.json()["cancelled_running"] is True
        resp = await gen
        elapsed = time.perf_counter() - start
    assert resp.status_code == 499
    assert resp.json() == {"detail": "cancelled"}
    assert elapsed < 1.0


@pytest.mark.anyio
async def test_cancelled_batch_stays_cancelled_when_another_request_arrives(slow_model):
    """The old global flag was cleared by the next request, resuming the batch."""
    slow_model.duration = 0.4
    async with _client() as client:
        batch = asyncio.create_task(client.post("/generate/batch", json=_batch(4)))
        await asyncio.sleep(0.2)
        await client.post("/cancel-generation")
        # A new generation arrives right after the cancel: it must not revive
        # the batch (it gets 409 while the batch winds down, or runs after).
        other = await client.post("/generate/custom-voice", json=_custom())
        assert other.status_code in (200, 409)
        resp = await batch
        progress = (await client.get("/batch-progress")).json()
    assert resp.status_code == 499
    assert progress["status"] == "cancelled"
    assert progress["completed"] < 4


@pytest.mark.anyio
async def test_cancel_by_id_only_hits_that_request(slow_model):
    slow_model.duration = 0.8
    async with _client() as client:
        gen = asyncio.create_task(client.post(
            "/generate/custom-voice", json=_custom(), headers={"X-Generation-Id": "gen-A"}))
        await asyncio.sleep(0.2)
        miss = await client.post("/cancel-generation", json={"generation_id": "gen-B"})
        assert miss.json()["cancelled_running"] is False
        assert (await gen).status_code == 200

        # A cancel that arrives before its request starts is applied on arrival.
        await client.post("/cancel-generation", json={"generation_id": "gen-B"})
        early = await client.post("/generate/custom-voice", json=_custom(),
                                  headers={"X-Generation-Id": "gen-B"})
        assert early.status_code == 499

        # ...and does not touch the next request.
        later = await client.post("/generate/custom-voice", json=_custom(),
                                  headers={"X-Generation-Id": "gen-C"})
        assert later.status_code == 200


@pytest.mark.anyio
async def test_cancel_with_nothing_running_does_not_poison_the_next_request(slow_model):
    slow_model.duration = 0.1
    async with _client() as client:
        await client.post("/cancel-generation")
        resp = await client.post("/generate/custom-voice", json=_custom())
    assert resp.status_code == 200


@pytest.mark.anyio
async def test_duplicate_load_of_the_same_model_is_coalesced(slow_model):
    slow_model.duration = 0.5
    slow_model.is_loaded = False
    async with _client() as client:
        first = asyncio.create_task(client.post("/load-model", json={"model_id": "1.7b"}))
        await asyncio.sleep(0.1)
        second = await client.post("/load-model", json={"model_id": "1.7b"})
        assert second.status_code == 200
        assert (await first).status_code == 200
        other = await client.post("/load-model", json={"model_id": "0.6b"})
        assert other.status_code == 200
    assert slow_model.loads == ["1.7b", "0.6b"]


@pytest.mark.anyio
async def test_different_load_while_loading_gets_409(slow_model):
    slow_model.duration = 0.5
    slow_model.is_loaded = False
    async with _client() as client:
        first = asyncio.create_task(client.post("/load-model", json={"model_id": "1.7b"}))
        await asyncio.sleep(0.1)
        second = await client.post("/load-model", json={"model_id": "0.6b"})
        assert second.status_code == 409
        assert "model is loading" in second.json()["detail"]
        assert (await first).status_code == 200
    assert slow_model.loads == ["1.7b"]


@pytest.mark.parametrize("path,body", [
    ("/generate/custom-voice", _custom()),
    ("/generate/batch", _batch(2)),
])
@pytest.mark.anyio
async def test_generation_during_a_model_switch_gets_409_not_model_not_loaded(slow_model, path, body):
    # TTSModel.load unloads the old model before from_pretrained, so for
    # most of a switch is_loaded is False while the load holds the gate.
    slow_model.duration = 0.5
    slow_model.is_loaded = False
    async with _client() as client:
        load = asyncio.create_task(client.post("/load-model", json={"model_id": "1.7b"}))
        await asyncio.sleep(0.1)
        resp = await client.post(path, json=body)
        assert resp.status_code == 409, resp.text
        assert "model is loading" in resp.json()["detail"]
        assert (await load).status_code == 200
        # Once loaded, the same request goes through.
        assert (await client.post(path, json=body)).status_code == 200


@pytest.mark.parametrize("path,body", [
    ("/generate/custom-voice", _custom()),
    ("/generate/batch", _batch(2)),
])
@pytest.mark.anyio
async def test_generation_with_no_model_and_nothing_loading_gets_400(slow_model, path, body):
    slow_model.is_loaded = False
    async with _client() as client:
        resp = await client.post(path, json=body)
        assert resp.status_code == 400
        assert resp.json()["detail"] == "Model not loaded"
        # The gate was released: a load can start right away.
        assert (await client.post("/load-model", json={"model_id": "0.6b"})).status_code == 200
    assert slow_model.calls == 0


@pytest.mark.anyio
async def test_transcription_while_generating_gets_409(slow_model):
    from unittest.mock import MagicMock, PropertyMock

    whisper = MagicMock()
    type(whisper).is_loaded = PropertyMock(return_value=True)
    with patch("tts_server.main.get_whisper_model", return_value=whisper):
        async with _client() as client:
            gen = asyncio.create_task(client.post("/generate/custom-voice", json=_custom()))
            await asyncio.sleep(0.2)
            resp = await client.post(
                "/transcribe", files={"audio": ("a.wav", b"RIFF....WAVE", "audio/wav")})
            assert resp.status_code == 409
            assert (await gen).status_code == 200
    whisper.transcribe.assert_not_called()


def test_gate_releases_when_work_raises():
    from tts_server.operations import ModelGate

    gate = ModelGate("t")

    async def scenario():
        with pytest.raises(RuntimeError):
            await gate.run_exclusive("generation", "x", lambda op: (_ for _ in ()).throw(RuntimeError()))
        assert gate.current() is None
        assert await gate.run_exclusive("generation", "y", lambda op: 42) == 42

    asyncio.run(scenario())


def test_gate_cancel_of_abandoned_request_releases_gate():
    """If the awaiting request task is cancelled (client went away), the
    operation is cancelled too and the gate frees once the worker stops."""
    from tts_server.operations import ModelGate

    gate = ModelGate("t")
    stopped = threading.Event()

    def work(op):
        while not op.cancelled:
            time.sleep(0.01)
        stopped.set()
        raise OperationCancelled()

    async def scenario():
        task = asyncio.create_task(gate.run_exclusive("generation", "x", work))
        await asyncio.sleep(0.1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert stopped.wait(2)
        for _ in range(100):
            if gate.current() is None:
                break
            await asyncio.sleep(0.01)
        assert gate.current() is None

    asyncio.run(scenario())
