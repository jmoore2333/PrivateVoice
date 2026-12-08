"""Tests that run the real libraries where the confirmed bugs lived.

conftest.py mocks numpy, soundfile, librosa, lameenc, torch and qwen_tts in
this process, which hid the resampy failure, the 160 kbps MP3 cap and the
dropped x_vector_only_mode kwarg. Each test here runs a fresh interpreter with
the real packages and is skipped when they are not installed.
"""

from __future__ import annotations

import pytest

from tests.helpers import assert_ok, has_real_module, run_python

needs_audio = pytest.mark.skipif(
    not all(has_real_module(m) for m in ("numpy", "soundfile", "soxr", "lameenc")),
    reason="needs the real audio stack",
)
needs_qwen = pytest.mark.skipif(
    not all(has_real_module(m) for m in ("torch", "qwen_tts", "numpy", "soundfile", "lameenc")),
    reason="needs real torch and qwen_tts",
)


@needs_audio
def test_reference_and_transcription_decoding_with_real_libsndfile():
    code = r'''
import io
import numpy as np, soundfile as sf
from tts_server.audio_io import (decode_reference_audio, decode_for_transcription,
    AudioDecodeError, AudioDurationError, sniff_audio_format)

def encode(seconds, rate, fmt="WAV", channels=1, subtype=None):
    t = np.linspace(0, seconds, int(seconds * rate), endpoint=False)
    tone = 0.3 * np.sin(2 * np.pi * 220 * t).astype(np.float32)
    data = np.stack([tone] * channels, axis=1) if channels > 1 else tone
    buf = io.BytesIO()
    sf.write(buf, data, rate, format=fmt, subtype=subtype)
    return buf.getvalue()

# Stereo 44.1 kHz WAV -> mono float32 at the original rate.
samples, rate = decode_reference_audio(encode(2.0, 44100, channels=2))
assert rate == 44100 and samples.dtype == np.float32 and samples.ndim == 1
assert abs(samples.shape[0] - 88200) <= 1

# FLAC and Ogg are accepted.
for fmt in ("FLAC", "OGG"):
    s, r = decode_reference_audio(encode(1.0, 24000, fmt=fmt, subtype="VORBIS" if fmt == "OGG" else None))
    assert r == 24000 and s.shape[0] > 20000, fmt

# Too short -> 400-style error, too long -> 413-style error.
try:
    decode_reference_audio(encode(0.2, 16000)); raise SystemExit("short accepted")
except AudioDurationError as e:
    assert not e.too_long
try:
    decode_reference_audio(encode(301.0, 8000)); raise SystemExit("long accepted")
except AudioDurationError as e:
    assert e.too_long and "300.0 seconds" in str(e)

# A 75 s recording (longer than the old 60 s cap) still works: whole in ICL
# mode, trimmed to the first 60 s in x-vector mode.
s, r = decode_reference_audio(encode(75.0, 8000))
assert r == 8000 and s.shape[0] == 75 * 8000, s.shape
t, r = decode_reference_audio(encode(75.0, 8000), trim_seconds=60.0)
assert r == 8000 and t.shape[0] == 60 * 8000, t.shape
assert np.array_equal(t, s[:60 * 8000])

# A WAV header that lies about its length cannot make the read unbounded.
long_wav = bytearray(encode(301.0, 8000))
long_wav[40:44] = (0xFFFFFFF0).to_bytes(4, "little")  # data chunk size
try:
    decode_reference_audio(bytes(long_wav)); raise SystemExit("lying header accepted")
except (AudioDurationError, AudioDecodeError):
    pass

# Not audio, or a container the clone path must never hand to FFmpeg.
for blob in (b"not audio at all", b"\x00\x00\x00\x18ftypM4A " + b"\x00" * 64,
             b"\x1a\x45\xdf\xa3" + b"\x00" * 64):
    try:
        decode_reference_audio(blob); raise SystemExit("accepted %r" % blob[:8])
    except AudioDecodeError as e:
        assert "WAV" in str(e)

# Transcription: anything libsndfile reads comes out as 16 kHz mono float32.
out = decode_for_transcription(encode(1.5, 48000, fmt="FLAC", channels=2))
assert out.dtype == np.float32 and abs(out.shape[0] - 24000) <= 2
try:
    decode_for_transcription(encode(601.0, 8000)); raise SystemExit("long transcription accepted")
except AudioDurationError as e:
    assert e.too_long
assert sniff_audio_format(b"ID3\x04" + b"\x00" * 20) == "mp3"
print("ok")
'''
    assert "ok" in assert_ok(run_python(code))


