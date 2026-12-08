"""PrivateVoice inference wrapper (Qwen3-TTS on MPS/CUDA/CPU)."""

import io
import logging
import os
import re
import signal
import sys
import threading
from contextlib import contextmanager
from typing import Callable, Optional

import numpy as np
import soundfile as sf
import torch

from qwen_tts import Qwen3TTSModel

from .audio_io import REFERENCE_XVECTOR_SECONDS, decode_reference_audio, resample_audio
from .device import DeviceConfig, get_device_config, synchronize_device, clear_cache
from .model_registry import QWEN_MODEL_SPECS, resolve_model
from .operations import OperationCancelled

# Ignore SIGPIPE to prevent broken pipe crashes during stdout writes
# (SIGPIPE does not exist on Windows)
if hasattr(signal, 'SIGPIPE'):
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

# qwen_tts imports onnxruntime. ORT_DISABLE_TELEMETRY (set in __init__) stops
# its 1DS telemetry; this call additionally covers the legacy Windows ETW
# provider. Only touch the module if qwen_tts really loaded it.
_ort = sys.modules.get("onnxruntime")
if _ort is not None:
    try:
        _ort.disable_telemetry_events()
    except Exception:  # pragma: no cover - best effort
        pass

logger = logging.getLogger("tts_server")


# Available preset speakers for Custom Voice mode
# These are the actual speakers from the Qwen3-TTS model
PRESET_SPEAKERS = [
    "aiden", "dylan", "eric", "ono_anna", "ryan",
    "serena", "sohee", "uncle_fu", "vivian"
]

# Model IDs on HuggingFace (pinned revisions live in model_registry)
MODEL_IDS = {key: spec.repo_id for key, spec in QWEN_MODEL_SPECS.items()}

# Which generation modes each model supports.
MODEL_CAPABILITIES: dict[str, tuple[str, ...]] = {
    key: spec.modes for key, spec in QWEN_MODEL_SPECS.items()
}

_MODE_REQUIREMENTS = {
    "custom-voice": "Custom Voice needs a CustomVoice model (0.6B or 1.7B)",
    "voice-clone": "Voice Clone needs a Base model (0.6B Base or 1.7B Base)",
    "voice-design": "Voice Design needs the 1.7B VoiceDesign model",
}

# On MPS, return cached allocator blocks to the system every N talker steps.
# The KV cache is rebuilt with torch.cat on every step and the MPS caching
# allocator keeps the freed blocks, so a long take grew to 9.9 GiB (314 chars)
# and 25.6 GiB (629 chars) on 0.6B. Clearing every 25 steps measured 7.1 GiB
# peak, a faster run and bit-identical audio.
MPS_CACHE_CLEAR_INTERVAL = 25

# MPEG-2 Layer III (16/22.05/24 kHz) tops out at 160 kbps, so higher bitrates
# are encoded as MPEG-1 at 48 kHz.
MP3_MPEG2_MAX_BITRATE = 160
MP3_HIGH_BITRATE_SAMPLE_RATE = 48000

# Long text is synthesised as several takes of whole sentences, joined with a
# short pause. Measured on 0.6B CustomVoice (MPS, cache trimmed every 25
# steps): one 629-character take ran 1299 talker steps (104 s of audio), the
# talker phase plateaued at 10-12.8 GiB and the final waveform decode peaked at
# 16.05 GiB, more than a 16 GB Mac has. The 2000-character limit allows ~3x
# that. Takes of at most MAX_TAKE_WEIGHT keep memory roughly constant
# regardless of text length. CJK characters weigh 3 (about one syllable each).
MAX_TAKE_WEIGHT = 320
TAKE_GAP_SECONDS = 0.12
_HEAVY_CHAR_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3\uf900-\ufaff]")
# Scripts written without spaces between words or sentences: kana, CJK
# ideographs, CJK punctuation and fullwidth forms. Hangul is not here: Korean
# puts spaces between words and sentences, so its pieces are joined with one.
_UNSPACED_CHAR_RE = re.compile(r"[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uff60]")
_TAKE_SENTENCE_RE = re.compile(r"(?<=[.!?…;])\s+|(?<=[。！？；])|\n+")
_TAKE_CLAUSE_RE = re.compile(r"(?<=[,，、:：])\s*")


