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
