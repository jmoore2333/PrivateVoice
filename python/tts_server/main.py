"""PrivateVoice TTS server (FastAPI + Qwen3-TTS)."""

import asyncio
import base64
import binascii
import hmac
import logging
import os
import platform
import re
import signal
import sys
import tempfile
import unicodedata
import zipfile

# Ignore SIGPIPE to prevent broken pipe crashes during stdout writes
# This must be done early before any libraries print to stdout
# (SIGPIPE does not exist on Windows)
if hasattr(signal, 'SIGPIPE'):
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

from .lifeline import start_parent_lifeline

# When run as the sidecar (python -m tts_server.main), watch for the app's
# death before the slow torch/qwen imports below, so an app that crashes
# during startup does not leave an orphan behind. No-op unless
# TTS_PARENT_LIFELINE=1.
if __name__ == "__main__":
    start_parent_lifeline()

import warnings
# Suppress expected warnings from optional dependencies on Windows:
# - sox: not needed for core TTS (only used by some audio preprocessing)
# - flash_attn: optional CUDA optimization, falls back to SDPA
# - HuggingFace symlink warning: Windows doesn't support symlinks without
#   Developer Mode, but the degraded cache still works fine
warnings.filterwarnings("ignore", message=".*sox.*", category=UserWarning)
warnings.filterwarnings("ignore", message=".*flash.attn.*", category=UserWarning)
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

import torch
from contextlib import asynccontextmanager
from typing import Any, Callable, Iterator, List, Optional

from fastapi import FastAPI, HTTPException, UploadFile, File, Form, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel

from . import __version__
from .audio_io import (
    AudioDecodeError,
    AudioDurationError,
    REFERENCE_MAX_SECONDS,
    TRANSCRIPTION_MAX_SECONDS,
)
from .inference import (
    get_model,
    PRESET_SPEAKERS,
    MODEL_IDS,
    MODEL_CAPABILITIES,
    ModelCompatibilityError,
    ModelNotLoadedError,
)
from .device import (
    get_device_config, get_memory_info, check_memory_for_model, clear_cache,
    MODEL_MEMORY_REQUIREMENTS, SUPPORTED_MP3_BITRATES,
)
from .download_tracker import get_download_tracker
from .model_registry import ModelIntegrityError, ModelRegistryError, ModelUnavailableError
from .operations import ModelGate, Operation, OperationBusy, OperationCancelled
from .transcription import (
    get_whisper_model, WHISPER_MODEL_REPOS, WHISPER_MODEL_SIZES,
)
from .translation import (
    get_local_translator,
    TRANSLATION_MODELS,
    DEFAULT_TRANSLATION_MODEL_KEY,
)
from .speaker_data import get_speakers_dict, SUPPORTED_LANGUAGES
from .log_handler import setup_logging, get_log_buffer

# Setup structured logging
logger = setup_logging()


# ============================================================================
# Limits (contract C4). Reported in the docs; keep them in sync.
# ============================================================================

MAX_TEXT_LENGTH = 2000            # characters per generation / batch item / translation
MAX_INSTRUCTION_LENGTH = 500      # custom-voice style instruction
MAX_VOICE_DESCRIPTION_LENGTH = 1000
MAX_REFERENCE_TEXT_LENGTH = 2000  # voice-clone transcript
MAX_BATCH_ITEMS = 200
MAX_BATCH_TOTAL_CHARS = 200_000
MAX_AUDIO_SIZE = 50 * 1024 * 1024  # bytes per uploaded audio file (413 above)

# Request-body ceilings, enforced while the body streams in (before parsing).
_MULTIPART_OVERHEAD = 1024 * 1024
_UPLOAD_BODY_LIMITS = {
    "/generate/voice-clone": MAX_AUDIO_SIZE + _MULTIPART_OVERHEAD,
    "/transcribe": MAX_AUDIO_SIZE + _MULTIPART_OVERHEAD,
    # base64 reference (4/3 of the audio) plus up to 200 items of text.
    "/generate/batch": (MAX_AUDIO_SIZE * 4) // 3 + 8 * 1024 * 1024,
}
_DEFAULT_BODY_LIMIT = 2 * 1024 * 1024

# Cancelled generations answer with this status and {"detail": "cancelled"}.
CANCELLED_STATUS = 499

INTERNAL_ERROR_DETAIL = "Internal server error"
OUT_OF_MEMORY_DETAIL = (
    "Not enough memory to finish. Try shorter text, the 0.6B model, "
    "or close other apps and try again."
)

SUPPORTED_FORMATS = ("wav", "mp3")
SUPPORTED_SAMPLE_RATES = (8000, 16000, 22050, 24000, 44100, 48000)
SUPPORTED_BIT_DEPTHS = (16, 24, 32)
SUPPORTED_BATCH_MODES = ("custom-voice", "voice-clone", "voice-design")

# Batch ZIP entry names
MAX_OUTPUT_STEM_LENGTH = 120
_UNSAFE_FILENAME_CHARS = re.compile(r'[\x00-\x1f\x7f/\\:*?"<>|]')
_WINDOWS_RESERVED_STEMS = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)
_AUDIO_EXTENSIONS = (".wav", ".mp3")


# ============================================================================
# Pydantic Models
# ============================================================================

class HealthResponse(BaseModel):
    status: str
    version: str


class ModelStatusResponse(BaseModel):
    loaded: bool
    model_id: Optional[str]
    device: Optional[str]
    memory: dict


class LoadModelRequest(BaseModel):
    model_id: str = "0.6b"


class CustomVoiceRequest(BaseModel):
    text: str
    speaker: str = "serena"
    instruction: str = ""
    language: str = "english"
    format: str = "wav"
    mp3_bitrate: int = 192
    stable_lead_in: bool = True
    seed: Optional[int] = None
    sample_rate: Optional[int] = None
    bit_depth: int = 16


class VoiceDesignRequest(BaseModel):
    text: str
    voice_description: str
    language: str = "english"
    format: str = "wav"
    mp3_bitrate: int = 192
    stable_lead_in: bool = True
    seed: Optional[int] = None
    sample_rate: Optional[int] = None
    bit_depth: int = 16


class BatchItem(BaseModel):
    text: str
    output_filename: str


class BatchRequest(BaseModel):
    mode: str
    language: str = "english"
    format: str = "wav"
    mp3_bitrate: int = 192
    seed: Optional[int] = None
    sample_rate: Optional[int] = None
    bit_depth: int = 16
    speaker: str = "serena"
    instruction: str = ""
    voice_description: str = ""
    stable_lead_in: bool = True
    reference_text: str = ""
    reference_audio_base64: Optional[str] = None
    x_vector_only_mode: bool = False
    items: List[BatchItem]


class CancelRequest(BaseModel):
    generation_id: Optional[str] = None


class StartupStatusResponse(BaseModel):
    phase: str
    message: str
    progress: int


class DownloadProgressResponse(BaseModel):
    status: str
    file_name: str
    bytes_downloaded: int
    bytes_total: int
    speed_mbps: float
    eta: float
    # Contract C5 aliases (0 when unknown)
    downloaded_bytes: int = 0
    total_bytes: int = 0


