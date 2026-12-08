# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

PrivateVoice is a macOS desktop app for local text-to-speech using Qwen3-TTS models on Apple Silicon. It's a Tauri 2 app with a Svelte 5 frontend communicating over HTTP (port 8765) with a Python FastAPI backend that runs as a bundled sidecar process.

## Commands

```bash
# Development
pnpm install                    # Install frontend dependencies
pnpm tauri dev                  # Full app with hot reload (starts both Vite + Tauri + Python sidecar)
pnpm dev                        # Frontend only at localhost:1420 (no TTS backend)

# Python dev environment (creates python/.venv, which `pnpm tauri dev` uses)
cd python && uv sync                 # macOS (MPS)
cd python && uv sync --extra cpu     # Windows/Linux CPU; or --extra cu132|cu126|rocm for a GPU

# Python backend (manual, for debugging). Needs TTS_SERVER_DEV=1 (no token) or TTS_ACCESS_TOKEN.
cd python && TTS_SERVER_DEV=1 .venv/bin/python -m tts_server.main

# Testing
pnpm test                       # Unit tests in watch mode
pnpm test:run                   # Unit tests single run
pnpm test:coverage              # Unit tests with v8 coverage
pnpm test:e2e                   # Playwright E2E tests
pnpm test:all                   # Full suite: type check + unit + E2E
pnpm check                      # TypeScript/Svelte type checking
cd python && uv run pytest tests/    # Python backend tests
cargo test --manifest-path src-tauri/Cargo.toml   # Rust tests (needs staged resources, see below)

# Python dependencies
cd python && uv lock            # After editing python/pyproject.toml; commit uv.lock.
                                # Use the uv version in scripts/uv-version.txt (0.13.12).

# Building
./scripts/stage-resources.sh [TARGET]   # Stage uv + tts_server/ + runtime/pylock.<variant>.toml
.\scripts\stage-resources.ps1 [-Target] # into src-tauri/resources (Windows PowerShell)
./scripts/build-release.sh      # Full release build — the one to use. Runs
                                # stage-resources.sh, then builds Tauri.
.\scripts\build-release.ps1     # Windows PowerShell equivalent
pnpm tauri build                # Tauri only; assumes resources are already staged

# Release/runtime checks
./scripts/check-runtime-locks.sh        # Dry-run every torch variant for every target (network)
./scripts/build-vendored-sox.sh         # Rebuild python/vendor/sox wheel byte-for-byte from PyPI sdist
scripts/stage-resources.sh && PRIVATEVOICE_FORCE_TORCH_VARIANT=cpu \
  cargo test --manifest-path src-tauri/Cargo.toml --test runtime_install -- --ignored --nocapture
                                        # Real first-run install test (downloads CPython + deps)
```

## Architecture

Three-layer architecture communicating over HTTP:

```
Svelte 5 Frontend (TypeScript + Tailwind CSS 4)
    ↕ HTTP localhost:8765
Python FastAPI Server (Qwen3-TTS inference)
    ↕ managed by
Tauri 2 Rust Shell (sidecar lifecycle, native APIs)
```

**Frontend** (`src/`): SvelteKit with adapter-static (SPA mode). State managed with Svelte 5 runes (`$state`, `$derived`, `$effect`) in store files (`src/lib/stores/*.svelte.ts`). The HTTP client in `src/lib/api/ttsClient.ts` handles all backend communication.

