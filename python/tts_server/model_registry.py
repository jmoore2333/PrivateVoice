"""Pinned Hugging Face models and the offline-first loading policy (contract C9).

Every model PrivateVoice can download is pinned to a full commit SHA, an
explicit file list and a sha256 for every one of those files, including the
small config and tokenizer JSONs. Loading never follows a branch name:

1. Look up the pinned snapshot in the local cache with ``local_files_only=True``.
   This makes no network request at all.
2. Only if a pinned file is missing, download exactly the pinned files at the
   pinned commit (``allow_patterns`` is the pinned file list).
3. Check the size and sha256 of every pinned file. A verified file is recorded
   in ``.privatevoice-integrity.json`` inside the snapshot, keyed by size and
   mtime, so later loads only ``stat`` it. A file that fails is downloaded
   again once from the pinned commit; if it still fails, loading stops.
4. For transformers models, refuse any config that could steer loading towards
   remote code or a repository outside the snapshot (the CVE-2026-5241
   ``keypoint_detector_config`` gadget and friends), even though the configs
   are already hash-pinned.
5. Callers then load from the returned local directory with
   ``local_files_only=True``, so transformers and faster-whisper make no Hub
   requests either.

Hashes were computed from verified copies of the files: weights against the
Hub's LFS sha256, small files against their git blob ids at the pinned commit.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterable, Mapping, Optional

logger = logging.getLogger("tts_server")

INTEGRITY_MARKER = ".privatevoice-integrity.json"

# How often download progress is sampled from the cache directory (seconds).
PROGRESS_POLL_INTERVAL = 0.5

ProgressCallback = Callable[[int, int], None]


# ============================================================================
# Errors
# ============================================================================


class ModelRegistryError(RuntimeError):
    """Base class. ``str(error)`` is safe to show to the user (no paths)."""


class ModelUnavailableError(ModelRegistryError):
    """Pinned files are missing locally and could not be downloaded."""


class ModelIntegrityError(ModelRegistryError):
    """A pinned file is corrupt or has been modified."""


class ModelConfigRejected(ModelIntegrityError):
    """A model config contains keys that could load code or other repos."""


# ============================================================================
# Specs
# ============================================================================


@dataclass(frozen=True)
class PinnedFile:
    path: str
    size: int
    sha256: str


@dataclass(frozen=True)
class ConfigRule:
    """Allowed ``model_type`` values for one guarded JSON file."""

    top_level: frozenset[str] = frozenset()
    nested: frozenset[str] = frozenset()


@dataclass(frozen=True)
class ModelSpec:
    key: str
    label: str
    repo_id: str
    revision: str
    files: tuple[PinnedFile, ...]
    # Other repo ids under which the same commit may already be cached
    # (renamed repos). Only used for the local lookup, never for downloads.
    cache_aliases: tuple[str, ...] = ()
    # JSON files that transformers parses as configs. ``None`` means the
    # model is not loaded through transformers and needs no config guard.
    config_rules: Optional[Mapping[str, ConfigRule]] = None
    modes: tuple[str, ...] = field(default=())

    @property
    def allow_patterns(self) -> list[str]:
        return [f.path for f in self.files]

    @property
    def total_bytes(self) -> int:
        return sum(f.size for f in self.files)

    @property
    def download_size_mb(self) -> int:
        return round(self.total_bytes / 1_000_000)

    @property
    def guarded_json_files(self) -> list[str]:
        if self.config_rules is None:
            return []
        return [
            f.path
            for f in self.files
            if f.path.endswith(".json") and Path(f.path).name not in _DATA_JSON_NAMES
        ]


# Large vocabulary files that are data, not configs.
_DATA_JSON_NAMES = frozenset({"tokenizer.json", "vocab.json", "vocabulary.json"})


def _f(path: str, size: int, sha256: str) -> PinnedFile:
    return PinnedFile(path, size, sha256)


# --- Qwen3-TTS ---------------------------------------------------------------

# Files that are byte-identical across all five Qwen3-TTS-12Hz repos.
_QWEN_SHARED = (
    _f("generation_config.json", 245, "f1b90b4513f3b34c62851049e2492d7b4c5940daf1276f89c82b8ef04127f3aa"),
    _f("merges.txt", 1671839, "599bab54075088774b1733fde865d5bd747cbcc7a547c5bc12610e874e26f5e3"),
    _f("preprocessor_config.json", 127, "efdde1022ea9d76928bf7a9cd53139138f5ba2e466e837f08f6105ab1af1c119"),
    _f("speech_tokenizer/config.json", 2336, "ee65bb901c876664ab8707c487157aa1a6ee57c65969b28fb5ec9dc211e68167"),
    _f("speech_tokenizer/configuration.json", 76, "6bc26d64eb5024b4d1dab5a52371958b429256d6c9d59787f1f5294a54e0cebd"),
    _f("speech_tokenizer/model.safetensors", 682293092, "836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258"),
    _f("speech_tokenizer/preprocessor_config.json", 234, "fcb3805e597e786d4067706e602f6688524640f8d3396790e2e09b5942fcbdfb"),
    _f("tokenizer_config.json", 7344, "dc3c31c3bdaedd5016382bb3cbe07323026775ad51f5a4fb564505992ae4a670"),
    _f("vocab.json", 2776833, "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910"),
)

_QWEN_CONFIG_RULES: Mapping[str, ConfigRule] = {
    "config.json": ConfigRule(
        top_level=frozenset({"qwen3_tts"}),
        nested=frozenset({"qwen3_tts_talker", "qwen3_tts_talker_code_predictor"}),
    ),
    "speech_tokenizer/config.json": ConfigRule(
        top_level=frozenset({"qwen3_tts_tokenizer_12hz"}),
    ),
}


def _qwen(key: str, label: str, repo_id: str, revision: str, config: PinnedFile,
          weights: PinnedFile, modes: tuple[str, ...]) -> ModelSpec:
    files = tuple(sorted((config, weights, *_QWEN_SHARED), key=lambda f: f.path))
    return ModelSpec(
        key=key,
        label=label,
        repo_id=repo_id,
        revision=revision,
        files=files,
        config_rules=_QWEN_CONFIG_RULES,
        modes=modes,
    )


QWEN_MODEL_SPECS: dict[str, ModelSpec] = {
    "0.6b": _qwen(
        "0.6b", "Qwen3-TTS 0.6B CustomVoice",
        "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice", "85e237c12c027371202489a0ec509ded67b5e4b5",
        _f("config.json", 4908, "81aca2b6fac304944d8acf345272d8a9a727d5fc2e2e66b222ab4729340c7455"),
        _f("model.safetensors", 1811626576, "bc3c7e785eb961179c25450d1acff03f839e0002f2f3a5aeb67b5735c0fa2adb"),
        ("custom-voice",),
    ),
    "0.6b-base": _qwen(
        "0.6b-base", "Qwen3-TTS 0.6B Base",
        "Qwen/Qwen3-TTS-12Hz-0.6B-Base", "5d83992436eae1d760afd27aff78a71d676296fc",
        _f("config.json", 4494, "2e714c787c8edb98b05432685cddb634add2de4d4e645f653d68251ef72ba011"),
        _f("model.safetensors", 1829344272, "180b3b10eb1c9f1b4db7806d5475bae3071c0243c299d49926bab1da3b6946f6"),
        ("voice-clone",),
    ),
    "1.7b": _qwen(
        "1.7b", "Qwen3-TTS 1.7B CustomVoice",
        "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", "0c0e3051f131929182e2c023b9537f8b1c68adfe",
        _f("config.json", 4908, "17a07f527a1c25ea30b4e023a184482a23d3e279d697b1dc81b1bde498d29cf9"),
        _f("model.safetensors", 3833402552, "38b1d5971bdbd982b561cccec982669a53b0537c3cf5e9bd4778ed07bb2f5137"),
        ("custom-voice",),
    ),
    "1.7b-design": _qwen(
        "1.7b-design", "Qwen3-TTS 1.7B VoiceDesign",
        "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign", "5ecdb67327fd37bb2e042aab12ff7391903235d3",
        _f("config.json", 4421, "aecd2cc4c1fe9edef1cb7ca7c401685a43879ad43f3f9e883f1c6760b61731e0"),
        _f("model.safetensors", 3833402552, "391e8db219f292c515297cdceeb43e4eae67cdde35fa57e79a6a8a532fca0522"),
        ("voice-design",),
    ),
    "1.7b-base": _qwen(
        "1.7b-base", "Qwen3-TTS 1.7B Base",
        "Qwen/Qwen3-TTS-12Hz-1.7B-Base", "fd4b254389122332181a7c3db7f27e918eec64e3",
        _f("config.json", 4494, "b4f01752d15a488abde3e1ab44723ae4f4b9e68a4037257b098b3737893cc1f9"),
        _f("model.safetensors", 3857413744, "38fc7fc51c5e776e840414b6fd443962e9411b9654888fd7913e4da643cb857c"),
        ("voice-clone",),
    ),
}

# --- faster-whisper (CTranslate2) --------------------------------------------

_SYSTRAN_TOKENIZER = _f("tokenizer.json", 2203239, "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab")
_SYSTRAN_VOCABULARY = _f("vocabulary.txt", 459861, "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913")
# large-v3 and large-v3-turbo use 128 mel bins (preprocessor_config.json) and a
# JSON vocabulary instead of vocabulary.txt.
_LARGE_V3_PREPROCESSOR = _f("preprocessor_config.json", 340, "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711")
_LARGE_V3_VOCABULARY = _f("vocabulary.json", 1068114, "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1")


def _whisper(key: str, repo_id: str, revision: str, *files: PinnedFile,
             cache_aliases: tuple[str, ...] = ()) -> ModelSpec:
    return ModelSpec(
        key=key,
        label=f"Whisper {key}",
        repo_id=repo_id,
        revision=revision,
        files=tuple(sorted(files, key=lambda f: f.path)),
        cache_aliases=cache_aliases,
    )


WHISPER_MODEL_SPECS: dict[str, ModelSpec] = {
    "tiny": _whisper(
        "tiny", "Systran/faster-whisper-tiny", "d90ca5fe260221311c53c58e660288d3deb8d356",
        _f("config.json", 2249, "a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8"),
        _f("model.bin", 75538270, "dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1"),
        _SYSTRAN_TOKENIZER, _SYSTRAN_VOCABULARY,
    ),
    "base": _whisper(
        "base", "Systran/faster-whisper-base", "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66",
        _f("config.json", 2309, "56a6d8110d311f19c8f0471e562832c7527f146b567275bfca59fcf7c184da9a"),
        _f("model.bin", 145217532, "d01c3014881c9c6f3133c182f3d2887eb6ca1c789a7538c5c007196857a0a6a9"),
        _SYSTRAN_TOKENIZER, _SYSTRAN_VOCABULARY,
    ),
    "small": _whisper(
        "small", "Systran/faster-whisper-small", "536b0662742c02347bc0e980a01041f333bce120",
        _f("config.json", 2370, "b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828"),
        _f("model.bin", 483546902, "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671"),
        _SYSTRAN_TOKENIZER, _SYSTRAN_VOCABULARY,
    ),
    "medium": _whisper(
        "medium", "Systran/faster-whisper-medium", "08e178d48790749d25932bbc082711ddcfdfbc4f",
        _f("config.json", 2257, "3622a2ddc41ec0e0fd4e68c13c6830f03b90c38d89aaad184de02c8c642cf807"),
        _f("model.bin", 1527906378, "9b45e1009dcc4ab601eff815b61d80e60ce3fd8c74c1a14f4a282258286b51ae"),
        _SYSTRAN_TOKENIZER, _SYSTRAN_VOCABULARY,
    ),
    "large-v3": _whisper(
        "large-v3", "Systran/faster-whisper-large-v3", "edaa852ec7e145841d8ffdb056a99866b5f0a478",
        _f("config.json", 2394, "a9306624f5ec14270a014b647e5c316b6e03a662c369758d1b90697a7b0655b9"),
        _f("model.bin", 3087284237, "69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1"),
        _f("tokenizer.json", 2480617, "6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca"),
        _LARGE_V3_PREPROCESSOR, _LARGE_V3_VOCABULARY,
    ),
    # Systran never published a turbo conversion. mobiuslabsgmbh's repo now
    # redirects to dropbox-dash; both names serve this commit.
    "large-v3-turbo": _whisper(
        "large-v3-turbo", "dropbox-dash/faster-whisper-large-v3-turbo",
        "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf",
        _f("config.json", 2263, "b0253ea6c0d3bea6b1e19e91a02acfd3b53f4467362efcb5a3e6b16c9b3a9b7e"),
        _f("model.bin", 1617884929, "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da"),
        _f("tokenizer.json", 2710337, "297b13372ac43916285644fb9687add3cc62ee2a1adb60da3dc25cc94c1871fd"),
        _LARGE_V3_PREPROCESSOR, _LARGE_V3_VOCABULARY,
        cache_aliases=("mobiuslabsgmbh/faster-whisper-large-v3-turbo",),
    ),
}

WHISPER_PARAMETERS = {
    "tiny": "39M",
    "base": "74M",
    "small": "244M",
    "medium": "769M",
    "large-v3": "1.5B",
    "large-v3-turbo": "809M",
}

# --- Translation (NLLB) ------------------------------------------------------

TRANSLATION_MODEL_SPECS: dict[str, ModelSpec] = {
    "nllb-600m": ModelSpec(
        key="nllb-600m",
        label="NLLB Distilled 600M",
        repo_id="facebook/nllb-200-distilled-600M",
        revision="f8d333a098d19b4fd9a8b18f94170487ad3f821d",
        files=(
            _f("config.json", 846, "f9b4081d3d108e9d06532ea8d92b932c04ed3a15ff2f87e6982f8e14db51fbc5"),
            _f("generation_config.json", 189, "0bb604cdb8392649176935a447ce994128f170a6908c135a17d0e3dfb8113cb2"),
            # The repo has no safetensors at this commit. The pickle is safe to
            # hand to torch.load(weights_only=True) only because its sha256 is
            # pinned here.
            _f("pytorch_model.bin", 2460457927, "c266c2cfd19758b6d09c1fc31ecdf1e485509035f6b51dfe84f1ada83eefcc42"),
            _f("sentencepiece.bpe.model", 4852054, "14bb8dfb35c0ffdea7bc01e56cea38b9e3d5efcdcb9c251d6b40538e1aab555a"),
            _f("tokenizer.json", 17331176, "e316b82de11d0f951f370943b3c438311629547285129b0b81dadabd01bca665"),
            _f("tokenizer_config.json", 564, "d1aa8c3697d3e35674f97b5b7e9c99d22b010f528e80140257d97316be90d044"),
        ),
        config_rules={"config.json": ConfigRule(top_level=frozenset({"m2m_100"}))},
    ),
}


def all_specs() -> list[ModelSpec]:
    return [
        *QWEN_MODEL_SPECS.values(),
        *WHISPER_MODEL_SPECS.values(),
        *TRANSLATION_MODEL_SPECS.values(),
    ]


# ============================================================================
# Local lookup
# ============================================================================


def missing_files(spec: ModelSpec, snapshot_dir: Path) -> list[str]:
    return [f.path for f in spec.files if not (snapshot_dir / f.path).is_file()]


def find_local_snapshot(spec: ModelSpec) -> Optional[Path]:
    """Return the cached snapshot holding every pinned file, without network I/O."""
    from huggingface_hub import snapshot_download

    for repo_id in (spec.repo_id, *spec.cache_aliases):
        try:
            found = snapshot_download(
                repo_id=repo_id,
                revision=spec.revision,
                allow_patterns=spec.allow_patterns,
                local_files_only=True,
            )
        except Exception as exc:  # LocalEntryNotFoundError, or HF_HUB_OFFLINE
            logger.debug("No local snapshot of %s@%s: %s", repo_id, spec.revision[:8], type(exc).__name__)
            continue
        path = Path(found)
        # local_files_only returns the snapshot folder without checking which
        # files are in it, so an interrupted download looks "found".
        if not missing_files(spec, path):
            return path
    return None


# ============================================================================
# Download
# ============================================================================

_CONNECTIVITY_ERROR_NAMES = frozenset({
    "LocalEntryNotFoundError",
    "OfflineModeIsEnabled",
    "ConnectionError",
    "ConnectTimeout",
    "ReadTimeout",
    "Timeout",
    "SSLError",
    "ProxyError",
    "MaxRetryError",
    "NewConnectionError",
    "ConnectError",
    "gaierror",
})


def _exception_chain(exc: BaseException) -> Iterable[BaseException]:
    seen = set()
    current: Optional[BaseException] = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        yield current
        current = current.__cause__ or current.__context__


def _is_connectivity_error(exc: BaseException) -> bool:
    for item in _exception_chain(exc):
        for klass in type(item).__mro__:
            if klass.__name__ in _CONNECTIVITY_ERROR_NAMES:
                return True
    return False


def _size_text(num_bytes: int) -> str:
    if num_bytes >= 1_000_000_000:
        return f"{num_bytes / 1_000_000_000:.1f} GB"
    return f"{max(1, round(num_bytes / 1_000_000))} MB"


def _download_failure(spec: ModelSpec, exc: BaseException) -> ModelUnavailableError:
    if _is_connectivity_error(exc):
        return ModelUnavailableError(
            f"{spec.label} is not downloaded yet and huggingface.co could not be reached. "
            f"Connect to the internet to download it ({_size_text(spec.total_bytes)}) and try again."
        )
    return ModelUnavailableError(
        f"Downloading {spec.label} from huggingface.co failed ({type(exc).__name__}). "
        "Try again later."
    )


def _hub_cache_dir() -> Path:
    from huggingface_hub import constants

    return Path(constants.HF_HUB_CACHE)


def _repo_cache_dir(repo_id: str) -> Path:
    return _hub_cache_dir() / ("models--" + repo_id.replace("/", "--"))


def downloaded_bytes(spec: ModelSpec) -> int:
    """Bytes of the pinned files already on disk, including partial downloads."""
    repo_dir = _repo_cache_dir(spec.repo_id)
    snapshot = repo_dir / "snapshots" / spec.revision
    total = 0
    for pinned in spec.files:
        try:
            total += min((snapshot / pinned.path).stat().st_size, pinned.size)
        except OSError:
            pass
    try:
        with os.scandir(repo_dir / "blobs") as entries:
            for entry in entries:
                if entry.name.endswith(".incomplete"):
                    try:
                        total += entry.stat().st_size
                    except OSError:
                        pass
    except OSError:
        pass
    return min(total, spec.total_bytes)


class _ProgressPoller:
    """Reports byte progress by watching the cache while huggingface_hub downloads.

    huggingface_hub 0.36 does not pass ``tqdm_class`` to the per-file
    downloads, so polling file sizes is the only version-independent way to
    get byte progress.
    """

    def __init__(
        self,
        spec: ModelSpec,
        callback: Optional[ProgressCallback],
        *,
        measure: Optional[Callable[[], int]] = None,
        total: Optional[int] = None,
    ):
        self._spec = spec
        self._callback = callback
        self._measure = measure if measure is not None else (lambda: downloaded_bytes(spec))
        self._total = spec.total_bytes if total is None else int(total)
        self._interval = PROGRESS_POLL_INTERVAL
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def _report(self) -> None:
        if self._callback is None:
            return
        try:
            self._callback(min(self._measure(), self._total), self._total)
        except Exception:  # pragma: no cover - progress must never break a download
            logger.debug("Download progress callback failed", exc_info=True)

    def _run(self) -> None:
        while not self._stop.wait(self._interval):
            self._report()

    def __enter__(self) -> "_ProgressPoller":
        self._report()
        if self._callback is not None:
            self._thread = threading.Thread(target=self._run, name="model-download-progress", daemon=True)
            self._thread.start()
        return self

    def __exit__(self, *exc_info) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
        self._report()


def _disable_hub_progress_bars() -> None:
    # The sidecar's stderr is streamed to the Debug console; tqdm bars there
    # are noise. Byte progress comes from _ProgressPoller instead.
    try:
        from huggingface_hub.utils import disable_progress_bars

        disable_progress_bars()
    except Exception:  # pragma: no cover
        pass


def download_snapshot(spec: ModelSpec, on_progress: Optional[ProgressCallback] = None) -> Path:
    """Download exactly the pinned files at the pinned commit."""
    from huggingface_hub import snapshot_download

    _disable_hub_progress_bars()
    logger.info("Downloading %s (%s@%s)", spec.label, spec.repo_id, spec.revision[:8])
    try:
        with _ProgressPoller(spec, on_progress):
            found = snapshot_download(
                repo_id=spec.repo_id,
                revision=spec.revision,
                allow_patterns=spec.allow_patterns,
            )
    except Exception as exc:
        raise _download_failure(spec, exc) from exc

    path = Path(found)
    missing = missing_files(spec, path)
    if missing:
        # huggingface_hub falls back to a partial cached snapshot when the Hub
        # is unreachable, so this usually means the connection dropped.
        raise ModelUnavailableError(
            f"{spec.label} is not fully downloaded ({len(missing)} file(s) missing) and the "
            "download could not be completed. Check your internet connection and try again."
        )
    return path


def _repair_progress(spec: ModelSpec, paths: list[str]) -> tuple[Callable[[], int], int]:
    """Measure progress of re-downloading ``paths`` only, against their pinned sizes.

    downloaded_bytes() would count the intact files and the corrupt copies
    already on disk, so the bar would start near 100%. Here a file counts as
    done once its cached copy has been replaced (new inode or mtime), and a
    file in flight counts by its ``.incomplete`` blob.
    """
    snapshot = _repo_cache_dir(spec.repo_id) / "snapshots" / spec.revision
    blobs = _repo_cache_dir(spec.repo_id) / "blobs"
    wanted = set(paths)
    pinned = [p for p in spec.files if p.path in wanted]
    total = sum(p.size for p in pinned)

    def identity(path: str):
        try:
            st = (snapshot / path).stat()
        except OSError:
            return None
        return (st.st_ino, st.st_mtime_ns, st.st_size)

    before = {p.path: identity(p.path) for p in pinned}

    def measure() -> int:
        done = 0
        for p in pinned:
            now = identity(p.path)
            if now is not None and now != before[p.path]:
                done += min(now[2], p.size)
        try:
            with os.scandir(blobs) as entries:
                for entry in entries:
                    if entry.name.endswith(".incomplete"):
                        try:
                            done += entry.stat().st_size
                        except OSError:
                            pass
        except OSError:
            pass
        return min(done, total)

    return measure, total


def _redownload_files(
    spec: ModelSpec, paths: list[str], on_progress: Optional[ProgressCallback] = None,
) -> None:
    """Fetch ``paths`` again from the pinned commit, replacing the cached copies.

    Uses snapshot_download rather than hf_hub_download: when the Hub is
    unreachable it fails over to the cache immediately instead of retrying
    with back-off for ~20 s. The caller re-verifies either way.
    """
    from huggingface_hub import snapshot_download

    _disable_hub_progress_bars()
    measure, total = _repair_progress(spec, paths)
    logger.info("Re-downloading %d file(s) of %s (%s)", len(paths), spec.label, _size_text(total))
    try:
        with _ProgressPoller(spec, on_progress, measure=measure, total=total):
            snapshot_download(
                repo_id=spec.repo_id,
                revision=spec.revision,
                allow_patterns=list(paths),
                force_download=True,
            )
    except Exception as exc:
        raise _download_failure(spec, exc) from exc


# ============================================================================
# Integrity
# ============================================================================


def _sha256_file(path: Path) -> str:
    with open(path, "rb") as handle:
        if hasattr(hashlib, "file_digest"):
            return hashlib.file_digest(handle, "sha256").hexdigest()
        digest = hashlib.sha256()
        for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
        return digest.hexdigest()


def _read_marker(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_marker(path: Path, data: dict) -> None:
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        tmp.write_text(json.dumps(data, indent=2, sort_keys=True), encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        logger.debug("Could not write integrity marker", exc_info=True)
        try:
            tmp.unlink()
        except OSError:
            pass


def verify_snapshot(spec: ModelSpec, snapshot_dir: Path) -> list[str]:
    """Return the pinned files that are missing or do not match their sha256.

    Files whose size and mtime match a previous successful check (recorded in
    the integrity marker) are not hashed again.
    """
    marker_path = snapshot_dir / INTEGRITY_MARKER
    marker = _read_marker(marker_path)
    failed: list[str] = []
    changed = False

    for pinned in spec.files:
        file_path = snapshot_dir / pinned.path
        try:
            stat = file_path.stat()  # follows the snapshot symlink to the blob
        except OSError:
            failed.append(pinned.path)
            continue
        if stat.st_size != pinned.size:
            failed.append(pinned.path)
            continue

        entry = marker.get(pinned.path)
        if (
            isinstance(entry, dict)
            and entry.get("sha256") == pinned.sha256
            and entry.get("size") == stat.st_size
            and entry.get("mtime_ns") == stat.st_mtime_ns
        ):
            continue

        if _sha256_file(file_path) != pinned.sha256:
            marker.pop(pinned.path, None)
            failed.append(pinned.path)
            changed = True
            continue

        marker[pinned.path] = {
            "sha256": pinned.sha256,
            "size": stat.st_size,
            "mtime_ns": stat.st_mtime_ns,
        }
        changed = True

    if changed:
        _write_marker(marker_path, marker)
    return failed


# ============================================================================
# Config guard
# ============================================================================

_DENIED_CONFIG_KEYS = frozenset({"trust_remote_code", "auto_map", "keypoint_detector_config"})


def _check_name_or_path(spec: ModelSpec, rel: str, key: str, value, root: Path) -> None:
    if value is None or (isinstance(value, str) and not value.strip()):
        return
    if not isinstance(value, str):
        raise ModelConfigRejected(f"{spec.label}: {rel} has an unexpected value for '{key}'.")
    # transformers treats a relative value as a Hub repo id or a path relative
    # to the process's working directory, never relative to the snapshot. So
    # the only acceptable non-empty value is an absolute path to an existing
    # file or folder inside the pinned snapshot.
    inside = False
    candidate = Path(value)
    if candidate.is_absolute():
        try:
            resolved = candidate.resolve()
            resolved.relative_to(root)
            inside = resolved.exists()
        except (OSError, ValueError):
            inside = False
    if not inside:
        raise ModelConfigRejected(
            f"{spec.label}: {rel} points '{key}' outside the pinned model, so it was not loaded."
        )


def _walk_config(spec: ModelSpec, rel: str, node, rule: ConfigRule, root: Path, depth: int) -> None:
    if isinstance(node, dict):
        for key, value in node.items():
            if key in _DENIED_CONFIG_KEYS:
                raise ModelConfigRejected(
                    f"{spec.label}: {rel} contains '{key}', which could load untrusted code, so it was not loaded."
                )
            if key == "model_type" and depth > 0 and value not in rule.nested:
                raise ModelConfigRejected(
                    f"{spec.label}: {rel} has an unexpected nested model type, so it was not loaded."
                )
            if isinstance(key, str) and key.endswith("_name_or_path"):
                _check_name_or_path(spec, rel, key, value, root)
            _walk_config(spec, rel, value, rule, root, depth + 1)
    elif isinstance(node, list):
        for item in node:
            _walk_config(spec, rel, item, rule, root, depth + 1)


def guard_configs(spec: ModelSpec, snapshot_dir: Path) -> None:
    """Refuse configs that could make transformers load code or other repos."""
    if spec.config_rules is None:
        return
    root = snapshot_dir.resolve()
    for rel in spec.guarded_json_files:
        try:
            data = json.loads((snapshot_dir / rel).read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise ModelConfigRejected(f"{spec.label}: {rel} could not be read as JSON.") from exc
        if not isinstance(data, dict):
            raise ModelConfigRejected(f"{spec.label}: {rel} is not a JSON object.")
        rule = spec.config_rules.get(rel, ConfigRule())
        top_level_type = data.get("model_type")
        if rel in spec.config_rules:
            if top_level_type not in rule.top_level:
                raise ModelConfigRejected(
                    f"{spec.label}: {rel} has an unexpected model type, so it was not loaded."
                )
        elif top_level_type is not None:
            raise ModelConfigRejected(
                f"{spec.label}: {rel} unexpectedly declares a model type, so it was not loaded."
            )
        _walk_config(spec, rel, data, rule, root, depth=0)


# ============================================================================
# Public entry point
# ============================================================================


def resolve_model(
    spec: ModelSpec,
    on_progress: Optional[ProgressCallback] = None,
    on_download_start: Optional[Callable[[], None]] = None,
) -> Path:
    """Return a verified local snapshot directory for ``spec``.

    Makes no network request when every pinned file is already cached and
    intact. Raises ModelUnavailableError (download needed but impossible) or
    ModelIntegrityError (files corrupt or modified, or configs rejected).
    """
    snapshot = find_local_snapshot(spec)
    if snapshot is None:
        if on_download_start is not None:
            on_download_start()
        snapshot = download_snapshot(spec, on_progress)

    failed = verify_snapshot(spec, snapshot)
    if failed:
        logger.warning(
            "%s: %d pinned file(s) failed verification (%s); downloading them again",
            spec.label, len(failed), ", ".join(failed),
        )
        # Start a download session so /download-progress shows the repair;
        # without it the tracker ignores byte updates and the UI looks hung.
        if on_download_start is not None:
            on_download_start()
        try:
            if _is_canonical_snapshot(spec, snapshot):
                _redownload_files(spec, failed, on_progress)
            else:
                # Found under a cache alias (renamed repo): fetch a clean copy
                # under the canonical name instead of patching the alias.
                snapshot = download_snapshot(spec, on_progress)
        except ModelUnavailableError as exc:
            raise ModelIntegrityError(
                f"{spec.label} failed its integrity check ({', '.join(failed)}) and a fresh copy "
                f"could not be downloaded. {exc}"
            ) from exc
        failed = verify_snapshot(spec, snapshot)
        if failed:
            raise ModelIntegrityError(
                f"{spec.label} failed its integrity check ({', '.join(failed)}) and was not loaded. "
                "Connect to the internet so PrivateVoice can download a fresh copy, then try again."
            )

    guard_configs(spec, snapshot)
    return snapshot


def _is_canonical_snapshot(spec: ModelSpec, snapshot: Path) -> bool:
    return snapshot.parent.parent.name == "models--" + spec.repo_id.replace("/", "--")
