"""In-memory decoding of uploaded audio, with format and duration limits.

Uploads are identified by their magic bytes *before* any decoder sees them, so
only a short list of parsers is ever exposed to untrusted input:

- libsndfile (soundfile) for WAV, AIFF, FLAC, Ogg and MP3. libsndfile also
  carries parsers for a dozen exotic formats (PAF, SVX, NIST, VOC, ...); those
  are never reached because their files are rejected up front.
- PyAV/FFmpeg only for MP4/M4A and WebM, and only for transcription, because
  the frontend currently sends browser recordings (AAC/Opus) unconverted.
  Voice-clone references never reach FFmpeg.

Nothing is written to disk.
"""

from __future__ import annotations

import io
import logging
from typing import Optional

logger = logging.getLogger("tts_server")

# Voice-clone reference audio. Shorter clips make the speech tokenizer fail.
REFERENCE_MIN_SECONDS = 0.5
# Hard ceiling on any reference. Recordings and saved voice profiles have no
# length cap in the app, and before v1.0.5 the server accepted any length, so
# this is a resource guard set well above real use rather than a quality limit.
# In ICL (transcript) mode the whole clip is used, because the transcript must
# match the audio; a long clip only adds prompt length (about 12 positions per
# second, on every generation step).
REFERENCE_MAX_SECONDS = 300.0
# In x-vector-only mode only the speaker embedding is taken from the clip, and
# a few seconds are enough, so longer clips are trimmed to their start.
REFERENCE_XVECTOR_SECONDS = 60.0

# Audio sent to Whisper.
TRANSCRIPTION_MAX_SECONDS = 600.0
WHISPER_SAMPLE_RATE = 16000

LIBSNDFILE_FORMATS = frozenset({"wav", "aiff", "flac", "ogg", "mp3"})
# Container formats handed to PyAV by name, so FFmpeg does not probe others.
PYAV_FORMATS = {"mp4": "mp4", "webm": "matroska"}


class AudioDecodeError(ValueError):
    """The upload is not audio we accept or can decode. The message is user-facing."""


class AudioDurationError(ValueError):
    """The audio is too short or too long. The message is user-facing."""

    def __init__(self, message: str, *, too_long: bool):
        super().__init__(message)
        self.too_long = too_long


def sniff_audio_format(data: bytes) -> Optional[str]:
    """Identify the container from its magic bytes, or None."""
    head = bytes(data[:16])
    if len(head) >= 12 and head[0:4] in (b"RIFF", b"RF64") and head[8:12] == b"WAVE":
        return "wav"
    if len(head) >= 12 and head[0:4] == b"FORM" and head[8:12] in (b"AIFF", b"AIFC"):
        return "aiff"
    if head[:4] == b"fLaC":
        return "flac"
    if head[:4] == b"OggS":
        return "ogg"
    if len(head) >= 12 and head[4:8] == b"ftyp":
        return "mp4"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "webm"
    if head[:3] == b"ID3" or (len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE6) in (0xE2, 0xE4, 0xE6)):
        # ID3 tag, or an MPEG audio frame sync with layer bits set (not AAC/ADTS).
        return "mp3"
    return None


def _seconds(value: float) -> str:
    return f"{value:.1f} seconds"


def _too_long(kind: str, limit: float) -> AudioDurationError:
    return AudioDurationError(
        f"{kind} is longer than the {_seconds(limit)} limit. Use a shorter clip.",
        too_long=True,
    )


def _read_with_soundfile(data: bytes, *, kind: str, max_seconds: Optional[float]):
    """Decode with libsndfile to float32 mono. Returns (samples, sample_rate)."""
    import numpy as np
    import soundfile as sf

    buffer = io.BytesIO(data)
    try:
        info = sf.info(buffer)
    except Exception as exc:
        raise AudioDecodeError(f"Could not read the {kind.lower()}: the file appears to be damaged.") from exc
    rate = int(info.samplerate or 0)
    if rate <= 0 or info.channels <= 0:
        raise AudioDecodeError(f"Could not read the {kind.lower()}: it has no audio.")
    if max_seconds is not None and info.frames > 0 and info.frames / rate > max_seconds + 0.05:
        raise _too_long(kind, max_seconds)

    # Cap the read even when the header's length is wrong or unknown (MP3),
    # so a small compressed file cannot expand into gigabytes of samples.
    max_frames = int(max_seconds * rate) + 1 if max_seconds is not None else -1
    buffer.seek(0)
    try:
        samples, rate = sf.read(buffer, dtype="float32", always_2d=True, frames=max_frames)
    except Exception as exc:
        raise AudioDecodeError(f"Could not read the {kind.lower()}: the file appears to be damaged.") from exc
    if max_seconds is not None and samples.shape[0] >= max_frames:
        raise _too_long(kind, max_seconds)
    mono = samples.mean(axis=1) if samples.shape[1] > 1 else samples[:, 0]
    return np.ascontiguousarray(mono, dtype=np.float32), int(rate)


