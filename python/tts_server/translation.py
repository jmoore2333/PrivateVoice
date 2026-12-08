"""Local text translation for PrivateVoice (transformers/NLLB)."""

from __future__ import annotations

import gc
import logging
import re
import threading
from dataclasses import dataclass
from typing import Any, Optional

import torch

from .download_tracker import get_download_tracker
from .model_registry import TRANSLATION_MODEL_SPECS, resolve_model

logger = logging.getLogger("tts_server")


TRANSLATION_MODELS = {
    key: {
        "model_id": spec.repo_id,
        "label": spec.label,
        "parameters": "600M",
        # From the pinned file sizes: 2.48 GB (the old 1300 MB estimate was wrong).
        "download_size_mb": spec.download_size_mb,
    }
    for key, spec in TRANSLATION_MODEL_SPECS.items()
}

DEFAULT_TRANSLATION_MODEL_KEY = "nllb-600m"

# UI language names -> NLLB language codes
LANGUAGE_TO_NLLB = {
    "english": "eng_Latn",
    "chinese": "zho_Hans",
    "japanese": "jpn_Jpan",
    "korean": "kor_Hang",
    "german": "deu_Latn",
    "french": "fra_Latn",
    "russian": "rus_Cyrl",
    "portuguese": "por_Latn",
    "spanish": "spa_Latn",
    "italian": "ita_Latn",
}

# Languages written without spaces between sentences.
_UNSPACED_LANGUAGES = frozenset({"chinese", "japanese"})

# NLLB is a sentence-level model with a 1024-token window. Inputs are split
# into sentence-aligned chunks of at most this many tokens instead of being
# silently truncated at 512 tokens (which dropped ~70% of a 2000-character
# Chinese text).
MAX_CHUNK_TOKENS = 400
# Chunks translated per generate() call; bounds peak memory.
MAX_CHUNKS_PER_BATCH = 8
_MAX_NEW_TOKENS = 1000


@dataclass
class TranslationResult:
    text: str
    source_language: str
    target_language: str


def _normalize_language(language: Optional[str]) -> str:
    normalized = (language or "").strip().lower()
    if normalized in ("", "auto", "auto-detect"):
        return "auto"
    if normalized not in LANGUAGE_TO_NLLB:
        raise ValueError(
            f"Unsupported language: {language}. "
            f"Available: {sorted(LANGUAGE_TO_NLLB.keys())}"
        )
    return normalized


def _normalize_model_key(model_key: Optional[str]) -> str:
    normalized = (model_key or "").strip().lower()
    if not normalized:
        return DEFAULT_TRANSLATION_MODEL_KEY
    if normalized not in TRANSLATION_MODELS:
        raise ValueError(
            f"Unsupported translation model: {model_key}. "
            f"Available: {sorted(TRANSLATION_MODELS.keys())}"
        )
    return normalized


# Frequent function words and characteristic letters for the Latin-script
# languages the app supports. A vote is enough to tell them apart in practice;
# NLLB itself copes with a wrong source tag far better than with being skipped.
_LATIN_STOPWORDS = {
    "english": {"the", "and", "is", "are", "was", "were", "of", "to", "in", "that", "it", "with",
                "for", "you", "this", "have", "be", "not", "on", "at", "but", "they", "we", "i"},
    "german": {"der", "die", "das", "und", "ist", "nicht", "ein", "eine", "ich", "sie", "es", "mit",
               "zu", "den", "auf", "von", "für", "sich", "auch", "dem", "wir", "sind", "wie", "aber"},
    "french": {"le", "la", "les", "et", "est", "une", "des", "du", "pas", "je", "que", "qui", "dans",
               "pour", "sur", "avec", "ce", "il", "elle", "nous", "vous", "au", "mais", "sont"},
    "spanish": {"el", "la", "los", "las", "y", "es", "una", "que", "del", "en", "por", "para", "con",
                "no", "se", "su", "lo", "como", "pero", "está", "muy", "son", "yo", "un"},
    "portuguese": {"o", "os", "as", "e", "é", "um", "uma", "que", "do", "da", "em", "para", "com",
                   "não", "se", "por", "mais", "como", "mas", "está", "são", "eu", "você", "no"},
    "italian": {"il", "lo", "gli", "le", "e", "è", "un", "una", "che", "di", "del", "della", "in",
                "per", "con", "non", "si", "sono", "ma", "come", "anche", "io", "questo", "molto"},
}
_LATIN_LETTERS = {
    "german": "äöüß",
    "french": "éèêëàâçœîôùû",
    "spanish": "ñ¿¡áíóú",
    "portuguese": "ãõçâêôá",
    "italian": "àèìòù",
}
_WORD_RE = re.compile(r"[^\W\d_]+", re.UNICODE)


