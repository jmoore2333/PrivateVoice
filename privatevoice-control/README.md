# PrivateVoice Control

A **development tool**, not part of the shipped app. A Claude Code plugin with an MCP server that drives a local PrivateVoice build for AI-driven round-trip testing: launch the app, generate audio, capture screenshots, and verify speech accuracy.

macOS only (Apple Silicon: it uses mlx-whisper, Core Audio taps and `screencapture`).

## Status: what it can and cannot talk to

PrivateVoice's backend refuses every request that does not carry the per-launch access token in an `X-API-Key` header, and the desktop app generates a fresh random token each time it starts. This plugin sends the token it is given in `PRIVATEVOICE_API_TOKEN` and nothing else, so it works against:

| Backend | How to set it up | Works |
|---------|------------------|-------|
| A sidecar you start by hand with a token | `cd python && TTS_ACCESS_TOKEN=<token> python -m tts_server.main`, then set `PRIVATEVOICE_API_TOKEN=<same token>` for the MCP server | Yes |
| A sidecar you start by hand without a token | `cd python && TTS_SERVER_DEV=true python -m tts_server.main`, leave `PRIVATEVOICE_API_TOKEN` unset | Yes |
| `pnpm tauri dev`, or an installed/built PrivateVoice.app | The Rust shell always injects its own random token, which this tool cannot learn | **No.** Tools return an error that says the token was rejected. |

The token is never logged, never returned in a tool result and never written to disk. Do not "fix" the last row by turning authentication off for the real app: `TTS_SERVER_DEV=true` also relaxes the server's CORS and docs settings and exists for debugging only.

## Prerequisites

