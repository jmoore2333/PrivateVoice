# Python Backend API Reference

The speech engine (`python/tts_server/main.py`) is a FastAPI server that the desktop app starts and stops. It is an internal API for the app's own UI, not a public scripting interface.

**Base URL:** `http://127.0.0.1:<port>`. The port is 8765, or the first free port from 8766 to 8770 if another program holds 8765. The app reads it with the Tauri command `get_tts_port`. Release builds always bind to `127.0.0.1`; `TTS_HOST`/`TTS_SERVER_HOST` are honoured only in dev (`TTS_SERVER_DEV=1`).

## Authentication

Every request except CORS preflight (`OPTIONS`) must send `X-API-Key: <token>`. A missing or wrong key gets **401** `{"detail": "Unauthorized"}`.

The token is a random 48-character string that the Tauri shell generates at each launch and passes to the server as `TTS_ACCESS_TOKEN`. The UI gets it from the `get_tts_access_token` command, but sends it only after the shell has verified that the process on the port is its own sidecar (`sidecar-ready` event / `is_tts_server_verified` command). The token is never written to disk, so scripts cannot call a running app's engine.

The server refuses to start without `TTS_ACCESS_TOKEN` unless `TTS_SERVER_DEV` is `1`, `true` or `yes`. For experiments, start it by hand in dev mode (`cd python && TTS_SERVER_DEV=1 .venv/bin/python -m tts_server.main`), which disables auth when no token is set.

## Status codes and errors

Every error response is JSON with a string `detail`, which the UI shows as is.

| Code | Meaning |
|---|---|
| **400** | The request cannot work as sent: empty text, wrong model for the mode, no model loaded (and none loading), unknown model/speaker/language/option, unsupported sample rate or bit depth, bad or too-short audio (under 0.5 s), audio in an unsupported format. |
| **401** | Missing or wrong `X-API-Key`. |
| **409** | Busy. Only one heavy task runs at a time (generation, batch, model load or unload, transcription, translation), across TTS, Whisper and translation models. The `detail` names what is running, e.g. `A model is loading. Try again when it has finished.` A generation sent while a model loads or unloads gets 409, not 400. |
| **413** | Too large: a request body over its limit (refused while it streams in), an uploaded audio file over 50 MB, or audio longer than its duration limit. |
| **422** | Text or batch limits exceeded, or request validation failed (wrong field type, missing field). |
| **499** | The generation or batch was cancelled via `/cancel-generation`. Body: `{"detail": "cancelled"}`. |
| **500** | Internal error, with a generic `detail` (internals are only logged, without user text). Model integrity and refused-config errors also use 500, with an explanatory `detail`. |
| **503** | Out of memory, or a model that is not downloaded cannot be downloaded now (for example offline). |

## Limits

| Input | Limit | Status above |
|---|---|---|
| `text` per generation, batch item or translation | 2,000 characters | 422 |
| Custom Voice `instruction` | 500 characters | 422 |
| Voice Design `voice_description` | 1,000 characters | 422 |
| Voice Clone `reference_text` | 2,000 characters | 422 |
| Batch | 200 items and 200,000 characters in total | 422 |
| Uploaded audio file (`reference_audio`, `audio`, decoded `reference_audio_base64`) | 50 MB | 413 |
| Voice Clone reference duration | 0.5 s to 300 s | 400 below, 413 above |
| Transcription audio duration | 600 s (10 minutes) | 413 |
| JSON body of other POST routes | 2 MB | 413 |

Empty or whitespace-only `text` (and `voice_description` for Voice Design) gets 400. In x-vector-only (low-quality) mode, a reference longer than 60 s is trimmed to its first 60 s. In transcript (ICL) mode the whole reference is used; with the 2,000-character transcript limit, about 2 minutes of speech is the practical maximum. 5–15 s is recommended.

Voice Clone reference audio must be WAV, AIFF, FLAC, Ogg or MP3. `/transcribe` also accepts M4A/MP4 and WebM. Audio is decoded in memory; no temporary audio file is written.

## Health & Status