def _detect_latin_language(text: str) -> str:
    words = [w.lower() for w in _WORD_RE.findall(text)]
    lowered = text.lower()
    scores = {}
    for language, stopwords in _LATIN_STOPWORDS.items():
        score = sum(1 for w in words if w in stopwords)
        score += 2 * sum(lowered.count(ch) for ch in _LATIN_LETTERS.get(language, ""))
        scores[language] = score
    best = max(scores, key=lambda lang: (scores[lang], lang == "english"))
    return best if scores[best] > 0 else "english"


def _detect_source_language(text: str) -> str:
    """Script-based detection, with a stopword vote for Latin-script text."""
    if re.search(r"[가-힯]", text):
        return "korean"
    if re.search(r"[぀-ヿ]", text):
        return "japanese"
    if re.search(r"[一-鿿]", text):
        return "chinese"
    if re.search(r"[Ѐ-ӿ]", text):
        return "russian"
    return _detect_latin_language(text)


def _resolve_bos_token_id(tokenizer: Any, language_code: str) -> int:
    """Resolve BOS token ID across tokenizer variants."""
    mapping = getattr(tokenizer, "lang_code_to_id", None)
    if isinstance(mapping, dict):
        token_id = mapping.get(language_code)
        if token_id is not None and int(token_id) >= 0:
            return int(token_id)

    get_lang_id = getattr(tokenizer, "get_lang_id", None)
    if callable(get_lang_id):
        token_id = get_lang_id(language_code)
        if token_id is not None and int(token_id) >= 0:
            return int(token_id)

    convert_tokens_to_ids = getattr(tokenizer, "convert_tokens_to_ids", None)
    if callable(convert_tokens_to_ids):
        token_id = convert_tokens_to_ids(language_code)
        unk_token_id = getattr(tokenizer, "unk_token_id", None)
        if (
            token_id is not None
            and int(token_id) >= 0
            and (unk_token_id is None or int(token_id) != int(unk_token_id))
        ):
            return int(token_id)

    raise RuntimeError(f"Tokenizer cannot resolve target language token: {language_code}")


# ---------------------------------------------------------------------------
# Chunking
# ---------------------------------------------------------------------------

_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?…;؟])\s+|(?<=[。！？；])")
_CLAUSE_SPLIT_RE = re.compile(r"(?<=[,，、:：])\s*")


def _count_tokens(tokenizer: Any, text: str) -> int:
    encoded = tokenizer(text, add_special_tokens=False)
    ids = encoded["input_ids"] if isinstance(encoded, dict) or hasattr(encoded, "keys") else encoded
    return len(ids)


def _split_sentences(paragraph: str) -> list[str]:
    return [part.strip() for part in _SENTENCE_SPLIT_RE.split(paragraph) if part and part.strip()]


def _split_oversized(piece: str, tokenizer: Any, max_tokens: int) -> list[str]:
    """Split one sentence that alone exceeds ``max_tokens``."""
    if _count_tokens(tokenizer, piece) <= max_tokens:
        return [piece]
    clauses = [c for c in _CLAUSE_SPLIT_RE.split(piece) if c.strip()]
    if len(clauses) > 1:
        out: list[str] = []
        for clause in clauses:
            out.extend(_split_oversized(clause, tokenizer, max_tokens))
        return out
    words = piece.split()
    if len(words) > 1:
        half = len(words) // 2
        return (_split_oversized(" ".join(words[:half]), tokenizer, max_tokens)
                + _split_oversized(" ".join(words[half:]), tokenizer, max_tokens))
    if len(piece) > 1:  # unspaced script: split by characters
        half = len(piece) // 2
        return (_split_oversized(piece[:half], tokenizer, max_tokens)
                + _split_oversized(piece[half:], tokenizer, max_tokens))
    return [piece]


def _chunk_paragraph(paragraph: str, tokenizer: Any, joiner: str,
                     max_tokens: int = MAX_CHUNK_TOKENS) -> list[str]:
    pieces: list[str] = []
    for sentence in _split_sentences(paragraph):
        pieces.extend(_split_oversized(sentence, tokenizer, max_tokens))

    chunks: list[str] = []
    current: list[str] = []
    current_tokens = 0
    for piece in pieces:
        tokens = _count_tokens(tokenizer, piece)
        if current and current_tokens + tokens > max_tokens:
            chunks.append(joiner.join(current))
            current, current_tokens = [], 0
        current.append(piece)
        current_tokens += tokens
    if current:
        chunks.append(joiner.join(current))
    return chunks


def _sequence_length(encoded: Any) -> int:
    ids = encoded["input_ids"]
    shape = getattr(ids, "shape", None)
    if shape is not None and len(shape) >= 2:
        return int(shape[1])
    return max((len(row) for row in ids), default=0)