class BatchProgressResponse(BaseModel):
    total: int
    completed: int
    current_item: str
    status: str


class SystemInfoResponse(BaseModel):
    python_version: str
    torch_version: str
    device: str
    device_name: str
    memory_total_gb: float
    memory_available_gb: float
    cache_dir: str
    model_memory_requirements: dict[str, int]
    supported_mp3_bitrates: list[int]


class LogEntryResponse(BaseModel):
    level: str
    message: str
    timestamp: str


class SpeakerInfoResponse(BaseModel):
    name: str
    description: str
    native_language: str
    personality: str
    gender: str


class WhisperStatusResponse(BaseModel):
    loaded: bool
    model_size: Optional[str]
    device: str


class WhisperModelInfoResponse(BaseModel):
    size: str
    parameters: str
    download_size_mb: int


class LoadWhisperRequest(BaseModel):
    model_size: str = "base"


class TranscriptionResponse(BaseModel):
    text: str
    language: str
    confidence: float
    duration_seconds: float


VALID_TRANSCRIPTION_TASKS = ("transcribe", "translate")


class TranslateTextRequest(BaseModel):
    text: str
    target_language: str
    source_language: str = "auto"


class TranslateTextResponse(BaseModel):
    text: str
    source_language: str
    target_language: str


class TranslationStatusResponse(BaseModel):
    loaded: bool
    model_key: Optional[str]
    model_id: Optional[str]
    device: str


class TranslationModelInfoResponse(BaseModel):
    key: str
    label: str
    model_id: str
    parameters: str
    download_size_mb: int


class LoadTranslationRequest(BaseModel):
    model_key: str = DEFAULT_TRANSLATION_MODEL_KEY


# ============================================================================
# Startup State
# ============================================================================

class StartupState:
    """Track server startup state."""

    def __init__(self):
        self.phase = "initializing"
        self.message = "Starting Python environment..."
        self.progress = 0

    def set_phase(self, phase: str, message: str, progress: int):
        self.phase = phase
        self.message = message
        self.progress = progress
        logger.info(f"Startup: {phase} - {message} ({progress}%)")


_startup_state = StartupState()


def get_startup_state() -> StartupState:
    return _startup_state


class BatchProgressState:
    """Track the progress of the currently running batch job."""

    def __init__(self):
        import threading

        self._lock = threading.Lock()
        self.total = 0
        self.completed = 0
        self.current_item = ""
        self.status = "idle"

    def start(self, total: int) -> None:
        with self._lock:
            self.total = total
            self.completed = 0
            self.current_item = ""
            self.status = "running"

    def set_current_item(self, item: str) -> None:
        with self._lock:
            self.current_item = item

    def increment_completed(self) -> None:
        with self._lock:
            self.completed += 1

    def set_status(self, status: str) -> None:
        with self._lock:
            self.status = status

    def snapshot(self) -> BatchProgressResponse:
        with self._lock:
            return BatchProgressResponse(
                total=self.total,
                completed=self.completed,
                current_item=self.current_item,
                status=self.status,
            )


_batch_progress = BatchProgressState()


# ============================================================================
# The model gate (contract C4): one generation / batch / model load / unload /
# transcription / translation at a time, across all three model families, so
# two heavy jobs never share the GPU or RAM. A conflicting request gets 409.
# ============================================================================

_gate = ModelGate(
    "models",
    busy_messages={
        "generation": "A generation is already running. Wait for it to finish or cancel it.",
        "batch": "A batch is running. Wait for it to finish or cancel it first.",
        "load": "A model is loading. Try again when it has finished.",
        "unload": "A model is being unloaded. Try again in a moment.",
        "transcription": "A transcription is running. Try again when it has finished.",
        "translation": "A translation is running. Try again when it has finished.",
    },
)


def get_gate() -> ModelGate:
    return _gate


def _busy(exc: OperationBusy) -> HTTPException:
    return HTTPException(status_code=409, detail=exc.detail)


def _cancelled_response() -> JSONResponse:
    return JSONResponse(status_code=CANCELLED_STATUS, content={"detail": "cancelled"})


def _is_out_of_memory(exc: BaseException) -> bool:
    oom_type = getattr(torch, "OutOfMemoryError", None)
    if isinstance(oom_type, type) and isinstance(exc, oom_type):
        return True
    if isinstance(exc, MemoryError):
        return True
    return "out of memory" in str(exc).lower()


def log_failure(what: str, exc: BaseException) -> None:
    """Log a failure with its stack but, in release, without the exception text.

    Exception messages can quote user input (a tokenizer or language error
    repeating the text), and /logs and the Debug console must never show user
    content. The frames (file, line, code) are kept for debugging; dev builds
    also keep the message.
    """
    import traceback

    if _is_dev:
        logger.error("%s failed", what, exc_info=(type(exc), exc, exc.__traceback__))
        return
    frames = "".join(traceback.format_tb(exc.__traceback__)).rstrip()
    cause = exc.__cause__ or exc.__context__
    chain = f" (caused by {type(cause).__name__})" if cause is not None else ""
    logger.error("%s failed: %s%s\nTraceback (most recent call last):\n%s",
                 what, type(exc).__name__, chain, frames)


def _first_line(message: str, limit: int = 200) -> str:
    lines = str(message).strip().splitlines()
    return (lines[0] if lines else "").strip()[:limit]


def _map_error(exc: BaseException, what: str) -> HTTPException:
    """One mapping from internal errors to HTTP statuses for every route.

    400: the request cannot work as sent (bad audio, wrong model for the mode,
         invalid option); the detail says why.
    413: uploaded audio too long; 503: out of memory or a model that cannot be
    downloaded now; 500: anything else, with a generic detail. Internal
    exception text is only ever logged, never returned, for 500s.
    """
    if isinstance(exc, HTTPException):
        return exc
    if isinstance(exc, AudioDurationError):
        return HTTPException(status_code=413 if exc.too_long else 400, detail=str(exc))
    if isinstance(exc, AudioDecodeError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, (ModelCompatibilityError, ModelNotLoadedError)):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, ModelUnavailableError):
        return HTTPException(status_code=503, detail=str(exc))
    if isinstance(exc, ModelRegistryError):  # integrity / rejected config
        return HTTPException(status_code=500, detail=str(exc))
    if _is_out_of_memory(exc):
        logger.error("%s failed: out of memory", what)
        return HTTPException(status_code=503, detail=OUT_OF_MEMORY_DETAIL)
    if isinstance(exc, ValueError):
        # Raised by the model call or option validation (unknown speaker or
        # language); qwen_tts messages are multi-line, keep the first line.
        logger.warning("%s rejected: %s", what, type(exc).__name__)
        return HTTPException(status_code=400, detail=_first_line(str(exc)) or "Invalid request")
    log_failure(what, exc)
    return HTTPException(status_code=500, detail=INTERNAL_ERROR_DETAIL)