| Endpoint | Method | Response |
|---|---|---|
| `/health` | GET | `{status, version}` |
| `/startup-status` | GET | `{phase, message, progress}` |
| `/download-progress` | GET | `{status, file_name, bytes_downloaded, bytes_total, speed_mbps, eta, downloaded_bytes, total_bytes}` |
| `/model-status` | GET | `{loaded, model_id, device, memory}` |
| `/memory-check/{model_id}` | GET | `{required_gb, available_gb, sufficient, warning}`; 400 for an unknown model ID |

`/download-progress` covers every model download, including the re-download of a corrupt cached file. `downloaded_bytes` and `total_bytes` are aliases of `bytes_downloaded` / `bytes_total` (0 when unknown).

## System Info

| Endpoint | Method | Response |
|---|---|---|
| `/system-info` | GET | `{python_version, torch_version, device, device_name, memory_total_gb, memory_available_gb, cache_dir, model_memory_requirements, supported_mp3_bitrates}` |
| `/logs` | GET | `[{level, message, timestamp}]`. Query parameters: `count` (default 100), `level` (optional filter). |

Logs never contain user text, voice descriptions, transcripts, translations or file names: only lengths, ids and settings. In release builds, logged exceptions keep their stack frames but not their messages.

## Speakers & Languages

| Endpoint | Method | Response |
|---|---|---|
| `/speakers` | GET | `{speakers: string[]}` |
| `/speakers-info` | GET | `[{name, description, native_language, personality, gender}]` |
| `/languages` | GET | `{languages: string[]}` |

## Model Management

| Endpoint | Method | Request | Response | Notes |
|---|---|---|---|---|
| `/load-model` | POST | `{model_id}` | `{status: "loaded", model_id}` | Downloads (if needed), verifies and loads in a worker thread. 400 for an unknown ID. Loading the model that is already loaded is a no-op. A second request for the model that is currently loading waits for that load; any other overlap gets 409. |
| `/unload-model` | POST | — | `{status: "unloaded"}` | Frees GPU memory. 409 while busy. |

Model IDs: `0.6b`, `0.6b-base`, `1.7b`, `1.7b-base`, `1.7b-design`. Every model is pinned to an exact Hugging Face commit with a SHA-256 per file (`model_registry.py`). Files are verified on first load; a corrupt file is downloaded again from the pinned commit, and if that is impossible (offline) the load fails with 500 and a message asking to connect. A model that is not downloaded and cannot be downloaded gets 503. Configs that could load remote code are refused (500).

## Generation

| Endpoint | Method | Request | Response | Notes |
|---|---|---|---|---|
| `/generate/custom-voice` | POST | JSON `{text, speaker, instruction, language, format, mp3_bitrate, stable_lead_in, seed?, sample_rate?, bit_depth?}` | audio bytes | CustomVoice model required |
| `/generate/voice-clone` | POST | multipart `{text, reference_text, reference_audio, x_vector_only_mode, language, format, mp3_bitrate, seed?, sample_rate?, bit_depth?}` | audio bytes | Base model required; `reference_text` required unless `x_vector_only_mode` |
| `/generate/voice-design` | POST | JSON `{text, voice_description, language, format, mp3_bitrate, stable_lead_in, seed?, sample_rate?, bit_depth?}` | audio bytes | VoiceDesign model required |
| `/generate/batch` | POST | JSON `{mode, language, format, mp3_bitrate, seed?, sample_rate?, bit_depth?, speaker?, instruction?, voice_description?, stable_lead_in?, reference_text?, reference_audio_base64?, x_vector_only_mode?, items: [{text, output_filename}]}` | ZIP bytes (`batch_results.zip`) | `mode` is `custom-voice`, `voice-clone` or `voice-design` |

Options:
- `format`: `wav` (default) or `mp3`. `mp3_bitrate`: 128, 192 (default), 256 or 320. Above 160 kbps the audio is resampled to 48 kHz so the bitrate is real; 128 kbps stays at the native 24 kHz.
- WAV only: `sample_rate` (8000, 16000, 22050, 24000, 44100, 48000; omit for native) and `bit_depth` (16, 24, 32).
- `seed` (optional) makes sampling reproducible on the same model and runtime.
- `stable_lead_in` (Custom Voice and Voice Design, default `true`) reduces front-loaded filler.
- Long Custom Voice and Voice Clone text is generated sentence by sentence and joined with short pauses, which keeps memory roughly constant. Voice Design is always one take.

**`X-Generation-Id` header (optional):** a client-chosen id (up to 128 characters) for a generate or batch request, so that `/cancel-generation` can cancel exactly that request.

