# Production Build Test Procedure

Version: 1.0.5
Platform: macOS 14+ (Apple Silicon). This is the only platform the maintainer tests; Windows and Linux builds are not covered by this procedure.

## Prerequisites

1. Build the app: `./scripts/build-release.sh` (stages `uv`, `tts_server/` and the `pylock` files into `src-tauri/resources/`, then runs `pnpm tauri build`). There is no PyInstaller sidecar.
2. Install the DMG or run from `src-tauri/target/release/bundle/`
3. For a true first run, move `~/Library/Application Support/com.privatevoice.desktop/python_env` aside (keep `huggingface/` if you do not want to re-download models)
4. Ensure network access for first-run setup and model download
5. Have a reference WAV audio file ready for Voice Clone tests
6. Optional: a network monitor (LuLu, Little Snitch or `nettop`) for J11

---

## A. Build Verification

| # | Check | How to verify | Pass |
|---|-------|---------------|------|
| A1 | Resources staged | `src-tauri/resources/` holds `uv`, `tts_server/`, `runtime/pylock.mps.toml` and `.stage-info`; `build.rs` accepted them (the build succeeded) | |
| A2 | App bundle contains resources | `PrivateVoice.app/Contents/Resources/resources/` holds `uv`, `tts_server/` and `runtime/` | |
| A3 | First-run setup completes | Launch with no `python_env`: setup phases run, `python_env/.setup-complete` exists afterwards, `python_env/venv` holds the runtime | |
| A4 | App launches without crash | Double-click the built .app | |
| A5 | Gatekeeper path works | Unsigned/un-notarized build: right-click > Open, or Privacy & Security > Open Anyway, launches the app (README install note is accurate) | |

## B. Startup & Sidecar Lifecycle

| # | Check | Expected | Pass |
|---|-------|----------|------|
| B1 | Loading screen appears | Progress bar visible, phase messages update | |
| B2 | Sidecar starts automatically | Debug console shows the server starting; `Uvicorn running on http://127.0.0.1:8765` | |
| B3 | Server health responds | Progress advances past "starting-server" | |
| B4 | First-run model download | If no cached model: download progress shown, completes | |
| B5 | Model loads successfully | Progress reaches 100%, main UI appears | |
| B6 | Debug console shows startup logs | The `</>` button (bottom right) opens the console, startup entries visible | |
| B7 | App close kills sidecar | Quit with Cmd+Q, verify `pgrep -f tts_server.main` prints nothing | |
| B8 | Force quit kills sidecar | Force-quit the app (Activity Monitor), verify `pgrep -f tts_server.main` is empty within a few seconds | |
| B9 | Second launch focuses window | Open the app again while running: existing window comes to front, no second engine | |

## C. Custom Voice Mode

| # | Check | Expected | Pass |
|---|-------|----------|------|
| C1 | Default mode is Custom Voice | Panel shows speaker selector + text input | |
| C2 | Speaker selector works | Can select each of the 9 preset speakers | |
| C3 | Language selector affects output | Select non-English language, generate, verify language in logs | |
| C4 | Generate with 0.6B model | Enter text, Cmd+Enter or click Generate, audio plays | |
| C5 | Waveform renders | Visual waveform appears after generation | |
| C6 | Space bar play/pause | Press Space to toggle playback | |
| C7 | Generate with 1.7B model | Switch to 1.7B Custom via header dropdown, generate | |
| C8 | Text limit enforced | Paste >2000 chars, verify the input stops at 2000 or a clear error is shown | |
| C9 | Empty text shows error | Click Generate with empty text, error banner appears | |
| C10 | Wrong model shows error | Load Base model, try Custom Voice, see model mismatch error | |

## D. Voice Clone Mode