def validate_audio_format_options(sample_rate: Optional[int], bit_depth: int) -> None:
    if sample_rate is not None and sample_rate not in SUPPORTED_SAMPLE_RATES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Unsupported sample_rate: {sample_rate}. "
                f"Allowed values: {list(SUPPORTED_SAMPLE_RATES)}"
            ),
        )
    if bit_depth not in SUPPORTED_BIT_DEPTHS:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Unsupported bit_depth: {bit_depth}. "
                f"Allowed values: {list(SUPPORTED_BIT_DEPTHS)}"
            ),
        )


def validate_model_supports_mode(model_id: str, mode: str) -> None:
    supported = MODEL_CAPABILITIES.get(model_id, ())
    if mode not in supported:
        raise HTTPException(
            status_code=400,
            detail=f"Loaded model '{model_id}' does not support mode '{mode}'",
        )


def _require_loaded_for(model, mode: str) -> None:
    """400 unless a model that supports ``mode`` is loaded.

    Call it only while holding the gate: during a model switch the old model
    is unloaded before the new one finishes loading, and a request checked
    outside the gate in that window would get "Model not loaded" instead of
    the 409 for a running load (contract C4).
    """
    if not model.is_loaded:
        raise HTTPException(status_code=400, detail="Model not loaded")
    validate_model_supports_mode(model.model_id, mode)


def _check_text(text: str, *, label: str = "Text", limit: int = MAX_TEXT_LENGTH) -> None:
    if not text or not text.strip():
        raise HTTPException(status_code=400, detail=f"{label} cannot be empty")
    if len(text) > limit:
        raise HTTPException(
            status_code=422,
            detail=f"{label} exceeds maximum length of {limit} characters",
        )


def _check_optional_text(text: str, *, label: str, limit: int) -> None:
    if text and len(text) > limit:
        raise HTTPException(
            status_code=422,
            detail=f"{label} exceeds maximum length of {limit} characters",
        )


def _normalize_output(fmt: str, bitrate: int) -> tuple[str, int]:
    fmt = fmt if fmt in SUPPORTED_FORMATS else "wav"
    bitrate = bitrate if bitrate in SUPPORTED_MP3_BITRATES else 192
    return fmt, bitrate


def reclaim_device_memory(model) -> None:
    """Best-effort device cache reclaim after a generation or batch item.

    The MPS caching allocator otherwise keeps the KV-cache blocks of the last
    take (gigabytes for long text) until the model is unloaded. Every step is
    guarded: a cleanup failure must never fail a request that has otherwise
    succeeded.
    """
    device = getattr(getattr(model, "config", None), "device", None)
    if not device:
        return
    try:
        clear_cache(device)
    except Exception as e:  # pragma: no cover - never fail a request on cleanup
        logger.debug("Could not reclaim device memory: %s", e)


# ----------------------------------------------------------------------------
# Batch output names
# ----------------------------------------------------------------------------

def sanitize_output_filename(name: str, fallback: str) -> str:
    """Make one ZIP entry name safe on macOS, Windows and Linux.

    Unicode letters and digits are kept (第一章, Résumé). Only characters that
    are unsafe in paths are replaced: both slashes, ':', '*', '?', '"', '<',
    '>', '|' and control characters. Leading dots and trailing dots/spaces are
    stripped and Windows reserved names (CON, COM1, ...) are prefixed.
    """
    candidate = unicodedata.normalize("NFC", name or "").strip()
    # Drop any directory part, whichever separator it uses.
    candidate = re.split(r"[/\\]", candidate)[-1]
    candidate = _UNSAFE_FILENAME_CHARS.sub("_", candidate)
    candidate = candidate.lstrip(". ").rstrip(". ")
    # Nothing recognisable left (empty, or only punctuation): use item_N.
    if not any(ch.isalnum() for ch in candidate):
        return fallback
    stem = candidate.split(".", 1)[0]
    if stem.upper() in _WINDOWS_RESERVED_STEMS:
        candidate = "_" + candidate
    return candidate


def ensure_extension(filename: str, fmt: str) -> str:
    """Give ``filename`` the extension of ``fmt``, replacing a .wav/.mp3 one."""
    ext = ".mp3" if fmt == "mp3" else ".wav"
    stem = filename
    lowered = filename.lower()
    for known in _AUDIO_EXTENSIONS:
        if lowered.endswith(known) and len(filename) > len(known):
            stem = filename[: -len(known)]
            break
    stem = stem[:MAX_OUTPUT_STEM_LENGTH].rstrip(". ") or "item"
    return f"{stem}{ext}"


def unique_output_name(filename: str, used: set[str]) -> str:
    """De-duplicate case-insensitively (APFS and NTFS ignore case): 'a (2).wav'."""
    stem, dot, ext = filename.rpartition(".")
    if not dot:
        stem, ext = filename, ""
    candidate = filename
    counter = 2
    while candidate.casefold() in used:
        candidate = f"{stem} ({counter}).{ext}" if ext else f"{stem} ({counter})"
        counter += 1
    used.add(candidate.casefold())
    return candidate


def build_output_names(items: List[BatchItem], fmt: str) -> list[str]:
    used: set[str] = set()
    names = []
    for index, item in enumerate(items, start=1):
        safe = sanitize_output_filename(item.output_filename, f"item_{index}")
        names.append(unique_output_name(ensure_extension(safe, fmt), used))
    return names


def decode_reference_audio(data: Optional[str]) -> bytes:
    if not data:
        raise HTTPException(
            status_code=400,
            detail="reference_audio_base64 is required for voice-clone batch mode",
        )
    # Reject before decoding: base64 is 4/3 of the audio size.
    if len(data) > (MAX_AUDIO_SIZE * 4) // 3 + 4:
        raise HTTPException(status_code=413, detail=_audio_too_large_detail("Reference audio"))
    try:
        decoded = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError) as e:
        raise HTTPException(status_code=400, detail="Invalid reference_audio_base64: not valid base64") from e
    if len(decoded) > MAX_AUDIO_SIZE:
        raise HTTPException(status_code=413, detail=_audio_too_large_detail("Reference audio"))
    return decoded


def _audio_too_large_detail(label: str) -> str:
    return f"{label} exceeds the maximum size of {MAX_AUDIO_SIZE // (1024 * 1024)} MB"


async def read_upload_limited(upload: UploadFile, label: str) -> bytes:
    """Read an upload in chunks, stopping with 413 as soon as it is too big."""
    size = getattr(upload, "size", None)
    if size is not None and size > MAX_AUDIO_SIZE:
        raise HTTPException(status_code=413, detail=_audio_too_large_detail(label))
    chunks = []
    total = 0
    while True:
        chunk = await upload.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_AUDIO_SIZE:
            raise HTTPException(status_code=413, detail=_audio_too_large_detail(label))
        chunks.append(chunk)
    return b"".join(chunks)


# ============================================================================
# FastAPI App
# ============================================================================

