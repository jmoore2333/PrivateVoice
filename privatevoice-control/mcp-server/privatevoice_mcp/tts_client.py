"""HTTP client for the PrivateVoice FastAPI backend (port 8765 by default)."""

from __future__ import annotations

import os

import httpx

from .sandbox import new_output_path

UNAUTHORIZED_HINT = (
    "The backend rejected the API token (HTTP 401). Set PRIVATEVOICE_API_TOKEN to the "
    "sidecar's TTS_ACCESS_TOKEN, or start the sidecar yourself with TTS_SERVER_DEV=true "
    "and no token. See privatevoice-control/README.md."
)


def _json_or_hint(r: httpx.Response) -> dict:
    """Response body as JSON, or a clear token hint for an HTTP 401."""
    if r.status_code == 401:
        return {"error": UNAUTHORIZED_HINT}
    return r.json()


def _http_error(prefix: str, r: httpx.Response) -> dict:
    if r.status_code == 401:
        return {"error": UNAUTHORIZED_HINT}
    return {"error": f"{prefix} ({r.status_code}): {r.text}"}


class TTSClient:
    """Wraps all FastAPI backend endpoints.

    Every request carries the backend's per-launch access token in the
    X-API-Key header when one is configured (PRIVATEVOICE_API_TOKEN). The token
    is only ever placed in that request header: it is never logged, echoed in a
    tool result, or written to disk.
    """

    def __init__(
        self, base_url: str, timeout: float = 120.0, api_token: str | None = None
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self._headers = {"X-API-Key": api_token} if api_token else {}

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=self.base_url, timeout=self.timeout, headers=self._headers
        )

    # ------------------------------------------------------------------
    # Health / status
    # ------------------------------------------------------------------

    async def check_health(self) -> dict:
        """Report backend health. `alive` is True only for a 200 {"status": "ok"}."""
        try:
            async with self._client() as c:
                r = await c.get("/health", timeout=5.0)
        except (httpx.ConnectError, httpx.TimeoutException, httpx.HTTPError):
            return {"alive": False}

        if r.status_code == 401:
            return {"alive": False, "unauthorized": True, "error": UNAUTHORIZED_HINT}
        if r.status_code != 200:
            return {"alive": False, "status_code": r.status_code}
        try:
            data = r.json()
        except ValueError:
            return {"alive": False, "error": "Backend returned a non-JSON health response."}
        if not isinstance(data, dict) or data.get("status") != "ok":
            return {"alive": False, "error": "Unexpected health response.", "response": data}
        data["alive"] = True
        return data

    async def get_startup_status(self) -> dict:
        async with self._client() as c:
            r = await c.get("/startup-status")
            return _json_or_hint(r)

    async def get_model_status(self) -> dict:
        async with self._client() as c:
            r = await c.get("/model-status")
            return _json_or_hint(r)

    async def get_system_info(self) -> dict:
        async with self._client() as c:
            r = await c.get("/system-info")
            return _json_or_hint(r)

    async def get_composite_status(self) -> dict:
        """Fetch health, startup-status, model-status, system-info in parallel."""
        async with self._client() as c:
            results = {}
            for name, path in [
                ("health", "/health"),
                ("startup", "/startup-status"),
                ("model", "/model-status"),
                ("system", "/system-info"),
            ]:
                try:
                    r = await c.get(path, timeout=10.0)
                    results[name] = _json_or_hint(r)
                except Exception as exc:
                    results[name] = {"error": str(exc)}
            return results

    # ------------------------------------------------------------------
    # Model management
    # ------------------------------------------------------------------

    async def load_model(self, model_id: str) -> dict:
        async with self._client() as c:
            r = await c.post("/load-model", json={"model_id": model_id})
            return _json_or_hint(r)

    async def unload_model(self) -> dict:
        async with self._client() as c:
            r = await c.post("/unload-model")
            return _json_or_hint(r)

    # ------------------------------------------------------------------
    # Speakers
    # ------------------------------------------------------------------

    async def get_speakers(self) -> dict:
        async with self._client() as c:
            r = await c.get("/speakers")
            return _json_or_hint(r)

    # ------------------------------------------------------------------
    # Generation
    # ------------------------------------------------------------------

    async def generate_custom_voice(self, params: dict) -> dict:
        text = params.get("text")
        if not text:
            return {"error": "Parameter 'text' is required."}

        payload = {
            "text": text,
            "speaker": params.get("speaker", "serena"),
            "instruction": params.get("instruction", ""),
            "language": params.get("language", "english"),
            "format": params.get("format", "wav"),
            "mp3_bitrate": params.get("mp3_bitrate", 192),
        }

        return await self._generate("/generate/custom-voice", payload)

    async def generate_voice_clone(self, params: dict) -> dict:
        text = params.get("text")
        ref_audio_path = params.get("reference_audio")
        if not text:
            return {"error": "Parameter 'text' is required."}
        if not ref_audio_path:
            return {"error": "Parameter 'reference_audio' is required."}
        if not os.path.exists(ref_audio_path):
            return {"error": f"Reference audio not found: {ref_audio_path}"}

        form_data = {
            "text": text,
            "reference_text": params.get("reference_text", ""),
            "x_vector_only_mode": str(params.get("x_vector_only_mode", False)).lower(),
            "language": params.get("language", "english"),
            "format": params.get("format", "wav"),
            "mp3_bitrate": str(params.get("mp3_bitrate", 192)),
        }

        async with self._client() as c:
            with open(ref_audio_path, "rb") as f:
                files = {"reference_audio": (os.path.basename(ref_audio_path), f, "audio/wav")}
                r = await c.post("/generate/voice-clone", data=form_data, files=files)

            if r.status_code != 200:
                return _http_error("Generation failed", r)

            return self._save_audio(r, params.get("format", "wav"))

    async def generate_voice_design(self, params: dict) -> dict:
        text = params.get("text")
        voice_desc = params.get("voice_description")
        if not text:
            return {"error": "Parameter 'text' is required."}
        if not voice_desc:
            return {"error": "Parameter 'voice_description' is required."}

        payload = {
            "text": text,
            "voice_description": voice_desc,
            "language": params.get("language", "english"),
            "format": params.get("format", "wav"),
            "mp3_bitrate": params.get("mp3_bitrate", 192),
        }

        return await self._generate("/generate/voice-design", payload)

    # ------------------------------------------------------------------
    # Shutdown
    # ------------------------------------------------------------------

    async def shutdown_backend(self) -> dict:
        try:
            async with self._client() as c:
                r = await c.post("/shutdown", timeout=10.0)
                return _json_or_hint(r)
        except Exception as exc:
            return {"error": str(exc)}

    # ------------------------------------------------------------------
    # Action dispatcher
    # ------------------------------------------------------------------

    async def trigger_action(self, action: str, params: dict) -> dict:
        dispatch = {
            "generate_custom_voice": self.generate_custom_voice,
            "generate_voice_clone": self.generate_voice_clone,
            "generate_voice_design": self.generate_voice_design,
            "load_model": lambda p: self.load_model(p.get("model_id", "")),
            "unload_model": lambda _: self.unload_model(),
            "get_speakers": lambda _: self.get_speakers(),
            "get_system_info": lambda _: self.get_system_info(),
        }

        handler = dispatch.get(action)
        if handler is None:
            return {"error": f"Unknown action: {action}"}

        try:
            return await handler(params)
        except httpx.ConnectError:
            return {
                "error": "Backend unreachable. Is PrivateVoice running? Use app_launch_and_verify first."
            }
        except Exception as exc:
            return {"error": f"Action '{action}' failed: {exc}"}

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    async def _generate(self, endpoint: str, payload: dict) -> dict:
        """POST JSON to a generation endpoint, save the returned audio."""
        async with self._client() as c:
            r = await c.post(endpoint, json=payload)

            if r.status_code != 200:
                return _http_error("Generation failed", r)

            return self._save_audio(r, payload.get("format", "wav"))

    @staticmethod
    def _save_audio(response: httpx.Response, fmt: str = "wav") -> dict:
        ext = fmt if fmt in ("wav", "mp3") else "wav"
        path = new_output_path("pv_generated_", f".{ext}")

        with open(path, "wb") as f:
            f.write(response.content)

        return {
            "audio_path": path,
            "format": ext,
            "size_bytes": len(response.content),
            "content_type": response.headers.get("content-type", "unknown"),
        }