class LocalTranslator:
    """Lazy-loaded local translator using a single multilingual NLLB model."""

    def __init__(self, model_key: str = DEFAULT_TRANSLATION_MODEL_KEY):
        resolved_model_key = _normalize_model_key(model_key)
        self.model_key = resolved_model_key
        self.model_id = TRANSLATION_MODELS[resolved_model_key]["model_id"]
        self._model = None
        self._tokenizer = None
        self._loaded = False
        self._lock = threading.RLock()

    @property
    def is_loaded(self) -> bool:
        return self._loaded

    def _release_model(self) -> None:
        if self._model is not None:
            del self._model
        if self._tokenizer is not None:
            del self._tokenizer
        self._model = None
        self._tokenizer = None
        self._loaded = False

    def load(self, model_key: Optional[str] = None) -> None:
        resolved_model_key = _normalize_model_key(model_key or self.model_key)
        spec = TRANSLATION_MODEL_SPECS[resolved_model_key]

        if self._loaded and self.model_key == resolved_model_key:
            return

        with self._lock:
            if self._loaded and self.model_key == resolved_model_key:
                return

            tracker = get_download_tracker()
            try:
                local_path = resolve_model(
                    spec,
                    on_progress=tracker.set_bytes,
                    on_download_start=lambda: tracker.start_session(
                        file_name=spec.label, total_bytes=spec.total_bytes
                    ),
                )
            except Exception as exc:
                if tracker.is_downloading():
                    tracker.error(str(exc))
                raise
            if tracker.is_downloading():
                tracker.complete_download()

            if self._loaded:
                self._release_model()
                gc.collect()

            from transformers import AutoModelForSeq2SeqLM, AutoTokenizer

            logger.info("Loading translation model: %s", spec.label)
            # From the verified local directory: transformers then makes no Hub
            # calls (no model_info for the >100k-vocab tokenizer patch, no
            # safetensors auto-conversion thread) and works offline.
            self._tokenizer = AutoTokenizer.from_pretrained(str(local_path), local_files_only=True)
            self._model = AutoModelForSeq2SeqLM.from_pretrained(
                str(local_path),
                local_files_only=True,
                use_safetensors=False,  # only the pinned, hash-checked .bin
            )
            self._model.eval()
            self.model_key = resolved_model_key
            self.model_id = spec.repo_id
            self._loaded = True
            logger.info("Translation model loaded")

    def unload(self) -> None:
        with self._lock:
            self._release_model()

        gc.collect()
        logger.info("Translation model unloaded")

    def _translate_chunks(self, chunks: list[str], forced_bos_token_id: int) -> list[str]:
        tokenizer = self._tokenizer
        model = self._model
        results: list[str] = []
        for start in range(0, len(chunks), MAX_CHUNKS_PER_BATCH):
            batch = chunks[start:start + MAX_CHUNKS_PER_BATCH]
            encoded = tokenizer(
                batch,
                return_tensors="pt",
                padding=True,
                truncation=True,
                max_length=1024,  # never reached: chunks are <= MAX_CHUNK_TOKENS
            )
            input_tokens = _sequence_length(encoded)
            with torch.no_grad():
                generated = model.generate(
                    **encoded,
                    forced_bos_token_id=forced_bos_token_id,
                    max_new_tokens=min(_MAX_NEW_TOKENS, 2 * input_tokens + 16),
                )
            results.extend(item.strip() for item in tokenizer.batch_decode(generated, skip_special_tokens=True))
        return results

    def translate_text(
        self,
        text: str,
        target_language: str,
        source_language: str = "auto",
    ) -> TranslationResult:
        if not text or not text.strip():
            raise ValueError("Text cannot be empty")

        target = _normalize_language(target_language)
        if target == "auto":
            raise ValueError("Target language cannot be Auto")

        requested_source = _normalize_language(source_language)
        source = requested_source if requested_source != "auto" else _detect_source_language(text)

        # Skip the model only when the user said the text is already in the
        # target language. A detected match may be a misdetection.
        if requested_source != "auto" and source == target:
            return TranslationResult(
                text=text.strip(),
                source_language=source,
                target_language=target,
            )

        with self._lock:
            if not self._loaded or self._model is None or self._tokenizer is None:
                raise RuntimeError("Translation model not loaded")

            tokenizer = self._tokenizer
            tokenizer.src_lang = LANGUAGE_TO_NLLB[source]
            forced_bos = _resolve_bos_token_id(tokenizer, LANGUAGE_TO_NLLB[target])
            source_joiner = "" if source in _UNSPACED_LANGUAGES else " "
            target_joiner = "" if target in _UNSPACED_LANGUAGES else " "

            translated_lines = []
            for line in text.strip().split("\n"):
                if not line.strip():
                    translated_lines.append("")
                    continue
                chunks = _chunk_paragraph(line.strip(), tokenizer, source_joiner)
                outputs = self._translate_chunks(chunks, forced_bos)
                translated_lines.append(target_joiner.join(o for o in outputs if o))

        translated = "\n".join(translated_lines).strip()
        if not translated:
            translated = text.strip()

        return TranslationResult(
            text=translated,
            source_language=source,
            target_language=target,
        )


_translator: Optional[LocalTranslator] = None


def get_local_translator() -> LocalTranslator:
    global _translator
    if _translator is None:
        _translator = LocalTranslator()
    return _translator
