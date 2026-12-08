"""Shared fixtures: an isolated output directory and a fake PrivateVoice backend."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from privatevoice_mcp import sandbox

TOKEN = "t0ken-" + "x" * 32


@pytest.fixture(autouse=True)
def isolated_output_dir(tmp_path, monkeypatch):
    """Point the private output directory at a fresh temp dir for every test."""
    monkeypatch.setattr("tempfile.tempdir", str(tmp_path), raising=False)
    monkeypatch.setattr(sandbox, "_out_dir", None)
    yield
    monkeypatch.setattr(sandbox, "_out_dir", None)


class FakeBackend:
    """A minimal stand-in for the sidecar: checks X-API-Key like main.py does."""

    def __init__(self, token: str | None) -> None:
        self.token = token
        self.seen_keys: list[str | None] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):  # silence
                pass

            def _send(self, status: int, body: dict) -> None:
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):  # noqa: N802
                key = self.headers.get("X-API-Key")
                outer.seen_keys.append(key)
                if outer.token is not None and key != outer.token:
                    return self._send(401, {"detail": "Unauthorized"})
                if self.path == "/health":
                    return self._send(200, {"status": "ok", "version": "test"})
                if self.path == "/startup-status":
                    return self._send(200, {"phase": "ready", "message": "ok"})
                return self._send(200, {})

            def do_POST(self):  # noqa: N802
                key = self.headers.get("X-API-Key")
                outer.seen_keys.append(key)
                if outer.token is not None and key != outer.token:
                    return self._send(401, {"detail": "Unauthorized"})
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                return self._send(200, {"status": "ok"})

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "FakeBackend":
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        self._server.shutdown()
        self._server.server_close()


@pytest.fixture
def backend_factory():
    started: list[FakeBackend] = []

    def make(token: str | None) -> FakeBackend:
        b = FakeBackend(token).__enter__()
        started.append(b)
        return b

    yield make
    for b in started:
        b.__exit__()