def _take_weight(text: str) -> int:
    heavy = len(_HEAVY_CHAR_RE.findall(text))
    return len(text) - heavy + 3 * heavy


def _split_oversized_sentence(sentence: str, max_weight: int) -> list[str]:
    if _take_weight(sentence) <= max_weight:
        return [sentence]
    clauses = [c for c in _TAKE_CLAUSE_RE.split(sentence) if c.strip()]
    if len(clauses) > 1:
        return [p for c in clauses for p in _split_oversized_sentence(c.strip(), max_weight)]
    words = sentence.split()
    if len(words) > 1:
        half = len(words) // 2
        return (_split_oversized_sentence(" ".join(words[:half]), max_weight)
                + _split_oversized_sentence(" ".join(words[half:]), max_weight))
    if len(sentence) > 1:
        half = len(sentence) // 2
        return (_split_oversized_sentence(sentence[:half], max_weight)
                + _split_oversized_sentence(sentence[half:], max_weight))
    return [sentence]


def _take_joiner(current: str, piece: str) -> str:
    """Separator for re-joining split pieces into a take.

    The splitter consumes the whitespace it splits on, so put one space back
    unless both sides of the seam are in an unspaced script (Chinese/Japanese).
    """
    if not current:
        return ""
    if _UNSPACED_CHAR_RE.match(current[-1]) and _UNSPACED_CHAR_RE.match(piece[:1]):
        return ""
    return " "


def split_for_synthesis(text: str, max_weight: int = MAX_TAKE_WEIGHT) -> list[str]:
    """Split text into takes of whole sentences, each at most ``max_weight``."""
    text = text.strip()
    if _take_weight(text) <= max_weight:
        return [text]
    pieces: list[str] = []
    for sentence in _TAKE_SENTENCE_RE.split(text):
        if sentence and sentence.strip():
            pieces.extend(_split_oversized_sentence(sentence.strip(), max_weight))
    takes: list[str] = []
    current = ""
    for piece in pieces:
        joiner = _take_joiner(current, piece)
        candidate = current + joiner + piece if current else piece
        if current and _take_weight(candidate) > max_weight:
            takes.append(current)
            current = piece
        else:
            current = candidate
    if current:
        takes.append(current)
    return takes or [text]


def _to_float_array(audio) -> np.ndarray:
    if isinstance(audio, torch.Tensor):
        audio = audio.detach().cpu().float().numpy()
    return np.asarray(audio, dtype=np.float32).squeeze()


class ModelNotLoadedError(RuntimeError):
    def __init__(self):
        super().__init__("No model is loaded. Load a model first.")


class ModelCompatibilityError(RuntimeError):
    """The loaded model cannot run the requested mode. The message is user-facing."""


def mode_supported(model_id: Optional[str], mode: str) -> bool:
    return mode in MODEL_CAPABILITIES.get(model_id or "", ())


def require_mode(model_id: Optional[str], mode: str) -> None:
    if not mode_supported(model_id, mode):
        requirement = _MODE_REQUIREMENTS.get(mode, f"Mode '{mode}' is not supported")
        raise ModelCompatibilityError(f"{requirement}; the loaded model is '{model_id}'.")


_STDIO_LOCK = threading.Lock()


@contextmanager
def _quiet_stdio():
    """Silence stdout/stderr while transformers loads weights.

    Added in 35353ba to stop broken-pipe crashes from load-time chatter. The
    lock makes swaps strictly nested, so the saved streams are always the real
    ones (two overlapping loads used to restore each other's closed devnull).
    """
    with _STDIO_LOCK:
        saved_out, saved_err = sys.stdout, sys.stderr
        with open(os.devnull, "w") as devnull:
            sys.stdout = devnull
            sys.stderr = devnull
            try:
                yield
            finally:
                sys.stdout = saved_out
                sys.stderr = saved_err