def _unload_everything() -> None:
    model = get_model()
    if model.is_loaded:
        model.unload()
    whisper = get_whisper_model()
    if whisper.is_loaded:
        whisper.unload()
    translator = get_local_translator()
    if translator.is_loaded:
        translator.unload()


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Handle startup and shutdown."""
    state = get_startup_state()
    state.set_phase("starting-server", "FastAPI server starting...", 10)

    logger.info("TTS Server starting...")
    state.set_phase("checking-models", "Server ready, waiting for model load", 20)

    yield

    # Cleanup on shutdown
    logger.info("TTS Server shutting down...")
    _gate.cancel_all()
    try:
        _unload_everything()
    except Exception:  # pragma: no cover - best effort at exit
        logger.warning("Model cleanup at shutdown failed")


def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes")


_is_dev = _env_flag("TTS_SERVER_DEV")
_access_token = os.environ.get("TTS_ACCESS_TOKEN", "").strip()
_access_token_bytes = _access_token.encode("utf-8")
_auth_enabled = bool(_access_token)

if not _auth_enabled and not _is_dev:
    raise RuntimeError("Missing TTS_ACCESS_TOKEN. Refusing to start without API authentication.")


def resolve_bind_host() -> str:
    """127.0.0.1 always, except in dev where TTS_HOST/TTS_SERVER_HOST may override.

    A release sidecar must never listen beyond loopback, whatever environment
    it inherited (launchctl setenv, a LaunchAgent, a shell).
    """
    if not _is_dev:
        return "127.0.0.1"
    return (
        os.environ.get("TTS_HOST", "").strip()
        or os.environ.get("TTS_SERVER_HOST", "").strip()
        or "127.0.0.1"
    )


app = FastAPI(
    title="PrivateVoice Server",
    description="Local text-to-speech server powered by Qwen3-TTS",
    version=__version__,
    lifespan=lifespan,
    docs_url="/docs" if _is_dev else None,
    redoc_url="/redoc" if _is_dev else None,
    openapi_url="/openapi.json" if _is_dev else None,
)

_allowed_origins = [
    "tauri://localhost",
    "https://tauri.localhost",
    "http://tauri.localhost",
    "http://localhost",
    "http://127.0.0.1",
]
if _is_dev:
    _allowed_origins.extend([
        "http://localhost:1420",
        "http://127.0.0.1:1420",
    ])


@app.exception_handler(RequestValidationError)
async def _validation_error(request: Request, exc: RequestValidationError):
    """Return a readable string ``detail`` (the frontend displays it as is)."""
    errors = exc.errors()
    if errors:
        first = errors[0]
        where = ".".join(str(p) for p in first.get("loc", ()) if p not in ("body", "query", "form"))
        message = first.get("msg", "Invalid request")
        detail = f"{where}: {message}" if where else message
    else:
        detail = "Invalid request"
    return JSONResponse(status_code=422, content={"detail": detail})


class BodySizeLimitMiddleware:
    """Refuse oversized request bodies with 413 while they stream in.

    Checks Content-Length up front, and counts bytes for chunked bodies, so a
    huge upload is never buffered or parsed in full.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("method") in ("GET", "HEAD", "OPTIONS"):
            await self.app(scope, receive, send)
            return
        limit = _UPLOAD_BODY_LIMITS.get(scope.get("path", ""), _DEFAULT_BODY_LIMIT)
        for key, value in scope.get("headers", ()):
            if key == b"content-length":
                try:
                    declared = int(value)
                except ValueError:
                    declared = -1
                if declared > limit:
                    await self._reject(send, limit)
                    return
                break

        received = 0
        response_started = False
        rejected = False

        async def limited_receive():
            # FastAPI turns exceptions raised while reading the body into a
            # 400, so answer 413 here and tell the app the client went away.
            nonlocal received, rejected
            if rejected:
                return {"type": "http.disconnect"}
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    rejected = True
                    if not response_started:
                        await self._reject(send, limit)
                    return {"type": "http.disconnect"}
            return message

        async def tracking_send(message):
            nonlocal response_started
            if rejected:
                return  # the 413 has been sent; drop the app's own response
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        await self.app(scope, limited_receive, tracking_send)

    @staticmethod
    async def _reject(send, limit: int) -> None:
        body = (
            b'{"detail":"Request is too large. The limit is '
            + str(limit // (1024 * 1024)).encode()
            + b' MB."}'
        )
        await send({
            "type": "http.response.start",
            "status": 413,
            "headers": [(b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode())],
        })
        await send({"type": "http.response.body", "body": body})


@app.middleware("http")
async def validate_api_key(request: Request, call_next):
    if not _auth_enabled:
        return await call_next(request)

    # CORS preflight (OPTIONS) never carries custom headers — let it
    # through so the CORSMiddleware can respond with the proper
    # Access-Control-Allow-* headers.
    if request.method == "OPTIONS":
        return await call_next(request)

    # Compare raw bytes: a non-ASCII header used to make compare_digest raise
    # TypeError (an unauthenticated 500 instead of 401).
    provided = b""
    for key, value in request.scope.get("headers", ()):
        if key == b"x-api-key":
            provided = value
            break
    if not provided or not hmac.compare_digest(provided, _access_token_bytes):
        return JSONResponse(status_code=401, content={"detail": "Unauthorized"})

    return await call_next(request)


# Outermost first: the size limit runs before auth parses anything, and CORS
# wraps everything so even 401/413 responses carry CORS headers.
app.add_middleware(BodySizeLimitMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "X-API-Key", "X-Generation-Id"],
)


# ============================================================================
# Health & Status Endpoints
# ============================================================================

@app.get("/health", response_model=HealthResponse)
async def health_check():
    """Check server health."""
    return HealthResponse(status="ok", version=__version__)


@app.get("/startup-status", response_model=StartupStatusResponse)
async def startup_status():
    """Get current startup phase and progress."""
    state = get_startup_state()
    return StartupStatusResponse(
        phase=state.phase,
        message=state.message,
        progress=state.progress,
    )


@app.get("/download-progress", response_model=DownloadProgressResponse)
async def download_progress():
    """Get current model download progress."""
    tracker = get_download_tracker()
    progress = tracker.get_progress()
    return DownloadProgressResponse(
        status=progress.status,
        file_name=progress.file_name,
        bytes_downloaded=progress.bytes_downloaded,
        bytes_total=progress.bytes_total,
        speed_mbps=progress.speed_mbps,
        eta=progress.eta,
        downloaded_bytes=max(0, int(progress.bytes_downloaded or 0)),
        total_bytes=max(0, int(progress.bytes_total or 0)),
    )


@app.get("/model-status", response_model=ModelStatusResponse)
async def model_status():
    """Get current model status."""
    model = get_model()
    config = get_device_config()

    return ModelStatusResponse(
        loaded=model.is_loaded,
        model_id=model.model_id if model.is_loaded else None,
        device=config.device if model.is_loaded else None,
        memory=get_memory_info(),
    )


# ============================================================================
# Debug & System Info Endpoints
# ============================================================================

