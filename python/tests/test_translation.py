"""Translation chunking and source-language detection (no model needed)."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from tts_server import translation as tr


class CharTokenizer:
    """One token per non-space character: a pessimistic stand-in for NLLB."""

    unk_token_id = 3

    def __init__(self):
        self.src_lang = None

    def __call__(self, text, add_special_tokens=True, **kwargs):
        if isinstance(text, list):
            ids = [[1] * len(t.replace(" ", "")) for t in text]
            return {"input_ids": ids}
        return {"input_ids": [1] * len(text.replace(" ", ""))}

    def convert_tokens_to_ids(self, token):
        return 42

    def batch_decode(self, generated, skip_special_tokens=True):
        return list(generated)


@pytest.mark.parametrize("text,expected", [
    ("Der Hund ist nicht im Haus, und die Katze schläft.", "german"),
    ("Le chat est dans la maison et il dort avec nous.", "french"),
    ("El perro está en la casa y no quiere salir con nosotros.", "spanish"),
    ("O cachorro não está em casa, mas eu estou com você.", "portuguese"),
    ("Il cane è nella casa e non vuole uscire con me.", "italian"),
    ("The dog is in the house and it is sleeping with you.", "english"),
    ("这是一个测试。", "chinese"),
    ("これはテストです。", "japanese"),
    ("이것은 테스트입니다.", "korean"),
    ("Это тест.", "russian"),
])
def test_auto_detect_distinguishes_latin_languages(text, expected):
    assert tr._detect_source_language(text) == expected


def test_chunks_cover_all_text_and_respect_the_token_budget():
    tok = CharTokenizer()
    sentence = "这是一个很长的句子，用来测试分块。"
    paragraph = sentence * 120  # ~2000 characters, no spaces
    chunks = tr._chunk_paragraph(paragraph, tok, joiner="", max_tokens=400)
    assert len(chunks) > 1
    assert "".join(chunks) == paragraph  # nothing dropped
    assert all(len(c.replace(" ", "")) <= 400 for c in chunks)


def test_oversized_sentence_without_punctuation_is_split_not_truncated():
    tok = CharTokenizer()
    text = "字" * 1500
    chunks = tr._chunk_paragraph(text, tok, joiner="", max_tokens=400)
    assert "".join(chunks) == text
    assert all(len(c) <= 400 for c in chunks)


def _loaded_translator(outputs_per_call):
    t = tr.LocalTranslator()
    t._tokenizer = CharTokenizer()
    model = MagicMock()
    calls = []

    def generate(**kwargs):
        batch = kwargs["input_ids"]
        calls.append(len(batch))
        return [f"T{len(calls)}-{i}" for i in range(len(batch))]

    model.generate.side_effect = generate
    t._model = model
    t._loaded = True
    return t, calls


def test_long_input_is_translated_in_full_in_bounded_batches(monkeypatch):
    t, calls = _loaded_translator(None)
    text = ("这是第一句。" * 80 + "\n") * 3
    result = t.translate_text(text, target_language="english", source_language="chinese")
    assert sum(calls) > 3  # several chunks per paragraph, none truncated
    assert max(calls) <= tr.MAX_CHUNKS_PER_BATCH
    assert result.source_language == "chinese"
    assert len(result.text.split("\n")) == 3


def test_detected_match_still_translates_but_explicit_match_skips():
    t, calls = _loaded_translator(None)
    out = t.translate_text("Der Hund ist nicht im Haus.", target_language="english")
    assert calls, "auto-detected German must be translated to English"
    assert out.source_language == "german"

    t, calls = _loaded_translator(None)
    out = t.translate_text("Hello there.", target_language="english", source_language="english")
    assert not calls
    assert out.text == "Hello there."