class TTSModel:
    """Qwen3-TTS model wrapper with MPS compatibility."""

    def __init__(self, model_id: str = "0.6b"):
        self.model_id = model_id
        self.model: Optional[Qwen3TTSModel] = None
        self.config: Optional[DeviceConfig] = None
        self._loaded = False
        self._lock = threading.RLock()
        self._hook_handle = None
        self._active_cancel: Optional[threading.Event] = None
        self._steps = 0
        self._periodic_cache_clear = False

    @property
    def is_loaded(self) -> bool:
        return self._loaded

    def load(
        self,
        model_id: Optional[str] = None,
        on_progress: Optional[Callable[[int, int], None]] = None,
        on_download_start: Optional[Callable[[], None]] = None,
    ) -> None:
        """Load (or switch to) a pinned model.

        1. Resolve the pinned snapshot: cached files are verified offline;
           missing files are downloaded from the pinned commit.
        2. Only then unload the current model, so a failed download or
           integrity check leaves the working model in place.
        3. Load from the verified local directory with local_files_only=True.
        """
        from .download_tracker import get_download_tracker

        target = model_id or self.model_id
        spec = QWEN_MODEL_SPECS.get(target)
        if spec is None:
            raise ValueError(f"Unknown model ID: {target}. Available: {list(MODEL_IDS)}")

        with self._lock:
            tracker = get_download_tracker()

            def download_started() -> None:
                tracker.start_session(file_name=spec.label, total_bytes=spec.total_bytes)
                if on_download_start is not None:
                    on_download_start()

            def progress(done: int, total: int) -> None:
                tracker.set_bytes(done, total)
                if on_progress is not None:
                    on_progress(done, total)

            logger.info("Resolving %s (%s@%s)", spec.label, spec.repo_id, spec.revision[:8])
            try:
                local_path = resolve_model(spec, on_progress=progress, on_download_start=download_started)
            except Exception as exc:
                if tracker.is_downloading():
                    tracker.error(str(exc))
                raise
            if tracker.is_downloading():
                tracker.complete_download()

            if self._loaded:
                self.unload()

            config = get_device_config()
            logger.info("Loading %s on %s...", spec.label, config.device)
            with _quiet_stdio():
                model = Qwen3TTSModel.from_pretrained(
                    str(local_path),
                    device_map=config.device_map,
                    dtype=config.dtype,
                    attn_implementation=config.attn_implementation,
                    local_files_only=True,
                )

            self.model = model
            self.config = config
            self.model_id = target
            self._silence_pad_token_warning()
            self._install_generation_hook()
            self._loaded = True
            logger.info("Model loaded successfully on %s", config.device)

    def _silence_pad_token_warning(self) -> None:
        """Pre-set the talker's pad_token_id so transformers stops warning about it.

        transformers logs ``Setting `pad_token_id` to `eos_token_id`:2150 for
        open-end generation.`` on stderr once per generate() call whenever
        generation_config.pad_token_id is None (transformers/generation/utils.py).
        Issue #13 showed a Debug console full of these rendered as errors.

        modeling_qwen3_tts passes eos_token_id=config.talker_config.codec_eos_token_id
        into talker.generate(), and transformers would then derive
        pad_token = eos_token[0]. Assigning that same value up front is
        behaviour-preserving — verified bit-identical audio before/after, once
        the model's first-generation warm-up run is discarded.

        Best-effort by design: qwen_tts internals are not a stable API, so every
        step is guarded and any failure leaves generation untouched.
        """
        try:
            inner = getattr(self.model, "model", None)
            talker = getattr(inner, "talker", None)
            gen_config = getattr(talker, "generation_config", None)
            if gen_config is None or getattr(gen_config, "pad_token_id", None) is not None:
                return

            talker_config = getattr(getattr(inner, "config", None), "talker_config", None)
            codec_eos = getattr(talker_config, "codec_eos_token_id", None)
            if codec_eos is None:
                return

            gen_config.pad_token_id = codec_eos
            logger.debug("Set talker pad_token_id to %s to suppress generation warning", codec_eos)
        except Exception as e:  # pragma: no cover - defensive
            logger.debug("Could not pre-set pad_token_id: %s", e)

    def _install_generation_hook(self) -> None:
        """Hook every talker step for cancellation and MPS cache trimming.

        qwen_tts builds the talker's generate() kwargs itself, so neither a
        StoppingCriteria nor a streamer can be passed through. A forward
        pre-hook on the talker runs once per generated codec frame, which is
        the earliest safe point to stop (measured: 0.37 s after cancel on a
        real 0.6B generation).
        """
        self._remove_generation_hook()
        self._periodic_cache_clear = bool(self.config and self.config.device == "mps")
        talker = getattr(getattr(self.model, "model", None), "talker", None)
        register = getattr(talker, "register_forward_pre_hook", None)
        if not callable(register):
            logger.warning(
                "qwen_tts talker not found: cancel will take effect only when the current take ends"
            )
            return
        try:
            self._hook_handle = register(self._before_talker_step, with_kwargs=True)
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning("Could not install the generation hook (%s); cancel will be delayed", exc)
            self._hook_handle = None

    def _remove_generation_hook(self) -> None:
        handle, self._hook_handle = self._hook_handle, None
        if handle is not None:
            try:
                handle.remove()
            except Exception:  # pragma: no cover - defensive
                pass

    def _before_talker_step(self, module, args, kwargs):
        cancel = self._active_cancel
        if cancel is not None and cancel.is_set():
            raise OperationCancelled()
        self._steps += 1
        if self._periodic_cache_clear and self._steps % MPS_CACHE_CLEAR_INTERVAL == 0:
            try:
                torch.mps.empty_cache()
            except Exception:  # pragma: no cover - never fail a take on cleanup
                pass
        return None

    @contextmanager
    def _generation(self, mode: str, cancel_event: Optional[threading.Event]):
        if not self._loaded or self.model is None:
            raise ModelNotLoadedError()
        require_mode(self.model_id, mode)
        if cancel_event is not None and cancel_event.is_set():
            raise OperationCancelled()
        self._active_cancel = cancel_event
        self._steps = 0
        try:
            yield
        finally:
            self._active_cancel = None

    def _synthesize_takes(self, generate, takes: list[str], cancel_event) -> tuple[np.ndarray, int]:
        """Run ``generate(text)`` per take and join the audio with short pauses."""
        pieces: list[np.ndarray] = []
        sr = 24000
        for index, take in enumerate(takes):
            if index:
                if cancel_event is not None and cancel_event.is_set():
                    raise OperationCancelled()
                clear_cache(self.config.device)
            wavs, sr = generate(take)
            pieces.append(_to_float_array(wavs[0]))
            if index < len(takes) - 1:
                pieces.append(np.zeros(int(sr * TAKE_GAP_SECONDS), dtype=np.float32))
        logger.info("Synthesised %d takes", len(takes))
        return np.concatenate(pieces), sr

    def unload(self) -> None:
        """Unload the model and free memory."""
        with self._lock:
            self._remove_generation_hook()
            if self.model is not None:
                del self.model
                self.model = None

            if self.config:
                clear_cache(self.config.device)

            self._loaded = False
            logger.info("Model unloaded")

    @staticmethod
    def _load_audio_from_bytes(audio_bytes: bytes, x_vector_only_mode: bool = False) -> tuple[np.ndarray, int]:
        """Decode reference audio in memory (format and duration checked).

        In x-vector-only mode the clip is trimmed to its first
        REFERENCE_XVECTOR_SECONDS; in ICL mode it is used whole, since the
        transcript has to match it.
        """
        return decode_reference_audio(
            audio_bytes,
            trim_seconds=REFERENCE_XVECTOR_SECONDS if x_vector_only_mode else None,
        )

    @staticmethod
    def _set_seed(seed: int) -> None:
        """Set deterministic RNG state for reproducible sampling."""
        torch.manual_seed(seed)
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(seed)
        np.random.seed(seed % (2**32))

    def generate_custom_voice(
        self,
        text: str,
        speaker: str = "serena",
        instruction: str = "",
        language: str = "english",
        output_format: str = "wav",
        mp3_bitrate: int = 192,
        stable_lead_in: bool = True,
        seed: Optional[int] = None,
        sample_rate: Optional[int] = None,
        bit_depth: int = 16,
        channels: int = 1,
        cancel_event: Optional[threading.Event] = None,
    ) -> tuple[bytes, str]:
        """
        Generate speech using a preset speaker voice.

        Args:
            text: The text to synthesize
            speaker: One of the preset speaker names
            instruction: Optional style instruction (e.g., "speaks slowly and calmly")
            language: Language for synthesis
            output_format: Output audio format ("wav" or "mp3")
            mp3_bitrate: MP3 bitrate in kbps (128/192/256/320). Ignored for WAV.
            cancel_event: When set, the take stops at the next talker step.

        Returns:
            Tuple of (audio bytes, media type)
        """
        if speaker not in PRESET_SPEAKERS:
            raise ValueError(f"Unknown speaker: {speaker}. Available: {PRESET_SPEAKERS}")

        with self._generation("custom-voice", cancel_event):
            generate_kwargs = {
                "language": language,
                "speaker": speaker,
                "instruct": instruction if instruction else None,
            }
            if stable_lead_in:
                # Reduce front-loaded disfluency/hallucinated lead-ins.
                generate_kwargs["non_streaming_mode"] = False
                generate_kwargs["subtalker_dosample"] = False

            if seed is not None:
                self._set_seed(seed)

            def generate(take: str):
                with torch.no_grad():
                    return self.model.generate_custom_voice(text=take, **generate_kwargs)

            takes = split_for_synthesis(text)
            if len(takes) == 1:
                wavs, sr = generate(text)
                audio = wavs[0]
            else:
                audio, sr = self._synthesize_takes(generate, takes, cancel_event)

            synchronize_device(self.config.device)
        return self.audio_to_format(
            audio,
            sr,
            output_format,
            mp3_bitrate=mp3_bitrate,
            target_sample_rate=sample_rate,
            bit_depth=bit_depth,
            channels=channels,
        )

    def generate_voice_clone(
        self,
        text: str,
        reference_audio: bytes,
        reference_text: str,
        language: str = "english",
        x_vector_only_mode: bool = False,
        output_format: str = "wav",
        mp3_bitrate: int = 192,
        seed: Optional[int] = None,
        sample_rate: Optional[int] = None,
        bit_depth: int = 16,
        channels: int = 1,
        cancel_event: Optional[threading.Event] = None,
    ) -> tuple[bytes, str]:
        """
        Generate speech by cloning a reference voice.

        Args:
            text: The text to synthesize
            reference_audio: Reference audio bytes (WAV, FLAC, Ogg or MP3)
            reference_text: Transcript of the reference audio
            language: Language for synthesis
            x_vector_only_mode: When True, use only the speaker embedding
                (x-vector) of the reference audio and ignore reference_text.
                Lower similarity, but no transcript is needed.
            output_format: Output audio format ("wav" or "mp3")
            mp3_bitrate: MP3 bitrate in kbps (128/192/256/320). Ignored for WAV.
            cancel_event: When set, the take stops at the next talker step.

        Returns:
            Tuple of (audio bytes, media type)
        """
        with self._generation("voice-clone", cancel_event):
            ref_audio_np, ref_sr = self._load_audio_from_bytes(reference_audio, bool(x_vector_only_mode))
            logger.info(
                "Voice clone: reference %.1f s at %d Hz, mode=%s, device=%s",
                ref_audio_np.shape[0] / ref_sr, ref_sr,
                "x-vector" if x_vector_only_mode else "icl", self.config.device,
            )

            if seed is not None:
                self._set_seed(seed)
            # qwen_tts ignores the transcript in x-vector mode; passing the
            # flag is what actually selects that mode.
            ref_text = None if x_vector_only_mode else reference_text
            takes = split_for_synthesis(text)
            if len(takes) == 1:
                with torch.no_grad():
                    wavs, sr = self.model.generate_voice_clone(
                        text=text,
                        language=language,
                        ref_audio=(ref_audio_np, ref_sr),
                        ref_text=ref_text,
                        x_vector_only_mode=bool(x_vector_only_mode),
                    )
                audio = wavs[0]
            else:
                # Encode the reference once and reuse it for every take.
                with torch.no_grad():
                    prompt = self.model.create_voice_clone_prompt(
                        ref_audio=(ref_audio_np, ref_sr),
                        ref_text=ref_text,
                        x_vector_only_mode=bool(x_vector_only_mode),
                    )

                def generate(take: str):
                    with torch.no_grad():
                        return self.model.generate_voice_clone(
                            text=take, language=language, voice_clone_prompt=prompt,
                        )

                audio, sr = self._synthesize_takes(generate, takes, cancel_event)

            synchronize_device(self.config.device)
        return self.audio_to_format(
            audio,
            sr,
            output_format,
            mp3_bitrate=mp3_bitrate,
            target_sample_rate=sample_rate,
            bit_depth=bit_depth,
            channels=channels,
        )

    def generate_voice_design(
        self,
        text: str,
        voice_description: str,
        language: str = "english",
        output_format: str = "wav",
        mp3_bitrate: int = 192,
        stable_lead_in: bool = True,
        seed: Optional[int] = None,
        sample_rate: Optional[int] = None,
        bit_depth: int = 16,
        channels: int = 1,
        cancel_event: Optional[threading.Event] = None,
    ) -> tuple[bytes, str]:
        """
        Generate speech with a novel voice from natural language description.

        Note: Voice Design requires the 1.7B-VoiceDesign model. Unlike the
        other modes it is always one take: each call designs the voice afresh
        from the description, so separate takes could change speaker.

        Args:
            text: The text to synthesize
            voice_description: Natural language description of the voice
            language: Language for synthesis
            output_format: Output audio format ("wav" or "mp3")
            mp3_bitrate: MP3 bitrate in kbps (128/192/256/320). Ignored for WAV.
            cancel_event: When set, the take stops at the next talker step.

        Returns:
            Tuple of (audio bytes, media type)
        """
        with self._generation("voice-design", cancel_event):
            generate_kwargs = {
                "text": text,
                "language": language,
                "instruct": voice_description,
            }
            if stable_lead_in:
                # Match Custom Voice stabilization for short lead-in filler reduction.
                generate_kwargs["non_streaming_mode"] = False
                generate_kwargs["subtalker_dosample"] = False

            if seed is not None:
                self._set_seed(seed)

            with torch.no_grad():
                wavs, sr = self.model.generate_voice_design(**generate_kwargs)

            synchronize_device(self.config.device)
        return self.audio_to_format(
            wavs[0],
            sr,
            output_format,
            mp3_bitrate=mp3_bitrate,
            target_sample_rate=sample_rate,
            bit_depth=bit_depth,
            channels=channels,
        )

    def _prepare_audio(self, audio, sample_rate: int) -> tuple[np.ndarray, int]:
        """Normalize audio tensor/array to float32 numpy."""
        if isinstance(audio, torch.Tensor):
            audio_np = audio.detach().cpu().float().numpy()
        else:
            audio_np = np.asarray(audio)

        audio_np = audio_np.squeeze()

        if audio_np.dtype != np.float32:
            audio_np = audio_np.astype(np.float32)

        if audio_np.ndim > 1:
            audio_np = audio_np.mean(axis=-1)

        max_val = float(np.abs(audio_np).max()) if audio_np.size else 0.0
        if max_val > 1.0:
            audio_np = audio_np / max_val

        return audio_np, sample_rate

    def _audio_to_wav(
        self,
        audio,
        sample_rate: int,
        target_sample_rate: Optional[int] = None,
        bit_depth: int = 16,
        channels: int = 1,
    ) -> bytes:
        """Convert audio tensor/array to WAV bytes."""
        audio_np, sr = self._prepare_audio(audio, sample_rate)

        if target_sample_rate and target_sample_rate != sr:
            import librosa

            # soxr_hq: "kaiser_best" needs resampy, which is not installed, so
            # every non-native rate used to fail after the whole generation.
            audio_np = librosa.resample(
                audio_np,
                orig_sr=sr,
                target_sr=target_sample_rate,
                res_type="soxr_hq",
            )
            sr = target_sample_rate

        audio_np = np.clip(audio_np, -1.0, 1.0)

        if channels == 2:
            audio_np = np.column_stack((audio_np, audio_np))
        else:
            audio_np = np.squeeze(audio_np)

        subtype_map = {
            16: "PCM_16",
            24: "PCM_24",
            32: "PCM_32",
        }
        subtype = subtype_map.get(bit_depth, "PCM_16")

        buffer = io.BytesIO()
        sf.write(buffer, audio_np, sr, format='WAV', subtype=subtype)
        buffer.seek(0)
        return buffer.read()

    def _audio_to_mp3(self, audio, sample_rate: int, bitrate: int = 192) -> bytes:
        """Convert audio tensor/array to MP3 bytes using lameenc.

        Qwen3-TTS outputs 24 kHz, which LAME can only encode as MPEG-2
        Layer III (max 160 kbps). For 192/256/320 kbps the audio is resampled
        to 48 kHz first so the file really has the requested bitrate.
        """
        import lameenc

        audio_np, sr = self._prepare_audio(audio, sample_rate)
        if bitrate > MP3_MPEG2_MAX_BITRATE and sr < 32000:
            audio_np = resample_audio(audio_np, sr, MP3_HIGH_BITRATE_SAMPLE_RATE)
            sr = MP3_HIGH_BITRATE_SAMPLE_RATE

        # lameenc expects int16 PCM
        pcm_data = (np.clip(audio_np, -1.0, 1.0) * 32767).astype(np.int16).tobytes()

        encoder = lameenc.Encoder()
        encoder.set_bit_rate(bitrate)
        encoder.set_in_sample_rate(sr)
        encoder.set_channels(1)
        encoder.set_quality(2)  # 2 = high quality

        mp3_data = encoder.encode(pcm_data)
        mp3_data += encoder.flush()
        return bytes(mp3_data)

    def audio_to_format(
        self,
        audio,
        sample_rate: int,
        fmt: str = "wav",
        mp3_bitrate: int = 192,
        target_sample_rate: Optional[int] = None,
        bit_depth: int = 16,
        channels: int = 1,
    ) -> tuple[bytes, str]:
        """Convert audio to requested format. Returns (bytes, media_type)."""
        if fmt == "mp3":
            return self._audio_to_mp3(audio, sample_rate, bitrate=mp3_bitrate), "audio/mpeg"
        return self._audio_to_wav(
            audio,
            sample_rate,
            target_sample_rate=target_sample_rate,
            bit_depth=bit_depth,
            channels=channels,
        ), "audio/wav"


# Global model instance
_model: Optional[TTSModel] = None


def get_model() -> TTSModel:
    """Get or create the global model instance."""
    global _model
    if _model is None:
        _model = TTSModel()
    return _model