@app.get("/system-info", response_model=SystemInfoResponse)
async def system_info():
    """Get system information for debugging."""
    config = get_device_config()
    memory = get_memory_info()

    # Get device name
    device_name = "Unknown"
    if config.device == "mps":
        device_name = "Apple Silicon (MPS)"
    elif config.device == "cuda":
        device_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "CUDA"
    elif config.device == "cpu":
        device_name = platform.processor() or "CPU"

    # Get HuggingFace cache directory
    cache_dir = os.environ.get(
        "HF_HOME",
        os.path.join(os.path.expanduser("~"), ".cache", "huggingface")
    )

    return SystemInfoResponse(
        python_version=platform.python_version(),
        torch_version=torch.__version__,
        device=config.device,
        device_name=device_name,
        memory_total_gb=memory.get("total_gb", 0),
        memory_available_gb=memory.get("available_gb", 0),
        cache_dir=cache_dir,
        model_memory_requirements=MODEL_MEMORY_REQUIREMENTS,
        supported_mp3_bitrates=SUPPORTED_MP3_BITRATES,
    )


@app.get("/logs", response_model=List[LogEntryResponse])
async def get_logs(count: int = 100, level: Optional[str] = None):
    """Get recent log entries.

    The server never logs user text, voice descriptions, transcripts,
    translations or output file names: only lengths, ids and settings.
    """
    buffer = get_log_buffer()
    entries = buffer.get_recent(count=count, level_filter=level)
    return [
        LogEntryResponse(
            level=e.level,
            message=e.message,
            timestamp=e.timestamp,
        )
        for e in entries
    ]


# ============================================================================
# Speaker & Voice Info Endpoints
# ============================================================================

@app.get("/speakers")
async def list_speakers():
    """List available preset speakers (simple list)."""
    return {"speakers": PRESET_SPEAKERS}


@app.get("/speakers-info", response_model=List[SpeakerInfoResponse])
async def speakers_info():
    """Get detailed information about all preset speakers."""
    return get_speakers_dict()


@app.get("/languages")
async def list_languages():
    """List supported languages for TTS generation."""
    return {"languages": SUPPORTED_LANGUAGES}


# ============================================================================
# Model Management Endpoints
# ============================================================================

@app.get("/memory-check/{model_id}")
async def memory_check(model_id: str):
    """Check if the system has enough memory for a given model.

    Returns required RAM, available RAM, and a warning if insufficient.
    """
    if model_id not in MODEL_IDS:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown model ID: {model_id}. "
            f"Available: {list(MODEL_IDS.keys())}",
        )
    return check_memory_for_model(model_id)


@app.post("/load-model")
async def load_model(request: LoadModelRequest):
    """Load or switch the TTS model.

    Download, verification and loading run in a worker thread so the event
    loop keeps serving /download-progress polling. A second request for the
    model that is already loading waits for that load instead of failing; any
    other overlap gets 409.
    """
    if request.model_id not in MODEL_IDS:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown model ID: {request.model_id}. "
            f"Available: {list(MODEL_IDS.keys())}",
        )

    model = get_model()
    state = get_startup_state()

    try:
        op = _gate.acquire("load", f"loading {request.model_id}", target=f"tts:{request.model_id}")
    except OperationBusy as busy:
        current = busy.current
        if current.kind == "load" and current.target == f"tts:{request.model_id}":
            # Coalesce a duplicate load of the same model (two auto-load paths).
            try:
                await asyncio.wrap_future(current.result)
            except Exception as exc:
                raise _map_error(exc, "Model load") from None
            return {"status": "loaded", "model_id": request.model_id}
        raise _busy(busy) from None

    if model.is_loaded and model.model_id == request.model_id:
        _gate.release(op)
        op.result.set_result(None)
        state.set_phase("ready", "Model loaded and ready", 100)
        return {"status": "loaded", "model_id": request.model_id}

    def on_download_start() -> None:
        state.set_phase("downloading-model", f"Downloading {request.model_id} model...", 40)

    def work(_op: Operation) -> None:
        model.load(request.model_id, on_download_start=on_download_start)

    try:
        state.set_phase("downloading-model", f"Loading {request.model_id} model...", 40)
        await _gate.run(op, work)
        state.set_phase("ready", "Model loaded and ready", 100)
        return {"status": "loaded", "model_id": request.model_id}
    except Exception as exc:
        error = _map_error(exc, "Model load")
        if model.is_loaded:
            # The old model was kept (resolve fails before unloading).
            state.set_phase("ready", "Model load failed; previous model still loaded", 100)
        else:
            state.set_phase("error", "Model load failed", 0)
        raise error from None


@app.post("/unload-model")
async def unload_model():
    """Unload the current model to free memory."""
    model = get_model()
    state = get_startup_state()

    try:
        await _gate.run_exclusive("unload", "unloading the model", lambda _op: model.unload())
    except OperationBusy as busy:
        raise _busy(busy) from None
    state.set_phase("checking-models", "Model unloaded, ready to load", 20)
    return {"status": "unloaded"}


# ============================================================================
# Generation Endpoints
# ============================================================================

def _generation_id(request: Request) -> Optional[str]:
    value = (request.headers.get("X-Generation-Id") or "").strip()
    return value[:128] or None


async def _run_generation(
    http_request: Request,
    mode: str,
    description: str,
    work: Callable[[Operation], Any],
    what: str,
):
    """Run one generation under the gate; map cancel, busy and errors.

    The loaded-model and mode checks run inside the gate, so a request that
    arrives while a model is loading gets 409, not "Model not loaded".
    """
    model = get_model()

    def guarded(op: Operation):
        _require_loaded_for(model, mode)
        try:
            return work(op)
        finally:
            reclaim_device_memory(model)

    try:
        audio_bytes, media_type = await _gate.run_exclusive(
            "generation", description, guarded, op_id=_generation_id(http_request)
        )
    except OperationBusy as busy:
        raise _busy(busy) from None
    except OperationCancelled:
        logger.info("%s cancelled", what)
        return _cancelled_response()
    except Exception as exc:
        raise _map_error(exc, what) from None
    return Response(content=audio_bytes, media_type=media_type)


@app.post("/generate/custom-voice")
async def generate_custom_voice(request: CustomVoiceRequest, http_request: Request):
    """Generate speech using a preset speaker voice."""
    model = get_model()
    _check_text(request.text)
    _check_optional_text(request.instruction, label="Instruction", limit=MAX_INSTRUCTION_LENGTH)
    fmt, bitrate = _normalize_output(request.format, request.mp3_bitrate)
    validate_audio_format_options(request.sample_rate, request.bit_depth)


    def work(op: Operation):
        logger.info(
            "Generating custom voice: speaker=%s, lang=%s, fmt=%s, chars=%d, instruction_chars=%d",
            request.speaker, request.language, fmt, len(request.text), len(request.instruction or ""),
        )
        return model.generate_custom_voice(
            text=request.text,
            speaker=request.speaker,
            instruction=request.instruction,
            language=request.language,
            output_format=fmt,
            mp3_bitrate=bitrate,
            stable_lead_in=request.stable_lead_in,
            seed=request.seed,
            sample_rate=request.sample_rate if fmt == "wav" else None,
            bit_depth=request.bit_depth,
            cancel_event=op.cancel_event,
        )

    return await _run_generation(http_request, "custom-voice", "generating speech", work,
                                 "Custom voice generation")


