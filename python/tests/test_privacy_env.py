"""Privacy environment defaults set by ``tts_server/__init__.py`` (contract C1).

Each check runs in a fresh interpreter: the variables only matter if they are
in place before onnxruntime, huggingface_hub or transformers are imported.
"""

import json

import pytest

from .helpers import assert_ok, clean_env, has_real_module, run_python

_DUMP_ENV = """
import json, os
import tts_server
names = [
    "ORT_DISABLE_TELEMETRY", "HF_HUB_DISABLE_TELEMETRY", "HF_HUB_DISABLE_IMPLICIT_TOKEN",
    "DISABLE_SAFETENSORS_CONVERSION", "DO_NOT_TRACK", "GRADIO_ANALYTICS_ENABLED",
    "HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HF_TOKEN_PATH",
]
print(json.dumps({name: os.environ.get(name) for name in names}))
"""


def _env_after_import(**preset: str) -> dict:
    return json.loads(assert_ok(run_python(_DUMP_ENV, env=clean_env(**preset))))


def test_defaults_are_set_on_import():
    env = _env_after_import()
    assert env["ORT_DISABLE_TELEMETRY"] == "1"
    assert env["HF_HUB_DISABLE_TELEMETRY"] == "1"
    assert env["HF_HUB_DISABLE_IMPLICIT_TOKEN"] == "1"
    # transformers only honours the exact string "true".
    assert env["DISABLE_SAFETENSORS_CONVERSION"] == "true"
    assert env["DO_NOT_TRACK"] == "1"
    assert env["GRADIO_ANALYTICS_ENABLED"] == "False"


def test_ort_telemetry_cannot_be_re_enabled_by_the_environment():
    env = _env_after_import(ORT_DISABLE_TELEMETRY="0")
    assert env["ORT_DISABLE_TELEMETRY"] == "1"


def test_hub_tokens_are_dropped():
    env = _env_after_import(
        HF_TOKEN="hf_dummy_value",
        HUGGING_FACE_HUB_TOKEN="hf_dummy_value",
        HF_TOKEN_PATH="/nonexistent/token",
    )
    assert env["HF_TOKEN"] is None
    assert env["HUGGING_FACE_HUB_TOKEN"] is None
    assert env["HF_TOKEN_PATH"] is None


def test_version_still_exported():
    out = assert_ok(run_python("import tts_server; print(tts_server.__version__)"))
    assert out.strip().count(".") == 2


@pytest.mark.skipif(not has_real_module("huggingface_hub"), reason="huggingface_hub not installed")
def test_huggingface_hub_sees_the_opt_outs():
    code = """
import tts_server
from huggingface_hub import constants
from huggingface_hub.utils import get_token_to_send
assert constants.HF_HUB_DISABLE_TELEMETRY is True, constants.HF_HUB_DISABLE_TELEMETRY
assert constants.HF_HUB_DISABLE_IMPLICIT_TOKEN is True
assert get_token_to_send(None) is None
print("ok")
"""
    assert assert_ok(run_python(code, env=clean_env(HF_TOKEN="hf_dummy_value"))).strip() == "ok"