| # | Check | Expected | Pass |
|---|-------|----------|------|
| D1 | Switch to Voice Clone | Cmd+2 or click tab, panel shows upload + transcript | |
| D2 | Mode switch clears output | Previous audio/waveform disappears | |
| D3 | Import reference audio | Click upload, select WAV, file name appears | |
| D4 | Generate with transcript | Enter transcript + text, generate, audio plays | |
| D5 | Low-quality mode (no transcript) | Toggle low-quality, leave transcript blank, generate works | |
| D6 | Missing audio file error | Try generate without uploading, error shown | |
| D7 | Missing transcript error | Normal mode, leave transcript blank, error shown | |
| D8 | Record audio (prod only) | Click record, grant mic, record, stop, use as reference | |
| D9 | Audio file size limit | Try uploading >50MB file, error shown | |
| D10 | Long reference accepted | A 2-minute reference with transcript generates; a reference over 300 s shows a "longer than the 300.0 seconds limit" error | |

## E. Voice Design Mode

| # | Check | Expected | Pass |
|---|-------|----------|------|
| E1 | Switch to Voice Design | Cmd+3 or click tab, panel shows description input | |
| E2 | Model gating | If wrong model loaded, warning + "Load 1.7B Design" button | |
| E3 | Generate with description | Enter voice description + text, generate, audio plays | |
| E4 | Empty description error | Leave description blank, try generate, error shown | |

## F. Export & Audio Format

| # | Check | Expected | Pass |
|---|-------|----------|------|
| F1 | Export WAV (default) | Cmd+S opens native save dialog, default .wav extension | |
| F2 | Saved WAV plays externally | Open saved file in QuickTime/VLC, audio plays correctly | |
| F3 | Switch format to MP3 | Settings > Audio > Default Format > MP3 | |
| F4 | Generate produces MP3 | Generate audio, verify blob is smaller than equivalent WAV | |
| F5 | Export MP3 | Cmd+S opens save dialog with .mp3 extension | |
| F6 | Saved MP3 plays externally | Open saved file in QuickTime/VLC, audio plays correctly | |
| F7 | Export folder setting | Settings > Browse, select folder, next export defaults there (Documents when unset) | |
| F8 | Filename format correct | File named `PrivateVoice_{Mode}_{YYYY-MM-DD_HHMMSS}.{ext}` in local time | |
| F9 | Switch back to WAV | Settings > WAV, generate, export, verify WAV output | |

## G. Voice Library

| # | Check | Expected | Pass |
|---|-------|----------|------|
| G1 | Recent items appear | Generate audio, open library, "Recent" tab shows item | |
| G2 | Save to library | Click save (Cmd+S on output), item appears in Saved tab | |
| G3 | Library survives restart | Close app, reopen, library items still present with audio | |
| G4 | Play from library | Click play on a saved item, audio plays | |
| G5 | "Use Voice" restores settings | Click "Use" on library item, mode/speaker/settings restored | |
| G6 | Delete from library | Delete an item, confirm it's gone | |
| G7 | Search filters items | Type in search, results filter correctly | |
| G8 | Recent cache rotates | Generate >10 items, oldest drops from Recent | |

## H. Settings Persistence

| # | Check | Expected | Pass |
|---|-------|----------|------|
| H1 | Theme persists | Change theme to Light, restart, still Light | |
| H2 | Export format persists | Set to MP3, restart, still MP3 | |
| H3 | Export folder persists | Set custom folder, restart, still shows that folder | |
| H4 | Default model persists | Change default model, restart, still set | |
| H5 | Reset to defaults works | Click Reset, confirm, all settings revert; onboarding is not shown again | |
| H6 | System info is accurate | GPU shows "Apple Silicon (MPS)", memory matches actual | |
| H7 | Whisper toggle enables | Settings > Optional Features > toggle "Auto-transcription" on, Whisper controls appear | |
| H8 | Whisper model selector works | Dropdown shows sizes (tiny, base, small, medium, large-v3, large-v3-turbo) with download sizes | |
| H9 | Load Whisper model | Click "Load Model", spinner + "Loading..." shown, status turns green with model + device info | |
| H10 | Unload Whisper model | Click "Unload", status returns to gray "No model loaded" | |
| H11 | Translation can be enabled | Settings > Optional Features > Translation helpers: model list shows NLLB Distilled 600M with its size; Load downloads and loads it | |
| H12 | Repair / Full rebuild | Settings > Environment > Repair (re-verify), relaunch: setup re-runs, models and library kept. Full rebuild asks for confirmation first | |