@needs_qwen
def test_wav_resampling_bit_depth_and_mp3_bitrate_with_real_encoders():
    code = r'''
import io
import numpy as np, soundfile as sf
from tts_server.inference import TTSModel

t = np.linspace(0, 1.0, 24000, endpoint=False)
audio = (0.4 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
m = TTSModel()

# Every non-native rate used to fail (kaiser_best needs resampy).
for rate in (8000, 16000, 22050, 44100, 48000):
    for depth, subtype in ((16, "PCM_16"), (24, "PCM_24"), (32, "PCM_32")):
        data, media = m.audio_to_format(audio, 24000, "wav", target_sample_rate=rate, bit_depth=depth)
        info = sf.info(io.BytesIO(data))
        assert media == "audio/wav" and info.samplerate == rate and info.subtype == subtype, (rate, depth)
        assert abs(info.frames - rate) <= 2

# MP3: parse the first frame header.
V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
RATES = {3: (44100, 48000, 32000), 2: (22050, 24000, 16000)}

def first_frame(data):
    i = 0
    if data[:3] == b"ID3":
        size = (data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9]
        i = 10 + size
    while not (data[i] == 0xFF and data[i + 1] & 0xE0 == 0xE0):
        i += 1
    b1, b2 = data[i + 1], data[i + 2]
    version = (b1 >> 3) & 3
    bitrate = (V1 if version == 3 else V2)[b2 >> 4]
    rate = RATES[version][(b2 >> 2) & 3]
    return version, bitrate, rate

for requested, version, rate in ((128, 2, 24000), (192, 3, 48000), (256, 3, 48000), (320, 3, 48000)):
    data, media = m.audio_to_format(audio, 24000, "mp3", mp3_bitrate=requested)
    assert media == "audio/mpeg"
    got = first_frame(data)
    assert got == (version, requested, rate), (requested, got)
print("ok")
'''
    assert "ok" in assert_ok(run_python(code, timeout=300))


@needs_qwen
def test_voice_clone_forwards_x_vector_mode_to_the_real_qwen_signature():
    code = r'''
import io
from types import SimpleNamespace
from unittest.mock import create_autospec
import numpy as np, soundfile as sf
from qwen_tts import Qwen3TTSModel
from tts_server.inference import TTSModel

def wav(seconds=1.0, rate=16000):
    buf = io.BytesIO()
    t = np.linspace(0, seconds, int(seconds * rate), endpoint=False)
    sf.write(buf, (0.3 * np.sin(2 * np.pi * 200 * t)).astype(np.float32), rate, format="WAV")
    return buf.getvalue()

for xvec in (True, False):
    m = TTSModel()
    fake = create_autospec(Qwen3TTSModel, instance=True)  # rejects unknown kwargs
    fake.generate_voice_clone.return_value = ([np.zeros(2400, dtype=np.float32)], 24000)
    m.model, m.config, m.model_id, m._loaded = fake, SimpleNamespace(device="cpu"), "0.6b-base", True
    m.generate_voice_clone(text="hello", reference_audio=wav(), reference_text="the transcript",
                           x_vector_only_mode=xvec)
    kwargs = fake.generate_voice_clone.call_args.kwargs
    assert kwargs["x_vector_only_mode"] is xvec, kwargs
    assert kwargs["ref_text"] == (None if xvec else "the transcript")
    ref_audio, ref_rate = kwargs["ref_audio"]
    assert ref_rate == 16000 and ref_audio.dtype == np.float32

    # A 75 s reference (a long recording or saved profile) is accepted: whole
    # in ICL mode, where the transcript must match, trimmed to 60 s in x-vector.
    m.generate_voice_clone(text="hello", reference_audio=wav(75.0, 8000),
                           reference_text="the transcript", x_vector_only_mode=xvec)
    ref_audio, ref_rate = fake.generate_voice_clone.call_args.kwargs["ref_audio"]
    assert ref_rate == 8000 and ref_audio.shape[0] == (60 if xvec else 75) * 8000, ref_audio.shape

# Custom voice and voice design kwargs also match the real signatures.
m = TTSModel()
fake = create_autospec(Qwen3TTSModel, instance=True)
fake.generate_custom_voice.return_value = ([np.zeros(10, dtype=np.float32)], 24000)
fake.generate_voice_design.return_value = ([np.zeros(10, dtype=np.float32)], 24000)
m.model, m.config, m.model_id, m._loaded = fake, SimpleNamespace(device="cpu"), "0.6b", True
m.generate_custom_voice(text="hi", speaker="serena", instruction="calm")
m.model_id = "1.7b-design"
m.generate_voice_design(text="hi", voice_description="warm")
print("ok")
'''
    assert "ok" in assert_ok(run_python(code, timeout=300))