def _decode_with_pyav(data: bytes, container_format: str, *, kind: str, rate: int,
                      max_seconds: Optional[float]):
    import av
    import numpy as np

    max_samples = int(max_seconds * rate) if max_seconds is not None else None
    chunks = []
    total = 0
    try:
        with av.open(io.BytesIO(data), mode="r", format=container_format,
                     metadata_errors="ignore") as container:
            stream = next((s for s in container.streams if s.type == "audio"), None)
            if stream is None:
                raise AudioDecodeError(f"Could not read the {kind.lower()}: it has no audio track.")
            resampler = av.AudioResampler(format="flt", layout="mono", rate=rate)

            def collect(frames) -> None:
                nonlocal total
                for out in frames:
                    array = out.to_ndarray().reshape(-1)
                    chunks.append(array)
                    total += array.size
                if max_samples is not None and total > max_samples:
                    raise _too_long(kind, max_seconds)

            for frame in container.decode(stream):
                frame.pts = None
                collect(resampler.resample(frame))
            collect(resampler.resample(None))
    except (AudioDecodeError, AudioDurationError):
        raise
    except Exception as exc:
        raise AudioDecodeError(f"Could not read the {kind.lower()}: the file appears to be damaged.") from exc

    if not chunks:
        raise AudioDecodeError(f"Could not read the {kind.lower()}: it has no audio.")
    return np.concatenate(chunks).astype(np.float32, copy=False)


def resample_audio(samples, orig_rate: int, target_rate: int):
    """High-quality resampling (libsoxr), as used everywhere in the server."""
    if int(orig_rate) == int(target_rate):
        return samples
    import numpy as np

    try:
        import soxr

        out = soxr.resample(samples, int(orig_rate), int(target_rate), quality="HQ")
    except ImportError:  # pragma: no cover - soxr is a hard librosa dependency
        import librosa

        out = librosa.resample(samples, orig_sr=int(orig_rate), target_sr=int(target_rate), res_type="soxr_hq")
    return np.asarray(out, dtype=np.float32)


def decode_reference_audio(
    data: bytes,
    *,
    min_seconds: float = REFERENCE_MIN_SECONDS,
    max_seconds: float = REFERENCE_MAX_SECONDS,
    trim_seconds: Optional[float] = None,
):
    """Decode a voice-clone reference. Returns (float32 mono samples, sample_rate).

    Clips longer than ``max_seconds`` are rejected. When ``trim_seconds`` is
    given, a clip longer than that is cut to its first ``trim_seconds``.
    """
    kind = "Reference audio"
    fmt = sniff_audio_format(data)
    if fmt not in LIBSNDFILE_FORMATS:
        raise AudioDecodeError(
            "Could not read the reference audio. Use a WAV, FLAC, Ogg or MP3 file."
        )
    samples, rate = _read_with_soundfile(data, kind=kind, max_seconds=max_seconds)
    duration = samples.shape[0] / rate
    if duration < min_seconds:
        raise AudioDurationError(
            f"Reference audio is too short ({duration:.2f} seconds). "
            f"Use at least {min_seconds:g} seconds of clear speech.",
            too_long=False,
        )
    if trim_seconds is not None and duration > trim_seconds:
        keep = int(trim_seconds * rate)
        logger.info("Reference audio trimmed from %.1f s to %.1f s", duration, keep / rate)
        samples = samples[:keep].copy()
    return samples, rate


def decode_for_transcription(data: bytes, *, max_seconds: float = TRANSCRIPTION_MAX_SECONDS):
    """Decode audio for Whisper: float32 mono at 16 kHz."""
    kind = "Audio"
    fmt = sniff_audio_format(data)
    if fmt in LIBSNDFILE_FORMATS:
        samples, rate = _read_with_soundfile(data, kind=kind, max_seconds=max_seconds)
        return resample_audio(samples, rate, WHISPER_SAMPLE_RATE)
    if fmt in PYAV_FORMATS:
        return _decode_with_pyav(data, PYAV_FORMATS[fmt], kind=kind, rate=WHISPER_SAMPLE_RATE,
                                 max_seconds=max_seconds)
    raise AudioDecodeError(
        "Unsupported audio format. Use WAV, FLAC, Ogg, MP3, M4A or WebM."
    )
