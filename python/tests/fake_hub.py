"""A minimal local stand-in for huggingface.co, for download-path tests.

Serves just what huggingface_hub 0.36's snapshot_download / hf_hub_download
need: the repo-info API and HEAD/GET on ``/<repo>/resolve/<rev>/<path>``.
Every request is recorded so tests can assert exactly what was fetched.
Standard library only.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Dict

_API_RE = re.compile(r"^/api/models/(?P<repo>[^/]+/[^/]+)/revision/(?P<rev>[^/?]+)")
_RESOLVE_RE = re.compile(r"^/(?P<repo>[^/]+/[^/]+)/resolve/(?P<rev>[^/]+)/(?P<path>[^?]+)")


class FakeHub:
    def __init__(self, repos: Dict[str, Dict[str, Dict[str, bytes]]], chunk_delay: float = 0.0):
        """``repos`` maps repo_id -> revision -> {path: content}."""
        self.repos = repos
        self.chunk_delay = chunk_delay
        self.requests: list[tuple[str, str]] = []
        self._lock = threading.Lock()
        hub = self

        class Handler(BaseHTTPRequestHandler):
            # HTTP/1.0: one request per connection, so a stopped hub really is
            # unreachable (no pooled keep-alive connection survives stop()).
            protocol_version = "HTTP/1.0"

            def log_message(self, *args):  # keep test output quiet
                pass

            def _record(self):
                with hub._lock:
                    hub.requests.append((self.command, self.path))

            def _send_json(self, payload, status=200):
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(body)

            def _not_found(self):
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.send_header("X-Error-Code", "EntryNotFound")
                self.end_headers()

            def _lookup(self, repo, rev):
                return hub.repos.get(repo, {}).get(rev)

            def _serve(self):
                self._record()
                match = _API_RE.match(self.path)
                if match:
                    files = self._lookup(match["repo"], match["rev"])
                    if files is None:
                        return self._not_found()
                    return self._send_json({
                        "id": match["repo"],
                        "sha": match["rev"],
                        "siblings": [{"rfilename": name} for name in sorted(files)],
                    })
                match = _RESOLVE_RE.match(self.path)
                if not match:
                    return self._not_found()
                files = self._lookup(match["repo"], match["rev"])
                if files is None or match["path"] not in files:
                    return self._not_found()
                content = files[match["path"]]
                start = 0
                range_header = self.headers.get("Range")
                if range_header and range_header.startswith("bytes="):
                    start = int(range_header[6:].split("-", 1)[0] or 0)
                body = content[start:]
                self.send_response(206 if start else 200)
                self.send_header("X-Repo-Commit", match["rev"])
                self.send_header("ETag", '"%s"' % hashlib.sha256(content).hexdigest())
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if self.command == "HEAD":
                    return
                step = 64 * 1024
                for offset in range(0, len(body), step):
                    self.wfile.write(body[offset:offset + step])
                    if hub.chunk_delay:
                        time.sleep(hub.chunk_delay)

            do_GET = _serve
            do_HEAD = _serve

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}"

    def start(self) -> "FakeHub":
        self._thread.start()
        return self

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def request_paths(self) -> list[str]:
        with self._lock:
            return [path for _, path in self.requests]