**Batch:** the batch holds the model gate from its first item to its last, so loads, unloads and other generations get 409 meanwhile. ZIP entry names come from `output_filename`: Unicode letters are kept, path-unsafe characters are replaced with `_`, the extension follows `format`, Windows reserved names get a `_` prefix, and duplicates (case-insensitive) get ` (2)`, ` (3)` suffixes. If an item fails, the whole batch fails and its `detail` names the item; nothing is returned for a cancelled batch.

## Generation Control

| Endpoint | Method | Request | Response | Notes |
|---|---|---|---|---|
| `/batch-progress` | GET | — | `{total, completed, current_item, status}` | Progress of the current batch |
| `/cancel-generation` | POST | optional JSON `{generation_id}` (or the `X-Generation-Id` header) | `{status: "cancelled", cancelled_running, generation_id}` | Without an id, cancels whatever generation or batch is running. With an id, cancels only that request; an id that has not started yet is remembered for a minute. `cancelled_running` says whether something running was cancelled. |

A cancelled generation stops at its next generation step (about 0.1 s measured on 0.6B, Apple Silicon) and its request answers 499. A batch stops at the current item. The short reference-encoding and final audio-decoding phases cannot be interrupted. A cancel never affects a later request.

## Whisper Transcription

| Endpoint | Method | Request | Response | Notes |
|---|---|---|---|---|
| `/whisper-status` | GET | — | `{loaded, model_size, device}` | Runs on CPU |
| `/whisper-models` | GET | — | `[{size, parameters, download_size_mb}]` | `tiny`, `base`, `small`, `medium`, `large-v3`, `large-v3-turbo` |
| `/load-whisper` | POST | `{model_size}` | `{status, model_size}` | 400 for an unknown size; 409 while busy |
| `/unload-whisper` | POST | — | `{status}` | |
| `/transcribe` | POST | multipart `{audio, task?}` | `{text, language, confidence, duration_seconds}` | `task`: `transcribe` (default) or `translate` (to English). 400 if no Whisper model is loaded. |

Whisper models are pinned like the TTS models (Systran faster-whisper conversions; `large-v3-turbo` from `dropbox-dash/faster-whisper-large-v3-turbo`, with an existing download under the old `mobiuslabsgmbh` name reused).

## Local Text Translation

| Endpoint | Method | Request | Response | Notes |
|---|---|---|---|---|
| `/translation-status` | GET | — | `{loaded, model_key, model_id, device}` | |
| `/translation-models` | GET | — | `[{key, label, model_id, parameters, download_size_mb}]` | `nllb-600m` (facebook/nllb-200-distilled-600M, ~2,480 MB, CC-BY-NC-4.0) |
| `/load-translation` | POST | `{model_key}` | `{status, model_key}` | 400 for an unknown key; 409 while busy |
| `/unload-translation` | POST | — | `{status}` | |
| `/translate-text` | POST | `{text, target_language, source_language?}` | `{text, source_language, target_language}` | `source_language` defaults to `auto` |

`/translate-text`: 400 for empty text, unsupported languages, or when no translation model is loaded; 422 above 2,000 characters; 409 while busy. Long text is translated sentence by sentence, never truncated. If you pass a `source_language` equal to the target, the text is returned unchanged; text that is only auto-detected as the target language is still translated.

## Lifecycle

| Endpoint | Method | Response | Notes |
|---|---|---|---|
| `/shutdown` | POST | `{status: "shutting down"}` | Cancels running work, unloads all models, then sends itself SIGTERM |

When started by the app with `TTS_PARENT_LIFELINE=1`, the server also exits (code 0) as soon as its stdin reaches EOF, which happens when the app quits, crashes or is force-quit.

## Notes

**CORS:** allowed origins are `tauri://localhost`, `https://tauri.localhost`, `http://tauri.localhost`, `http://localhost` and `http://127.0.0.1`, plus `http://localhost:1420` and `http://127.0.0.1:1420` in dev. Allowed headers: `Content-Type`, `X-API-Key`, `X-Generation-Id`.

**API documentation:** Swagger UI (`/docs`), ReDoc (`/redoc`) and `/openapi.json` are disabled in release builds. Set `TTS_SERVER_DEV=1` to enable them during development.
