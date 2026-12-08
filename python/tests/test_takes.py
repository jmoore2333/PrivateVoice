"""Sentence chunking of long text into takes (tts_server.inference)."""

from tts_server.inference import MAX_TAKE_WEIGHT, _take_weight, split_for_synthesis


def test_short_text_is_one_take():
    assert split_for_synthesis("  Hello there. How are you?  ") == ["Hello there. How are you?"]


def test_long_english_is_split_at_sentences_and_keeps_every_word():
    sentence = "The quick brown fox jumps over the lazy dog near the quiet river bank."
    text = " ".join([sentence] * 25)  # ~1800 characters
    takes = split_for_synthesis(text)
    assert len(takes) > 1
    assert all(_take_weight(t) <= MAX_TAKE_WEIGHT for t in takes)
    assert all(t.endswith(".") for t in takes)  # whole sentences
    assert " ".join(takes).split() == text.split()


def test_cjk_is_weighted_and_rejoined_without_spaces():
    text = "这是一个用来测试分段的中文句子。" * 40
    takes = split_for_synthesis(text)
    assert len(takes) > 1
    assert "".join(takes) == text
    assert all(_take_weight(t) <= MAX_TAKE_WEIGHT for t in takes)


def test_sentence_longer_than_a_take_is_split_at_clauses_then_words():
    text = ", ".join(["one two three four five six seven eight nine ten"] * 12) + "."
    takes = split_for_synthesis(text)
    assert len(takes) > 1
    assert all(_take_weight(t) <= MAX_TAKE_WEIGHT for t in takes)
    assert " ".join(takes).split() == text.split()


def test_newlines_separate_takes_and_nothing_is_lost():
    lines = ["Line number %d has some words in it." % i for i in range(60)]
    takes = split_for_synthesis("\n".join(lines))
    assert " ".join(takes).split() == " ".join(lines).split()


def test_korean_keeps_spaces_between_sentences_and_clauses():
    sentence = "안녕하세요. 오늘은 날씨가 정말 좋습니다. "
    text = (sentence * 12).strip()
    takes = split_for_synthesis(text)
    assert len(takes) > 1
    assert all(_take_weight(t) <= MAX_TAKE_WEIGHT for t in takes)
    assert all(".안" not in t for t in takes)  # sentence space kept inside a take
    assert " ".join(takes) == text

    clause = "그는 아침 일찍 일어나서 공원을 오래 산책했고"
    text = ", ".join([clause] * 12) + "."
    takes = split_for_synthesis(text)
    assert len(takes) > 1
    assert all(",그" not in t for t in takes)  # clause space kept too
    assert " ".join(takes) == text


def test_japanese_is_rejoined_without_spaces():
    text = "これは長い文章を分割するためのテストです。" * 30
    takes = split_for_synthesis(text)
    assert len(takes) > 1
    assert "".join(takes) == text
    assert all(" " not in t for t in takes)


def test_mixed_english_and_chinese_keeps_the_original_space():
    text = " ".join(["This is an English sentence. 这是一个中文句子。"] * 20)
    takes = split_for_synthesis(text)
    assert len(takes) > 1
    assert all(".这" not in t and "。T" not in t for t in takes)
    assert " ".join(takes).split() == text.split()