- macOS 14.2+ on Apple Silicon
- [uv](https://docs.astral.sh/uv/) (it installs a suitable Python, 3.11 or newer, for you)
- [ffmpeg](https://ffmpeg.org/) (`brew install ffmpeg`), required by mlx-whisper
- For `app_launch_and_verify` / `app_shutdown`: PrivateVoice.app (default `/Applications/PrivateVoice.app`)

### Optional

- **audiotee** (`cargo install audiotee`) for system audio capture via Core Audio taps
- **A build with the Tauri MCP bridge** for native screenshots (see "Tauri integration"); without it screenshots fall back to `screencapture`

## Installation

### As a Claude Code plugin

```bash
claude --plugin-dir /path/to/privatevoice-control
```

Run `/setup` once to install the Python dependencies and check the environment.

### MCP server only (Claude Desktop)

```json
{
  "mcpServers": {
    "privatevoice": {
      "command": "uv",
      "args": ["run", "--directory", "/path/to/privatevoice-control/mcp-server", "privatevoice-mcp"],
      "env": { "PRIVATEVOICE_API_TOKEN": "<the sidecar's TTS_ACCESS_TOKEN, if it has one>" }
    }
  }
}
```

## Environment variables

Set these in the shell that starts Claude Code (the plugin's `.mcp.json` passes them on, with the defaults below).

| Variable | Default | Description |
|----------|---------|-------------|
| `PRIVATEVOICE_API_TOKEN` | *(unset)* | The backend's access token (`TTS_ACCESS_TOKEN`), sent as `X-API-Key`. Leave unset for a dev sidecar that has no token. |
| `PRIVATEVOICE_APP_PATH` | `/Applications/PrivateVoice.app` | The application `app_launch_and_verify` opens. It must be a PrivateVoice bundle (`CFBundleIdentifier` `com.privatevoice.desktop`); anything else is refused. |
| `PRIVATEVOICE_API_PORT` | `8765` | Port of the FastAPI backend |
| `PRIVATEVOICE_BRIDGE_PORT` | `9223` | Port of the Tauri MCP bridge WebSocket |
| `PRIVATEVOICE_MCP_ALLOW_FORCE_KILL` | `0` | Set to `1` to let `app_shutdown(force=true)` kill the app. Off by default. |
| `PRIVATEVOICE_MCP_ALLOW_CUSTOM_WHISPER` | `0` | Set to `1` to let `verify_speech_accuracy` use a Hugging Face repo ID other than the built-in shorthands. |

## MCP tools

| Tool | Description |
|------|-------------|
| `app_launch_and_verify` | Launch PrivateVoice (the app at `PRIVATEVOICE_APP_PATH`) and wait for the backend to be ready. Takes `timeout_seconds` and an optional `model_id`. |
| `app_get_status` | Check backend health, loaded model, and connection state |
| `app_trigger_action` | Trigger TTS generation or backend actions via the HTTP API |
| `app_capture_view` | Take a native screenshot of the PrivateVoice window. Returns the PNG's path. |
| `app_listen_audio` | Capture system audio output to a WAV file. Returns the WAV's path. |
| `verify_speech_accuracy` | Transcribe audio via mlx-whisper and compute Word Error Rate |
| `app_shutdown` | Ask the app to quit (by bundle identifier). `force=true` needs `PRIVATEVOICE_MCP_ALLOW_FORCE_KILL=1`. |

### Where files go

The tools never accept an output path. Screenshots, audio captures and generated clips are written into one private directory per server process (`$TMPDIR/privatevoice-mcp-XXXXXXXX/`, mode 0700, files mode 0600) and the tool result contains the full path. The directory is not deleted when the server exits; macOS clears temporary folders on its own schedule. Delete it yourself if the clips are sensitive.

### Whisper models for speech verification

`verify_speech_accuracy` accepts a `model` shorthand:

| Shorthand | HuggingFace Repo | Size | Notes |
|-----------|-----------------|------|-------|
| `tiny` | `mlx-community/whisper-tiny` | ~150 MB | Fastest, lowest accuracy |
| `base` | `mlx-community/whisper-base-mlx` | ~290 MB | |
| `small` | `mlx-community/whisper-small-mlx` | ~950 MB | Good balance |
| `medium` | `mlx-community/whisper-medium-mlx` | ~3 GB | |
| `large` | `mlx-community/whisper-large-v3-mlx` | ~6 GB | Best accuracy (default) |
| `large-turbo` | `mlx-community/whisper-large-v3-turbo` | ~3 GB | Near-large accuracy, faster |

Other values are refused unless `PRIVATEVOICE_MCP_ALLOW_CUSTOM_WHISPER=1` is set. The models are MLX-optimized, are downloaded from the Hugging Face Hub on first use and need no authentication. This is the one part of the tooling that contacts the network; the PrivateVoice app itself does not use it.

## Safety notes

- `verify_speech_accuracy` and the voice-clone action read audio files from any path the caller names. The MCP server therefore trusts the agent that is connected to it, as any local dev tool does. Run it only with agents and repositories you trust.
- The tools cannot write outside the private output directory, launch programs other than the configured PrivateVoice bundle, or kill processes other than `PrivateVoice.app` (exact process name `privatevoice`, executable inside a `.app` bundle, never this server or its parent).
- Slash commands pre-approve only the MCP tools and the few shell commands they run; they do not pre-approve arbitrary `Bash`.

## Plugin components

| Type | Name | Description |
|------|------|-------------|
| Skill | `privatevoice-testing` | Architecture knowledge and round-trip testing patterns |
| Command | `/setup` | Install dependencies and verify environment |
| Command | `/round-trip-test` | Run a complete end-to-end TTS test |
| Agent | `round-trip-tester` | Autonomous comprehensive testing agent |

## Tauri integration (optional, for native screenshots)

The app can embed the community `tauri-plugin-mcp-bridge`, behind an optional Cargo feature that is **off** in every normal and release build:

```bash
# In the PrivateVoice repo: development only, never ship this build
cd src-tauri && cargo tauri build --features mcp-bridge
```

The feature is already in the repository (`mcp-bridge` in `src-tauri/Cargo.toml`, registered in `src-tauri/src/lib.rs` with `#[cfg(feature = "mcp-bridge")]`); `withGlobalTauri` stays `false`. A build with it opens a WebSocket on port 9223 that **has no authentication and can run JavaScript inside the app**. The plugin's own default is to listen on all network interfaces (`0.0.0.0`), so use such a build only on a trusted network and never distribute it.

## Tests

```bash
cd mcp-server
uv sync --no-install-package mlx-whisper --no-install-package torch   # skip the multi-GB ML wheels
uv run --no-sync pytest
```

The suite uses a fake backend and fake process tables; it does not need the app, a GPU or any model.