@needs_qwen
def test_talker_hook_cancels_mid_generation_and_trims_mps_cache():
    code = r'''
import threading, time
from types import SimpleNamespace
import numpy as np, torch
import tts_server.inference as inf
from tts_server.inference import TTSModel
from tts_server.operations import OperationCancelled

talker = torch.nn.Linear(4, 4)
steps = {"n": 0}

def fake_generate(**kwargs):
    x = torch.zeros(1, 4)
    for _ in range(2000):          # ~10 s if never cancelled
        talker(x)
        steps["n"] += 1
        time.sleep(0.005)
    return [np.zeros(10, dtype=np.float32)], 24000

m = TTSModel()
m.model = SimpleNamespace(model=SimpleNamespace(talker=talker), generate_custom_voice=fake_generate)
m.config, m.model_id, m._loaded = SimpleNamespace(device="cpu"), "0.6b", True
m._install_generation_hook()
assert m._hook_handle is not None

cancel = threading.Event()
threading.Timer(0.2, cancel.set).start()
start = time.monotonic()
try:
    m.generate_custom_voice(text="hi", cancel_event=cancel)
    raise SystemExit("not cancelled")
except OperationCancelled:
    pass
assert time.monotonic() - start < 1.0
assert steps["n"] < 200, steps

# The next request, with a fresh event, runs to the end of its loop.
steps["n"] = 0
m.model.generate_custom_voice = lambda **kw: ([np.zeros(10, dtype=np.float32)], 24000)
m.generate_custom_voice(text="hi", cancel_event=threading.Event())

# On MPS the hook empties the allocator cache every 25 steps.
cleared = []
orig = torch.mps.empty_cache
torch.mps.empty_cache = lambda: cleared.append(1)
try:
    m.config = SimpleNamespace(device="mps")
    m._install_generation_hook()
    m._generation_hook_steps = 0
    def gen100(**kw):
        x = torch.zeros(1, 4)
        for _ in range(100):
            talker(x)
        return [np.zeros(10, dtype=np.float32)], 24000
    m.model.generate_custom_voice = gen100
    inf.synchronize_device = lambda device: None
    m.generate_custom_voice(text="hi")
finally:
    torch.mps.empty_cache = orig
assert len(cleared) == 100 // inf.MPS_CACHE_CLEAR_INTERVAL, cleared

m.unload()
assert m._hook_handle is None
print("ok")
'''
    assert "ok" in assert_ok(run_python(code, timeout=300))


@needs_qwen
def test_long_text_is_generated_as_several_takes_with_one_clone_prompt():
    code = r'''
import io, threading
from types import SimpleNamespace
from unittest.mock import create_autospec
import numpy as np, soundfile as sf
from qwen_tts import Qwen3TTSModel
from tts_server.inference import TTSModel, TAKE_GAP_SECONDS, split_for_synthesis
from tts_server.operations import OperationCancelled

buf = io.BytesIO()
sf.write(buf, np.zeros(16000, dtype=np.float32) + 0.1, 16000, format="WAV")
ref = buf.getvalue()
text = " ".join(["This is one sentence of a long chapter that goes on."] * 30)
takes = split_for_synthesis(text)
assert len(takes) >= 4

m = TTSModel()
fake = create_autospec(Qwen3TTSModel, instance=True)
fake.create_voice_clone_prompt.return_value = ["PROMPT"]
fake.generate_voice_clone.side_effect = lambda **kw: ([np.ones(2400, dtype=np.float32) * 0.5], 24000)
m.model, m.config, m.model_id, m._loaded = fake, SimpleNamespace(device="cpu"), "0.6b-base", True
data, _ = m.generate_voice_clone(text=text, reference_audio=ref, reference_text="ref words",
                                 x_vector_only_mode=True)
fake.create_voice_clone_prompt.assert_called_once()
assert fake.create_voice_clone_prompt.call_args.kwargs["x_vector_only_mode"] is True
assert fake.generate_voice_clone.call_count == len(takes)
for call, take in zip(fake.generate_voice_clone.call_args_list, takes):
    assert call.kwargs == {"text": take, "language": "english", "voice_clone_prompt": ["PROMPT"]}
info = sf.info(io.BytesIO(data))
expected = len(takes) * 2400 + (len(takes) - 1) * int(24000 * TAKE_GAP_SECONDS)
assert info.frames == expected, (info.frames, expected)

# Custom voice: one call per take; cancel between takes stops the rest.
fake = create_autospec(Qwen3TTSModel, instance=True)
cancel = threading.Event()
def gen(**kw):
    cancel.set()  # cancelled while the first take runs
    return [np.zeros(100, dtype=np.float32)], 24000
fake.generate_custom_voice.side_effect = gen
m.model, m.model_id = fake, "0.6b"
try:
    m.generate_custom_voice(text=text, cancel_event=cancel)
    raise SystemExit("not cancelled")
except OperationCancelled:
    pass
assert fake.generate_custom_voice.call_count == 1
print("ok")
'''
    assert "ok" in assert_ok(run_python(code, timeout=300))