@app.post("/generate/voice-clone")
async def generate_voice_clone(
    http_request: Request,
    text: str = Form(...),
    reference_text: str = Form(""),
    reference_audio: UploadFile = File(...),
    x_vector_only_mode: bool = Form(False),
    language: str = Form("english"),
    format: str = Form("wav"),
    mp3_bitrate: int = Form(192),
    seed: Optional[int] = Form(None),
    sample_rate: Optional[int] = Form(None),
    bit_depth: int = Form(16),
):
    """Generate speech by cloning a reference voice."""
    model = get_model()
    _check_text(text)
    _check_optional_text(reference_text, label="Reference text", limit=MAX_REFERENCE_TEXT_LENGTH)
    fmt, bitrate = _normalize_output(format, mp3_bitrate)
    validate_audio_format_options(sample_rate, bit_depth)
    if not x_vector_only_mode and not reference_text.strip():
        raise HTTPException(
            status_code=400,
            detail="Reference text is required unless low-quality mode is enabled.",
        )

    audio_data = await read_upload_limited(reference_audio, "Reference audio")


    def work(op: Operation):
        logger.info(
            "Generating voice clone: lang=%s, fmt=%s, chars=%d, reference_bytes=%d, x_vector_only=%s",
            language, fmt, len(text), len(audio_data), bool(x_vector_only_mode),
        )
        return model.generate_voice_clone(
            text=text,
            reference_audio=audio_data,
            reference_text=reference_text,
            language=language,
            x_vector_only_mode=bool(x_vector_only_mode),
            output_format=fmt,
            mp3_bitrate=bitrate,
            seed=seed,
            sample_rate=sample_rate if fmt == "wav" else None,
            bit_depth=bit_depth,
            cancel_event=op.cancel_event,
        )

    return await _run_generation(http_request, "voice-clone", "generating speech", work,
                                 "Voice clone generation")


@app.post("/generate/voice-design")
async def generate_voice_design(request: VoiceDesignRequest, http_request: Request):
    """Generate speech with a novel voice from description."""
    model = get_model()
    _check_text(request.text)
    _check_text(request.voice_description, label="Voice description", limit=MAX_VOICE_DESCRIPTION_LENGTH)
    fmt, bitrate = _normalize_output(request.format, request.mp3_bitrate)
    validate_audio_format_options(request.sample_rate, request.bit_depth)


    def work(op: Operation):
        logger.info(
            "Generating voice design: lang=%s, fmt=%s, chars=%d, description_chars=%d",
            request.language, fmt, len(request.text), len(request.voice_description),
        )
        return model.generate_voice_design(
            text=request.text,
            voice_description=request.voice_description,
            language=request.language,
            output_format=fmt,
            mp3_bitrate=bitrate,
            stable_lead_in=request.stable_lead_in,
            seed=request.seed,
            sample_rate=request.sample_rate if fmt == "wav" else None,
            bit_depth=request.bit_depth,
            cancel_event=op.cancel_event,
        )

    return await _run_generation(http_request, "voice-design", "generating speech", work,
                                 "Voice design generation")


class _BatchItemFailed(Exception):
    def __init__(self, index: int, total: int, name: str, cause: BaseException):
        super().__init__(f"item {index} of {total}")
        self.index = index
        self.total = total
        self.name = name  # returned to the user, never logged
        self.cause = cause


def _iter_file(handle, chunk_size: int = 1024 * 1024) -> Iterator[bytes]:
    try:
        handle.seek(0)
        while True:
            chunk = handle.read(chunk_size)
            if not chunk:
                break
            yield chunk
    finally:
        handle.close()


@app.post("/generate/batch")
async def generate_batch(request: BatchRequest, http_request: Request):
    """Generate a batch of outputs with shared voice configuration.

    The batch holds the model gate from its first item to its last, so loads,
    unloads and other generations get 409 meanwhile. Cancel stops the current
    item at its next generation step; nothing is returned for a cancelled batch.
    """
    model = get_model()

    mode = (request.mode or "").strip().lower()
    if mode not in SUPPORTED_BATCH_MODES:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported mode: {request.mode}. Allowed values: {list(SUPPORTED_BATCH_MODES)}",
        )

    if not request.items:
        raise HTTPException(status_code=400, detail="Batch items cannot be empty")
    if len(request.items) > MAX_BATCH_ITEMS:
        raise HTTPException(
            status_code=422,
            detail=f"A batch can have at most {MAX_BATCH_ITEMS} items; this one has {len(request.items)}.",
        )

    fmt, bitrate = _normalize_output(request.format, request.mp3_bitrate)
    validate_audio_format_options(request.sample_rate, request.bit_depth)

    total_chars = 0
    for index, item in enumerate(request.items, start=1):
        if not item.text or not item.text.strip():
            raise HTTPException(status_code=400, detail=f"Batch item {index} has empty text")
        if len(item.text) > MAX_TEXT_LENGTH:
            raise HTTPException(
                status_code=422,
                detail=f"Batch item {index} exceeds maximum length of {MAX_TEXT_LENGTH} characters",
            )
        total_chars += len(item.text)
    if total_chars > MAX_BATCH_TOTAL_CHARS:
        raise HTTPException(
            status_code=422,
            detail=f"The batch has {total_chars} characters in total; the limit is {MAX_BATCH_TOTAL_CHARS}.",
        )

    _check_optional_text(request.instruction, label="Instruction", limit=MAX_INSTRUCTION_LENGTH)
    _check_optional_text(request.voice_description, label="Voice description", limit=MAX_VOICE_DESCRIPTION_LENGTH)
    _check_optional_text(request.reference_text, label="Reference text", limit=MAX_REFERENCE_TEXT_LENGTH)
    if mode == "voice-design" and not request.voice_description.strip():
        raise HTTPException(status_code=400, detail="voice_description is required for voice-design mode")

    reference_audio_data: Optional[bytes] = None
    if mode == "voice-clone":
        reference_audio_data = decode_reference_audio(request.reference_audio_base64)
        if not request.x_vector_only_mode and not request.reference_text.strip():
            raise HTTPException(
                status_code=400,
                detail="reference_text is required unless x_vector_only_mode is enabled",
            )

    output_names = build_output_names(request.items, fmt)
    total = len(request.items)

    try:
        op = _gate.acquire("batch", f"a batch of {total} items", op_id=_generation_id(http_request))
    except OperationBusy as busy:
        raise _busy(busy) from None
    # Checked under the gate (see _require_loaded_for).
    try:
        _require_loaded_for(model, mode)
    except HTTPException:
        _gate.release(op)
        op.result.set_result(None)
        raise

    _batch_progress.start(total)
    logger.info("Starting batch generation: mode=%s, items=%d, fmt=%s, chars=%d",
                mode, total, fmt, total_chars)

    def run_batch(op: Operation):
        # Spills to an anonymous temp file (unlinked at creation) above 64 MB.
        spool = tempfile.SpooledTemporaryFile(max_size=64 * 1024 * 1024)
        try:
            with zipfile.ZipFile(spool, mode="w", compression=zipfile.ZIP_DEFLATED) as archive:
                for index, (item, output_filename) in enumerate(zip(request.items, output_names), start=1):
                    op.check_cancelled()
                    _batch_progress.set_current_item(output_filename)
                    try:
                        if mode == "custom-voice":
                            audio_bytes, _ = model.generate_custom_voice(
                                text=item.text,
                                speaker=request.speaker,
                                instruction=request.instruction,
                                language=request.language,
                                output_format=fmt,
                                mp3_bitrate=bitrate,
                                stable_lead_in=request.stable_lead_in,
                                seed=request.seed,
                                sample_rate=request.sample_rate if fmt == "wav" else None,
                                bit_depth=request.bit_depth,
                                cancel_event=op.cancel_event,
                            )
                        elif mode == "voice-design":
                            audio_bytes, _ = model.generate_voice_design(
                                text=item.text,
                                voice_description=request.voice_description,
                                language=request.language,
                                output_format=fmt,
                                mp3_bitrate=bitrate,
                                stable_lead_in=request.stable_lead_in,
                                seed=request.seed,
                                sample_rate=request.sample_rate if fmt == "wav" else None,
                                bit_depth=request.bit_depth,
                                cancel_event=op.cancel_event,
                            )
                        else:
                            audio_bytes, _ = model.generate_voice_clone(
                                text=item.text,
                                reference_audio=reference_audio_data,
                                reference_text=request.reference_text,
                                language=request.language,
                                x_vector_only_mode=request.x_vector_only_mode,
                                output_format=fmt,
                                mp3_bitrate=bitrate,
                                seed=request.seed,
                                sample_rate=request.sample_rate if fmt == "wav" else None,
                                bit_depth=request.bit_depth,
                                cancel_event=op.cancel_event,
                            )
                    except OperationCancelled:
                        raise
                    except Exception as exc:
                        raise _BatchItemFailed(index, total, output_filename, exc) from exc
                    finally:
                        reclaim_device_memory(model)

                    op.check_cancelled()
                    archive.writestr(output_filename, audio_bytes)
                    _batch_progress.increment_completed()
        except BaseException:
            spool.close()
            raise
        return spool

    try:
        spool = await _gate.run(op, run_batch)
    except OperationCancelled:
        _batch_progress.set_status("cancelled")
        logger.info("Batch generation cancelled after %d of %d item(s)",
                    _batch_progress.snapshot().completed, total)
        return _cancelled_response()
    except _BatchItemFailed as failure:
        _batch_progress.set_status("error")
        mapped = _map_error(failure.cause, f"Batch item {failure.index} of {failure.total}")
        if mapped.status_code >= 500 and mapped.detail == INTERNAL_ERROR_DETAIL:
            detail = (
                f"Batch failed while generating item {failure.index} of {failure.total} "
                f"({failure.name}). "
                "No files were produced — a batch is only downloadable once every item "
                "finishes. See the Debug console for details."
            )
        else:
            detail = (f"Batch failed on item {failure.index} of {failure.total} "
                      f"({failure.name}): {mapped.detail}")
        raise HTTPException(status_code=mapped.status_code, detail=detail) from None
    except Exception as exc:
        _batch_progress.set_status("error")
        raise _map_error(exc, "Batch generation") from None

    _batch_progress.set_current_item("")
    _batch_progress.set_status("completed")
    logger.info("Batch generation complete: %d item(s)", total)
    size = spool.tell()
    return StreamingResponse(
        _iter_file(spool),
        media_type="application/zip",
        headers={
            "Content-Disposition": 'attachment; filename="batch_results.zip"',
            "Content-Length": str(size),
        },
    )