**Tauri Rust** (`src-tauri/`): Manages the Python sidecar process lifecycle with `std::process::Command` (`src/lib.rs`, process inspection and port logic in `src/sidecar_proc.rs`, first-run installer in `src/env_manager/`). In dev mode (`debug_assertions`), spawns `python/.venv` Python directly with `TTS_SERVER_DEV=true`. In release mode, runs a copy of the Python source staged into `src-tauri/resources/tts_server/` using CPython 3.11.18 that the bundled `uv` installs into `python_env/` on first launch, with dependencies from the hash-locked `runtime/pylock.<variant>.toml` for the detected GPU (no PyInstaller bundle). Each launch generates a random 48-char access token (`TTS_ACCESS_TOKEN`, sent by the UI as `X-API-Key`). The port is 8765, or the first free one in 8766-8770, chosen right before the spawn (`get_tts_port` command). Streams sidecar stdout/stderr as Tauri events (`sidecar-log`, `sidecar-startup`) and emits `sidecar-ready {port}` once it has verified the listener is its own child, and `sidecar-exited {code, during_startup, message?}` when it stops. The UI only uses the engine (and the token) after `sidecar-ready` / `is_tts_server_verified`. Uses `tauri-plugin-dialog` for native save/open dialogs and `tauri-plugin-fs` for file system access (library persistence, export).

**Python Backend** (`python/tts_server/`): FastAPI server wrapping Qwen3-TTS. `model_registry.py` pins every model (TTS, Whisper, NLLB) to an exact Hugging Face commit with a SHA-256 per file, resolves offline-first from the local cache, and refuses configs that could load remote code. `inference.py` handles model loading and audio generation (WAV and MP3 via lameenc; long Custom Voice/Voice Clone text is synthesised as sentence takes). `operations.py` is the single model gate: one heavy task at a time, 409 for the rest, per-request cancel (499). `device.py` auto-detects Apple Silicon MPS, NVIDIA CUDA, or CPU and configures dtype/attention accordingly. `download_tracker.py` provides real-time download progress via `/download-progress`. `audio_io.py` decodes uploads in memory with duration limits. `lifeline.py` exits the server when the app's stdin pipe closes (`TTS_PARENT_LIFELINE=1`). Models download from Hugging Face on first use (~2.5 GB for 0.6B, ~4.5 GB for 1.7B). Request limits live at the top of `main.py` and are documented in `docs/API_REFERENCE.md`.

### Three TTS Modes

1. **Custom Voice** — Preset speaker + optional style instruction (requires CustomVoice model)
2. **Voice Clone** — Reference audio + transcript to clone a voice (requires Base model). Supports low-quality mode (x-vector only, no transcript required).
3. **Voice Design** — Text description of desired voice characteristics (requires VoiceDesign model)

### Model Variants

| Short ID | HuggingFace Model | Modes |
|----------|-------------------|-------|
| `0.6b` | Qwen3-TTS-12Hz-0.6B-CustomVoice | Custom Voice |
| `0.6b-base` | Qwen3-TTS-12Hz-0.6B-Base | Voice Clone |
| `1.7b` | Qwen3-TTS-12Hz-1.7B-CustomVoice | Custom Voice |
| `1.7b-base` | Qwen3-TTS-12Hz-1.7B-Base | Voice Clone |
| `1.7b-design` | Qwen3-TTS-12Hz-1.7B-VoiceDesign | Voice Design |

### Audio Export

Generation produces audio in the format selected in Settings (default WAV). MP3 export uses `lameenc` with the MP3 Bitrate setting (128/192/256/320 kbps, default 192; above 160 kbps the audio is resampled to 48 kHz so the bitrate is real). Inside Tauri, export always uses the native save dialog (opening in the Export Folder setting, or Documents) and shows errors; the browser download is used only outside Tauri (`pnpm dev`, tests). File names: `PrivateVoice_{Mode}_{YYYY-MM-DD_HHMMSS}.{ext}` in local time.

### Library Persistence

Voice library uses two-tier storage:
- **Recent cache**: In-memory blob URLs (session-only, auto-rotated). The size is configurable (Settings > Library) and each entry owns its own blob URL.
- **Saved library**: File-based via Tauri FS plugin (`{appData}/library/{id}.wav` + `index.json`), audio read lazily on first play. The index is written via `index.json.tmp` + rename with `index.json.bak` as the previous good copy, and writes are serialised. An unparseable index falls back to the backup; a read error makes the library read-only until **Try again** succeeds; a damaged index is kept as `index.damaged-<timestamp>.json`. Audio files are never touched by recovery. Falls back to localStorage metadata-only in dev/test environments.