## I. Keyboard Shortcuts

| # | Check | Expected | Pass |
|---|-------|----------|------|
| I1 | Cmd+Enter | Generates audio | |
| I2 | Cmd+S | Opens save dialog (when audio present) | |
| I3 | Cmd+1 | Switch to Custom Voice | |
| I4 | Cmd+2 | Switch to Voice Clone | |
| I5 | Cmd+3 | Switch to Voice Design | |
| I6 | Space | Play/pause audio (when not in text input) | |
| I7 | Escape | Close open panel (settings/library/help) | |
| I8 | Debug button | The `</>` button (bottom right) toggles the debug console (there is no keyboard shortcut) | |

## J. Error Handling & Edge Cases

| # | Check | Expected | Pass |
|---|-------|----------|------|
| J1 | Readable error messages | All errors display as plain text, never `[object Object]` | |
| J2 | Cancel during generation | Click Cancel or press Escape, generation stops, no error shown | |
| J3 | Generation timeout | (Hard to test) After 30 min, a single generation aborts with a timeout error | |
| J4 | Model switch during generation | Model menu and Load buttons are disabled while a generation or batch runs, with the reason as a tooltip | |
| J5 | Offline after model cached | Disconnect network, relaunch, load a cached model and generate: works normally | |
| J6 | Port conflict recovery | Run `python3 -m http.server 8765`, launch app: it starts on 8766 and leaves the other process alone | |
| J7 | Empty text returns error | All modes: clear text, click Generate — error "Text cannot be empty" | |
| J8 | Model compatibility error is user-friendly | Load CustomVoice model, switch to Voice Clone, generate — error says "Voice Clone requires a Base model" (no internal metadata) | |
| J9 | Cancel button visible during generation | Start generation, "Cancel" button appears below elapsed timer | |
| J10 | Cancel stops generation cleanly | Click "Cancel" during generation — "Stopping...", generation stops within about a second, no error banner shown | |
| J11 | No network use after setup | With models cached, a network monitor shows no connections from PrivateVoice or its Python on launch, model switch, generation, transcription or translation | |
| J12 | Engine crash recovery | `pkill -f tts_server.main` while the app runs: "speech engine stopped unexpectedly" banner with Restart; Restart brings it back | |

## K. Automated Tests

| # | Check | Command | Pass |
|---|-------|---------|------|
| K1 | TypeScript type check | `pnpm check` — 0 errors | |
| K2 | Frontend unit tests | `pnpm test:run` — all pass | |
| K3 | Python backend tests | `cd python && uv run pytest tests/` — all pass | |
| K4 | Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml` — all pass | |
| K5 | E2E tests | `pnpm test:e2e` — all pass | |

## L. Whisper Transcription

| # | Check | Expected | Pass |
|---|-------|----------|------|
| L1 | Load Whisper from Settings | Settings > enable Whisper > select "base" > Load Model > green status dot | |
| L2 | Auto-transcribe button visible | Voice Clone mode with reference audio imported — "Auto-transcribe" link appears | |
| L3 | Auto-transcribe fills transcript | Click "Auto-transcribe", spinner shown, transcript textarea fills with text | |
| L4 | Transcription result is editable | After auto-transcribe, modify the transcript text freely | |
| L5 | Auto-transcribe without Whisper loaded | Import audio in Voice Clone, click "Auto-transcribe" — auto-loads base model first | |
| L6 | Transcription error handling | If transcription fails, red error text appears below transcript | |
| L7 | Unload Whisper after use | Settings > Unload Whisper > status returns to gray | |

---

## Sign-off

| Role | Name | Date | Notes |
|------|------|------|-------|
| Tester | | | |
| Developer | | | |

**99 test cases** across sections A-L must pass before a release.
