---
description: Use this skill when the user wants to test the PrivateVoice desktop app, run round-trip TTS tests, verify audio generation, capture app screenshots, check speech accuracy, debug the Tauri sidecar, or interact with the PrivateVoice MCP tools. Also use when troubleshooting PrivateVoice startup, model loading, or audio playback issues.
---

# PrivateVoice Testing & Control

Guide for using the PrivateVoice MCP tools to perform AI-driven round-trip testing of the PrivateVoice desktop application.

## Architecture

PrivateVoice is a Tauri 2 desktop app with three layers:

```
Svelte 5 Frontend → HTTP :8765 → Python FastAPI (Qwen3-TTS) → Tauri Rust (sidecar manager)
```

The MCP server communicates via two channels:
- **HTTP API (port 8765 by default)**: Backend control — model loading, TTS generation, status
- **WebSocket Bridge (port 9223)**: UI control — screenshots, element inspection (requires a development build with `--features mcp-bridge`; the bridge has no authentication, so never ship such a build)

## Authentication (read this first)

The backend answers only requests that carry its per-launch access token in `X-API-Key`. The MCP server sends the token from `PRIVATEVOICE_API_TOKEN` and nothing else. The desktop app generates its own random token at every launch, which the MCP server cannot learn, so the tools work against a sidecar started by hand (`TTS_ACCESS_TOKEN=<token> python -m tts_server.main` with the same token in `PRIVATEVOICE_API_TOKEN`, or `TTS_SERVER_DEV=true` with no token), **not** against `pnpm tauri dev` or an installed app.

If `app_get_status` reports `running but rejecting the API token`, tell the user to fix the token configuration. Never try to work around authentication.

## Output files

The tools never take an output path. `app_capture_view`, `app_listen_audio` and generated audio are saved in a private per-process directory (mode 0700) and the tool result contains the full path to use.

## Available MCP Tools

### Lifecycle Tools

- **`app_launch_and_verify`** — Launch PrivateVoice (the app named by `PRIVATEVOICE_APP_PATH`, which must be a genuine PrivateVoice bundle) and wait for backend ready state. Optionally pre-load a model.
- **`app_get_status`** — Check backend health, loaded model, startup phase, system info, and bridge connection.
- **`app_shutdown`** — Ask the app to quit. `force=true` only works when the user started the MCP server with `PRIVATEVOICE_MCP_ALLOW_FORCE_KILL=1`.

### Action Tools

- **`app_trigger_action`** — Trigger TTS generation or backend actions via HTTP API. Actions: `generate_custom_voice`, `generate_voice_clone`, `generate_voice_design`, `load_model`, `unload_model`, `get_speakers`, `get_system_info`.
- **`app_capture_view`** — Take a native screenshot of the PrivateVoice window.

### Verification Tools

- **`app_listen_audio`** — Capture system audio output for a specified duration (requires macOS Screen Recording permission).
- **`verify_speech_accuracy`** — Transcribe audio via mlx-whisper and compare against expected text using Word Error Rate (WER). `model` is one of the shorthands `tiny`, `base`, `small`, `medium`, `large` (default), `large-turbo`.

## Round-Trip Test Pattern

The standard round-trip test follows this sequence:

1. Launch the app and load a model
2. Capture a screenshot to verify UI state
3. Generate audio with specific text
4. Verify the generated audio matches the expected text
5. Capture another screenshot to confirm UI updated
6. Leave the app running (shut it down only if the user asks)

### Example

```
app_launch_and_verify(model_id="0.6b")
app_capture_view()
app_trigger_action(action="generate_custom_voice", params={"text": "Hello world", "speaker": "serena"})
verify_speech_accuracy(audio_path="<returned path>", expected_text="Hello world")
app_capture_view()
```

## Model Compatibility

Each TTS mode requires a specific model variant:

| Mode | Compatible Models |
|------|-------------------|
| Custom Voice | `0.6b`, `1.7b` |
| Voice Clone | `0.6b-base`, `1.7b-base` |
| Voice Design | `1.7b-design` |

Always load the correct model before triggering a generation action. If the wrong model is loaded, `app_trigger_action` returns an error with the compatible model suggestion.

## Troubleshooting

### App won't start
- Check if port 8765 is already in use: `lsof -ti :8765`
- Verify `PRIVATEVOICE_APP_PATH` points at a PrivateVoice.app bundle (other applications are refused)
- If the tools report a rejected token, see "Authentication" above
- Check `app_get_status()` for the last known startup phase

### Bridge unavailable
- The app must be built with `--features mcp-bridge`: `cargo tauri build --features mcp-bridge` (development builds only)
- Bridge listens on port 9223 — check it's not blocked
- `app_capture_view` falls back to macOS `screencapture` (targeting the PrivateVoice window by id) if the bridge is down; it errors if no PrivateVoice window is visible

### Audio capture fails
- Grant Screen Recording permission in System Preferences > Privacy & Security
- macOS 14.2+ required for Core Audio Taps
- Install `audiotee` for best results: `cargo install audiotee`

### High WER in verification
- Use `small` or `medium` instead of `tiny`/`base` for better accuracy (the default is `large`)
- Ensure audio is not clipped or too quiet
- Check the language parameter matches the spoken language
- The pass threshold is WER < 0.15 (15%); it is fixed in the server

## Connection States

The MCP server tracks its connection to the app:

- **DISCONNECTED** — No app running. Use `app_launch_and_verify`.
- **LAUNCHING** — App is starting, polling for backend readiness.
- **BACKEND_READY** — HTTP API responding. Generation and status tools work.
- **FULLY_CONNECTED** — Bridge also connected. Screenshot and UI tools work.

Tools that only need HTTP (like `app_trigger_action`) work in BACKEND_READY state. `app_capture_view` prefers the bridge (FULLY_CONNECTED) but falls back to `screencapture`.