## Key Conventions

- **Svelte 5 runes only** — all stores use `$state()`, `$derived()`, `$effect()`. No legacy `writable()`/`readable()` stores.
- **Tailwind CSS 4** — uses `@tailwindcss/vite` plugin, not PostCSS config.
- **Unit tests** use Vitest + @testing-library/svelte with jsdom environment. Test files live alongside source (`*.test.ts`). Run `pnpm exec svelte-kit sync` once in a fresh checkout or every suite fails with a missing `.svelte-kit/tsconfig.json`. Python tests use pytest in `python/tests/`. **E2E tests** use Playwright (127 tests across 7 spec files, with shared mocks in `e2e/helpers.ts` — specs must never import other specs) in `e2e/` directory with full Tauri + API mocking (CI-compatible). `setupMocks` takes `sidecarVerified` (default true) and `accessToken` options. Set `PLAYWRIGHT_PORT` (default 1420) to run E2E while another checkout's dev server is up. Visual validation generates 46 screenshots at 4 resolutions (900x650, 1280x800, 1440x900, 1920x1080) with an HTML report at `docs/e2e-visual-validation-report.html`.
- **Pre-commit hook** (Husky) runs `svelte-check` on staged `.ts`/`.svelte` files.
- **Version** must be updated in four files: `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `python/tts_server/__init__.py`. Then run `cargo update -p privatevoice --offline --manifest-path src-tauri/Cargo.toml` and commit the updated `src-tauri/Cargo.lock`; otherwise the `cargo --locked` CI steps fail and release.yml's validate job rejects the tag. Everything else derives: the UI reads `__APP_VERSION__`, which `vite.config.js` injects from `package.json`, and `main.py` imports `__version__` from `python/tts_server/__init__.py` for the FastAPI app and `/health`.
- **Dependency integrity gate**: Python dependencies live in `python/pyproject.toml` and are locked in `python/uv.lock`. After editing `pyproject.toml`, run `uv lock` in `python/` (uv 0.13.12) and commit `uv.lock`; `uv lock --check` is enforced by staging and CI. Staging exports one hash-locked `pylock.<variant>.toml` per torch variant (`mps`, `cpu`, `cu132`, `cu126`, `rocm`). The bundled uv is pinned in `scripts/uv-version.txt` and `scripts/uv-checksums.txt` (replace every checksum line when bumping). Release builds (`build.rs`) refuse staging that is stale, for another target, or whose uv does not match those files.
- **Cache locality**: the sidecar sets `HF_HOME`/`HF_HUB_CACHE`/`TRANSFORMERS_CACHE` to `python_env/huggingface` and setup sets `UV_CACHE_DIR` to `python_env/uv-cache`, keeping runtime/model/download artifacts app-scoped. `python_env` is `{appData}/python_env` on macOS/Linux; on Windows new installs use `%LOCALAPPDATA%\com.privatevoice.desktop\python_env` and pre-1.0.5 installs keep `%APPDATA%\com.privatevoice.desktop\python_env`. The voice library is always `{appData}/library` (`%APPDATA%` on Windows). Setup, update, Repair and Full rebuild never delete `python_env/huggingface` or the library.
- **Privacy env**: both sidecar spawns set `ORT_DISABLE_TELEMETRY=1`, `HF_HUB_DISABLE_TELEMETRY=1`, `HF_HUB_DISABLE_IMPLICIT_TOKEN=1`, `DO_NOT_TRACK=1`, `DISABLE_SAFETENSORS_CONVERSION=true`, `GRADIO_ANALYTICS_ENABLED=False`, and remove `HF_TOKEN`, `HUGGING_FACE_HUB_TOKEN`, `HF_TOKEN_PATH`, `HF_ENDPOINT` and `PYTHONHOME`. Server logs must never contain user text (only lengths, ids and settings). onnxruntime is pinned to 1.28.0 because newer builds ship Microsoft's telemetry collector.
- **Sidecar lifetime and orphans**: quitting the app stops the sidecar; the sidecar also exits on stdin EOF (`TTS_PARENT_LIFELINE=1`) when the app crashes or is force-quit, and on Windows it is assigned to a job object. If 8765 is held, the shell reclaims it only when the holder is our own orphan: a `tts_server.main` process whose exe, argv0 or cwd is under our app data dirs (including `%LOCALAPPDATA%`) and whose owning PrivateVoice is gone (SIGTERM, 2 s, then kill; via `sysinfo`). A sidecar owned by another running instance is never killed. Anything else holding the port is skipped for the next port up to 8770. Dev sidecars run from `python/.venv` and are never reclaimed; a leftover one is normally gone via the lifeline, otherwise `kill $(lsof -tiTCP:8765 -sTCP:LISTEN)`.
- **Single instance**: a second launch focuses the existing window (`tauri-plugin-single-instance`). On macOS the check is skipped if `/tmp/com_privatevoice_desktop_si.sock` belongs to another user.
- The sidecar ships as **Python source**, not a compiled binary: `scripts/stage-resources.sh` (called by `build-release.sh`) copies the git-tracked files of `python/tts_server/` into `src-tauri/resources/tts_server/` (untracked, regenerated each build) alongside `runtime/pylock.<variant>.toml`, `runtime/vendor/*.whl` and the `uv` binary. Editing `python/` alone is not enough for a release build — re-run the script so the staged copy is refreshed. Git-ignored files other than bytecode or dotfiles under `python/tts_server` make staging fail. `cargo test`/`cargo check` also need something staged, because tauri.conf.json bundles `resources/uv*`.
- **Tauri pinning**: Tauri is held on the 2.11 line (`~` requirements in Cargo.toml and the `@tauri-apps/*` npm packages). Move the crates, npm packages, `webview2-com` and `webkit2gtk` together, deliberately.
- **Dependency updates are manual**: there is no Dependabot (the maintainer chose not to keep up with its PRs). Check for updates occasionally, and before each release, with the steps in `docs/DEVELOPMENT.md` > Dependency updates. Do not re-add `.github/dependabot.yml`.
- **mcp-bridge** is an optional, debug-only Cargo feature (`pnpm tauri dev --features mcp-bridge`). It listens unauthenticated on 127.0.0.1:9223, and a release build with it refuses to compile. Never ship it.

## Tauri Plugins

| Plugin | Purpose |
|--------|---------|
| `tauri-plugin-opener` | Open URLs in default browser (only the GitHub repo and Buy Me a Coffee, per `capabilities/default.json`) |
| `tauri-plugin-dialog` | Native save/open file dialogs |
| `tauri-plugin-fs` | File system access for library persistence (scope: `$APPDATA/library` only) |
| `tauri-plugin-single-instance` | Focus the existing window on a second launch |

The sidecar is not managed by a plugin: `src-tauri/src/lib.rs` spawns it with `std::process::Command`.

### Model/Mode Compatibility

Mode tabs show visual indicators (orange dots) when incompatible with the loaded model. Switching to an incompatible mode shows a banner with a one-click "Load compatible model" action.

| Model | Custom Voice | Voice Clone | Voice Design |
|-------|--------------|-------------|--------------|
| 0.6B / 1.7B | Yes | No | No |
| 0.6B-base / 1.7B-base | No | Yes | No |
| 1.7B-design | No | No | Yes |

### Responsive Layout

Multi-column layout with fixed-width input panel (380px) and flexible output panel. Stacks vertically below 768px (md breakpoint). All overlay panels (Library, Settings, Help) use fixed positioning for resolution independence. Tested at 900x650, 1280x800, 1440x900, 1920x1080.

## Platform Support

- **macOS 14+ on Apple Silicon** is the only tested platform (MPS). Intel Macs are not supported and no Intel build ships.
- **Windows x64 and Linux x64** (glibc 2.28+; .deb/.rpm/AppImage) builds are published by CI but untested by the maintainer. NVIDIA CUDA (cu132 for Turing+ with driver R580+, cu126 otherwise) and AMD ROCm 7.2 (Linux) are untested; everything else falls back to CPU. `PRIVATEVOICE_FORCE_TORCH_VARIANT=mps|cpu|cu132|cu126|rocm` forces a variant at setup/repair time.
- **Memory check**: `/memory-check/{model_id}` endpoint validates available RAM before model load (0.6B needs ~8GB, 1.7B needs ~12GB).
- Voice Clone recording requires a production build (WebView security blocks mic in dev mode).
- 16GB+ RAM recommended.

## Testing

846 automated tests total (counted on macOS):
- **397 unit tests** (Vitest, 21 files): Stores, components, API client, audio, actions, utils
- **232 backend tests** (pytest) plus 2 opt-in tests skipped by default: API endpoints, limits, concurrency, inference, model registry, audio, log privacy, device, download tracker
- **90 Rust unit tests** (cargo, macOS; some are OS-specific): sidecar lifecycle and ports, log classification, env_manager. `tests/runtime_install.rs` compiles env_manager into a second test binary (51 tests on macOS) plus 1 ignored real-install test
- **127 E2E tests** (Playwright across 7 spec files):
  - `batch-settings.spec.ts` (11): Batch-mode voice settings visibility, file pre-flight, capability docs
  - `engine.spec.ts` (10): Who auto-loads a model, download progress, engine-stopped banner and Restart, sidecar verification, model lock during work
  - `example.spec.ts` (8): Basic app loading and navigation
  - `keyboard.spec.ts` (6): Shortcuts vs focused controls, modal dialogs, Cmd+Enter in batch mode, debug console
  - `library.spec.ts` (23): Library save, search, tabs, persistence, actions, damaged index
  - `production.spec.ts` (36): Startup, generation, modes, settings, debug
  - `visual-validation.spec.ts` (33): Module visibility, mode switching, settings, library, debug, help panels, generate button accessibility, input/output layout
- The `privatevoice-control` MCP server has its own pytest suite (`privatevoice-control/mcp-server`, run in CI on macOS).
- **Visual validation**: 46 screenshots captured at 4 resolutions (900x650, 1280x800, 1440x900, 1920x1080), saved to `e2e/screenshots/`
- **HTML report**: `docs/e2e-visual-validation-report.html` — visual review of all captured screenshots
- All E2E tests mock Tauri internals + API routes for full CI compatibility

See `docs/PRODUCTION_TEST_PROCEDURE.md` for manual pre-release checklist (99 test cases).

### Driving the built app for verification (macOS)

The UI is HTML inside a Tauri WebView, so **AppleScript/System Events cannot see or click any in-app control** — it only sees the window chrome. Querying `button 1 of window 1` returns the window's close button, and clicking it quits the app.

To drive the real app, post events at the HID level with a small Swift CGEvent helper (`swiftc` ships with Xcode CLT, no install needed):

```swift
// clicker.swift — click X Y | type "text" | key <code> [cmd] | scroll X Y <lines>
let src = CGEventSource(stateID: .hidSystemState)
CGEvent(mouseEventSource: src, mouseType: .leftMouseDown,
        mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
```

Workflow that works reliably:

1. `swiftc -O clicker.swift -o clicker`
2. Focus the app: `osascript -e 'tell application "System Events" to set frontmost of first process whose name contains "privatevoice" to true'`
3. `screencapture -x -o shot.png` — **do not resize**; on this display the capture is 1920×1200 and maps **1:1** to CGEvent point coordinates, so you can read a target's position straight off the screenshot. Resizing breaks that mapping.
4. Read coordinates off the screenshot, click, re-capture to confirm.
5. `screencapture -x -R x,y,w,h out.png` crops a region for precise coordinate reading (`sips -c` crops from the centre, which is rarely what you want).

Gotchas: overlay panels (Settings/Help/Library) render as fixed overlays with a blurred backdrop — if a crop of the *left* side suddenly looks blurred, a panel opened successfully. The app must be frontmost or clicks land elsewhere; re-focus between steps if you switch to a terminal.