@app.get("/batch-progress", response_model=BatchProgressResponse)
async def batch_progress():
    """Get progress for the currently running batch job."""
    return _batch_progress.snapshot()


# ============================================================================
# Generation Control Endpoints
# ============================================================================

@app.post("/cancel-generation")
async def cancel_generation(request: Request):
    """Cancel the running generation or batch.

    Optional JSON body ``{"generation_id": "..."}`` (the X-Generation-Id the
    client sent with its generate request) cancels only that request; a
    cancel for an id that has not started yet is remembered for a minute.
    Without an id, whatever generation or batch is running is cancelled.

    The take stops at its next talker step (well under a second); the
    cancelled request answers 499 {"detail": "cancelled"}. Cancel never
    affects a later request.
    """
    generation_id: Optional[str] = None
    try:
        raw = await request.body()
        if raw:
            generation_id = CancelRequest.model_validate_json(raw).generation_id
    except Exception:
        generation_id = None
    generation_id = (generation_id or "").strip()[:128] or None
    if generation_id is None:
        generation_id = _generation_id(request)

    op = _gate.cancel(generation_id)
    if op is not None and op.kind == "batch":
        _batch_progress.set_status("cancelling")
    logger.info("Generation cancellation requested (%s)", "matched" if op else "nothing running")
    return {
        "status": "cancelled",
        "cancelled_running": op is not None,
        "generation_id": op.id if op is not None else generation_id,
    }


# ============================================================================
# Whisper Transcription Endpoints
# ============================================================================

@app.get("/whisper-status", response_model=WhisperStatusResponse)
async def whisper_status():
    """Get current Whisper model status."""
    whisper = get_whisper_model()
    return WhisperStatusResponse(
        loaded=whisper.is_loaded,
        model_size=whisper.model_size if whisper.is_loaded else None,
        device="cpu",  # CTranslate2 does not support MPS
    )


@app.get("/whisper-models", response_model=List[WhisperModelInfoResponse])
async def whisper_models():
    """List available Whisper model sizes with download info."""
    return [
        WhisperModelInfoResponse(
            size=size,
            parameters=info["parameters"],
            download_size_mb=info["download_size_mb"],
        )
        for size, info in WHISPER_MODEL_SIZES.items()
    ]


@app.post("/load-whisper")
async def load_whisper(request: LoadWhisperRequest):
    """Load a Whisper model for transcription (in a worker thread)."""
    if request.model_size not in WHISPER_MODEL_REPOS:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown model size: {request.model_size}. "
            f"Available: {list(WHISPER_MODEL_REPOS.keys())}",
        )

    whisper = get_whisper_model()
    if whisper.is_loaded and whisper.model_size == request.model_size:
        return {"status": "loaded", "model_size": request.model_size}

    try:
        logger.info("Loading Whisper model: %s", request.model_size)
        await _gate.run_exclusive(
            "load", f"loading Whisper {request.model_size}",
            lambda _op: whisper.load(request.model_size),
            target=f"whisper:{request.model_size}",
        )
        return {"status": "loaded", "model_size": request.model_size}
    except OperationBusy as busy:
        raise _busy(busy) from None
    except Exception as exc:
        raise _map_error(exc, "Whisper model load") from None


@app.post("/unload-whisper")
async def unload_whisper():
    """Unload the Whisper model to free memory."""
    whisper = get_whisper_model()
    try:
        await _gate.run_exclusive("unload", "unloading Whisper", lambda _op: whisper.unload())
    except OperationBusy as busy:
        raise _busy(busy) from None
    return {"status": "unloaded"}


