"""PrivateVoice TTS Server for Apple Silicon."""

# Privacy defaults. This block must stay first: onnxruntime, huggingface_hub
# and transformers read these variables when they are imported, and this
# package __init__ runs before tts_server.main or tts_server.inference import
# any of them.
import os as _os

# onnxruntime >= 1.29 sends Microsoft 1DS telemetry unless this is set. It is a
# plain assignment, not setdefault, so an inherited "0" cannot re-enable it.
_os.environ["ORT_DISABLE_TELEMETRY"] = "1"

for _name, _value in (
    ("HF_HUB_DISABLE_TELEMETRY", "1"),
    # Never send a token huggingface_hub finds on its own (env or token file).
    # Every model PrivateVoice uses is public.
    ("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1"),
    # transformers otherwise starts a background thread that downloads a
    # converted .safetensors from a bot pull request for .bin-only repos.
    ("DISABLE_SAFETENSORS_CONVERSION", "true"),
    ("DO_NOT_TRACK", "1"),
    ("GRADIO_ANALYTICS_ENABLED", "False"),
):
    _os.environ.setdefault(_name, _value)

# A personal Hugging Face token in the inherited environment would identify the
# user to huggingface.co. None of the pinned models need one.
for _name in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HF_TOKEN_PATH"):
    _os.environ.pop(_name, None)

del _name, _value

__version__ = "1.0.5"