@app.post("/transcribe", response_model=TranscriptionResponse)
async def transcribe(
    audio: UploadFile = File(...),
    task: str = Form("transcribe"),
):
    """Transcribe an audio file using the loaded Whisper model."""
    whisper = get_whisper_model()

    if not whisper.is_loaded:
        raise HTTPException(status_code=400, detail="Whisper model not loaded")

    normalized_task = (task or "transcribe").strip().lower()
    if normalized_task not in VALID_TRANSCRIPTION_TASKS:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Invalid transcribe task: {task}. "
                f"Available: {list(VALID_TRANSCRIPTION_TASKS)}"
            ),
        )

    audio_data = await read_upload_limited(audio, "Audio file")
    logger.info("%s audio: %d bytes",
                "Translating" if normalized_task == "translate" else "Transcribing", len(audio_data))

    try:
        result = await _gate.run_exclusive(
            "transcription", "transcribing audio",
            lambda _op: whisper.transcribe(audio_data, normalized_task),
        )
    except OperationBusy as busy:
        raise _busy(busy) from None
    except Exception as exc:
        raise _map_error(exc, "Transcription") from None

    operation = "Translation" if normalized_task == "translate" else "Transcription"
    logger.info(
        "%s complete: lang=%s, duration=%ss, chars=%d",
        operation, result.language, result.duration_seconds, len(result.text),
    )
    return TranscriptionResponse(
        text=result.text,
        language=result.language,
        confidence=result.language_probability,
        duration_seconds=result.duration_seconds,
    )


@app.get("/translation-status", response_model=TranslationStatusResponse)
async def translation_status():
    """Get current local text translation model status."""
    translator = get_local_translator()
    return TranslationStatusResponse(
        loaded=translator.is_loaded,
        model_key=translator.model_key if translator.is_loaded else None,
        model_id=translator.model_id if translator.is_loaded else None,
        device="cpu",
    )


@app.get("/translation-models", response_model=List[TranslationModelInfoResponse])
async def translation_models():
    """List available translation model options with estimated download sizes."""
    return [
        TranslationModelInfoResponse(
            key=key,
            label=info["label"],
            model_id=info["model_id"],
            parameters=info["parameters"],
            download_size_mb=info["download_size_mb"],
        )
        for key, info in TRANSLATION_MODELS.items()
    ]


@app.post("/load-translation")
async def load_translation(request: LoadTranslationRequest):
    """Load a local translation model."""
    if request.model_key not in TRANSLATION_MODELS:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Unknown translation model key: {request.model_key}. "
                f"Available: {list(TRANSLATION_MODELS.keys())}"
            ),
        )

    translator = get_local_translator()

    try:
        logger.info("Loading translation model: %s", request.model_key)
        await _gate.run_exclusive(
            "load", f"loading translation model {request.model_key}",
            lambda _op: translator.load(request.model_key),
            target=f"translation:{request.model_key}",
        )
        return {"status": "loaded", "model_key": translator.model_key}
    except OperationBusy as busy:
        raise _busy(busy) from None
    except Exception as exc:
        raise _map_error(exc, "Translation model load") from None


@app.post("/unload-translation")
async def unload_translation():
    """Unload the local translation model to free memory."""
    translator = get_local_translator()
    try:
        await _gate.run_exclusive("unload", "unloading the translation model",
                                  lambda _op: translator.unload())
    except OperationBusy as busy:
        raise _busy(busy) from None
    return {"status": "unloaded"}


@app.post("/translate-text", response_model=TranslateTextResponse)
async def translate_text(request: TranslateTextRequest):
    """Translate input text to a target language locally.

    Long text is split into sentence-aligned chunks; nothing is truncated.
    """
    _check_text(request.text)

    translator = get_local_translator()
    if not translator.is_loaded:
        raise HTTPException(status_code=400, detail="Translation model not loaded")

    try:
        result = await _gate.run_exclusive(
            "translation", "translating text",
            lambda _op: translator.translate_text(
                request.text, request.target_language, request.source_language,
            ),
        )
    except OperationBusy as busy:
        raise _busy(busy) from None
    except Exception as exc:
        raise _map_error(exc, "Text translation") from None

    logger.info(
        "Text translation complete: %s -> %s, chars_in=%d, chars_out=%d",
        result.source_language, result.target_language, len(request.text), len(result.text),
    )
    return TranslateTextResponse(
        text=result.text,
        source_language=result.source_language,
        target_language=result.target_language,
    )


# ============================================================================
# Lifecycle Endpoints
# ============================================================================

@app.post("/shutdown")
async def shutdown():
    """Graceful shutdown: stop any running work, free models, exit."""
    _gate.cancel_all()
    try:
        _unload_everything()
    except Exception:  # pragma: no cover - exiting anyway
        logger.warning("Model cleanup during shutdown failed")

    logger.info("Shutdown requested")
    # Signal the process to exit
    os.kill(os.getpid(), signal.SIGTERM)
    return {"status": "shutting down"}


# ============================================================================
# Main Entry Point
# ============================================================================

def main():
    """Run the server."""
    import uvicorn

    # Exit when the Tauri shell goes away (TTS_PARENT_LIFELINE=1 only).
    start_parent_lifeline()

    port = int(os.environ.get("TTS_SERVER_PORT", "8765"))
    host = resolve_bind_host()

    # On Windows, when spawned with CREATE_NO_WINDOW and piped streams,
    # logging writes from background threads can fail with OSError.
    # Suppress the verbose "--- Logging error ---" tracebacks in production.
    if not _is_dev:
        logging.raiseExceptions = False

    # On Windows, replace sys.stdout/stderr with safe wrappers that catch
    # write errors ([Errno 22] Invalid argument). Third-party libraries
    # (e.g., qwen_tts, transformers) use bare print() calls that crash when
    # stdout is a pipe with CREATE_NO_WINDOW flag.
    if platform.system() == "Windows" and not _is_dev:
        class SafeWriter:
            """Wraps a stream to silently handle broken pipe / invalid argument errors."""
            def __init__(self, stream):
                self._stream = stream
            def write(self, data):
                try:
                    if self._stream and not self._stream.closed:
                        return self._stream.write(data)
                except OSError:
                    pass  # [Errno 22] or broken pipe — silently ignore
                return len(data) if data else 0
            def flush(self):
                try:
                    if self._stream and not self._stream.closed:
                        self._stream.flush()
                except OSError:
                    pass
            def __getattr__(self, name):
                return getattr(self._stream, name)

        sys.stdout = SafeWriter(sys.stdout)
        sys.stderr = SafeWriter(sys.stderr)

    state = get_startup_state()
    state.set_phase("starting-server", f"Starting TTS server on {host}:{port}", 5)

    # Suppress noisy polling endpoints from uvicorn access logs
    class SuppressPollingFilter(logging.Filter):
        _suppressed = {
            "/health",
            "/startup-status",
            "/model-status",
            "/download-progress",
            "/batch-progress",
            "/whisper-status",
            "/translation-status",
            "/logs",
        }

        def filter(self, record: logging.LogRecord) -> bool:
            msg = record.getMessage()
            return not any(ep in msg for ep in self._suppressed)

    logging.getLogger("uvicorn.access").addFilter(SuppressPollingFilter())

    logger.info(f"Starting TTS server on {host}:{port}")
    uvicorn.run(app, host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
