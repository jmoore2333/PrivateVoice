# Changelog

All notable changes to PrivateVoice. Versions follow the app version in `package.json`.

## 1.0.5 (2026-12-08)

Tested only on macOS (Apple Silicon). Windows and Linux builds are produced by CI but were not exercised by the maintainer.

### Upgrade notes

- **The Python runtime is rebuilt once.** The first launch after updating installs the new runtime (a few minutes, needs the network). Downloaded models and your voice library are kept.
- **Windows users upgrading from 1.0.4:** the *old* 1.0.4 uninstaller still runs during this one upgrade and may ask about deleting data. Answer so that you keep your data: **Yes** to keeping the voice library and **No** to removing models, or choose **Do not uninstall** on the installer's first page. From 1.0.5 on, upgrades never ask and never delete data.
- **onnxruntime device-ID folder (macOS):** if you installed after 2026-08-17, onnxruntime may have created `~/Library/Application Support/Microsoft/DeveloperTools/.onnxruntime`. 1.0.5 pins an onnxruntime without that collector and disables its telemetry, but the folder is shared with other Microsoft tools, so PrivateVoice does not delete it. Remove it yourself if nothing else on your Mac uses it.
- **macOS 14 (Sonoma) or later is now required** on Apple Silicon.
- **Windows:** new installs keep the runtime and models in `%LOCALAPPDATA%\com.privatevoice.desktop\python_env`. Existing installs keep using `%APPDATA%\com.privatevoice.desktop\python_env`; nothing is moved.

### Security & privacy

- The speech engine always binds to `127.0.0.1` in release builds, whatever the environment says. The UI trusts the engine, and sends it the per-launch access token, only after the shell has verified that the process on the port is its own engine.
- No telemetry: the engine starts with `ORT_DISABLE_TELEMETRY=1`, `HF_HUB_DISABLE_TELEMETRY=1`, `HF_HUB_DISABLE_IMPLICIT_TOKEN=1`, `DO_NOT_TRACK=1` and Gradio analytics off. onnxruntime is pinned to 1.28.0, which has no Microsoft telemetry collector. Any `HF_TOKEN`, `HUGGING_FACE_HUB_TOKEN`, `HF_TOKEN_PATH` or `HF_ENDPOINT` in your environment is removed, so downloads are anonymous.
- Models are pinned to exact Hugging Face commits and every file is checked against a pinned SHA-256; a corrupt file is downloaded again. Model configs that could load remote code are refused. Models already downloaded load fully offline.
- Request limits: text 2,000 characters, style instruction 500, voice description 1,000, reference transcript 2,000, batch 200 items / 200,000 characters, uploads 50 MB (refused while uploading), reference audio 0.5–300 s, transcription audio 10 minutes.
- Logs and the Debug console no longer contain user text, voice descriptions, transcripts, translations or file names. Transcription audio is decoded in memory.
- `/docs`, `/redoc` and `/openapi.json` are disabled in release builds.
- The UI's file access is limited to the voice library folder (plus files picked in a Save/Open dialog); it can only open the project's GitHub and Buy Me a Coffee links. A release-only content security policy limits connections to the engine ports.
- Releases are created as drafts with `SHA256SUMS.txt` and a GitHub build-provenance attestation for every asset. Verify with `gh attestation verify <file> --repo jmoore2333/PrivateVoice`.
- CI actions are pinned to commit SHAs with least-privilege tokens; Dependabot is configured. Added [SECURITY.md](SECURITY.md).

### Installer/runtime

- New first-run installer built around a hash-locked runtime: Python dependencies are defined in `python/pyproject.toml`, locked in `python/uv.lock`, and installed from per-GPU `pylock` exports with `--require-hashes --no-build`. Nothing is resolved or built on your machine. The bundled `uv` (0.13.12) is verified against a pinned SHA-256.
- Runtime: CPython 3.11.18 and torch 2.14.1 on every variant. GPU mapping: Apple Silicon uses MPS; NVIDIA Turing or newer with driver R580+ uses CUDA 13.2; older NVIDIA GPUs or drivers use CUDA 12.6 (best effort); AMD on Linux uses ROCm 7.2 when ROCm works; everything else uses the CPU. If the GPU check after install fails, setup falls back to the CPU build and says why.
- App updates that change only the server code apply in seconds and offline. A dependency change builds a new environment next to the old one, which stays until the new one passes verification.
- **Repair** and **Full rebuild** (Settings > Environment) now run at the next launch, after the engine has stopped. Neither ever deletes downloaded models or the voice library.
- The engine uses port 8765, or the first free port from 8766 to 8770 if another program holds 8765.
- Quitting the app any way stops the engine and frees its memory. The engine also exits when the app crashes or is force-quit, and on Windows it is tied to the app process. A leftover engine is reclaimed on the next launch only if it is PrivateVoice's own and no running PrivateVoice owns it.
- Launching PrivateVoice while it is already running focuses the existing window.
- If the engine crashes, a banner shows the exit code and a **Restart** button.
- Windows uninstaller (from 1.0.5): upgrades never prompt or delete data. A real uninstall asks whether to keep the voice library (default keep) and whether to remove models and the runtime (default keep). A silent uninstall keeps everything.
- `gradio`, `pillow` and `pandas` are no longer installed.

### Fixes

- **Cancel** now stops generation on the engine within about a tenth of a second; a batch stops at the current item. The cancelled request returns HTTP 499.
- Only one heavy task (generation, batch, model load/unload, transcription, translation) runs at a time; a second request gets a clear "busy" message (HTTP 409). Model switching is disabled while a generation or batch runs.
- Long text in Custom Voice and Voice Clone is generated sentence by sentence, which keeps memory roughly constant (a 629-character text peaked at 6.5 GB instead of 16 GB on 0.6B) and is faster. Korean keeps its spaces between sentences.
- Voice Clone accepts references up to 300 s; low-quality (x-vector) mode uses the first 60 s. The low-quality checkbox always matches what is sent, and Clear really removes the reference.
- MP3 at 192, 256 and 320 kbps is now really encoded at that bitrate (earlier versions produced 160 kbps). New **MP3 Bitrate** setting.
- Translation no longer truncates long text, recognises German, French, Spanish, Portuguese and Italian when auto-detecting, and translates text it only auto-detected as the target language.
- Batch: output names keep non-Latin letters, duplicates get ` (2)`, ` (3)`, MP3 batches no longer produce `.wav.mp3`, Windows reserved names are handled, `.md` files are accepted, drag and drop works in the desktop app, and **Process All** cannot be started twice.
- Model download progress shows bytes, rate and time left in a banner, including when a corrupt cached file is re-downloaded. No model downloads until you click **Get Started** on the welcome screen.
- Export always uses the native save dialog, opens in your Export Folder (or Documents), shows errors, and names files with the local date and time.
- Voice library: crash-safe index with a backup copy, read-only mode with **Try again** when the index cannot be read, audio loaded on first play, writes run one at a time, Export/Delete/Rename work from the Library and Recent, and each Recent entry keeps its own audio. The Recent cache size is configurable.
- Settings: Light theme works on a dark-mode OS, System theme follows OS changes, Reset asks for confirmation and no longer re-runs onboarding, Full rebuild asks for confirmation.
- Keyboard and accessibility: Library, Settings, Help, Rename and Welcome are proper modal dialogs with focus trapping; Space no longer hijacks buttons and fields; Escape closes only the topmost panel; text colours meet WCAG AA in both themes.
- Debug console: Refresh no longer duplicates lines.
- Engine errors with 409/413/422 show the server's explanation in the UI.
- Help gained a **Privacy & Network Use** section and accurate platform information.

### Removed

- **Intel Mac builds.** macOS support is Apple Silicon only; PyTorch no longer publishes Intel macOS wheels for the versions PrivateVoice needs.
- The settings `showWaveform` and `wavChannels`, which had no effect.
- `python/requirements.txt`, `python/requirements.sha256` and the `update-requirements-hash` / `verify-dependency-hash` scripts (replaced by `pyproject.toml` + `uv.lock`).
- Nine unused UI components.
- Codecov upload in CI (coverage is a workflow artifact).

## 1.0.4 (2026-08-15)

- Batch mode keeps the voice settings visible and shows the configuration a batch will use.
- Oversized batch text files are rejected before upload, with the file named.
- A stall watchdog replaces the total batch timeout and cancels the engine; cancels and timeouts are reported accurately.
- Device memory is reclaimed between batch items, and a failing item is named.
- Sidecar log lines are classified by content instead of always as errors.
- Help documents real model capabilities and batch settings.
- The engine reports the app version from a single source.

## 1.0.3 (2026-08-15)

- Saved cloned voices are reusable: a saved Voice Clone stores its reference recording and transcript and reopens in Voice Clone ([#11](https://github.com/jmoore2333/PrivateVoice/issues/11)).
- Library items can be renamed.
- Reference audio restored from a saved voice renders in the waveform.
- New cross-platform release workflow builds macOS, Windows and Linux installers from a version tag.

## 1.0.2 (2026-02-13)

- Optional seed for reproducible generation in all three modes.
- WAV sample rate and bit depth controls.
- Batch processing of multiple `.txt` files into a ZIP (opt-in in Settings), with `/generate/batch`, `/batch-progress` and `/cancel-generation`.
- MIT licence file added.

## 1.0.1 (2026-02-13)

First tagged release.

- Lightweight installer: Python and dependencies are installed with `uv` on first launch instead of a bundled PyInstaller sidecar.
- Windows (NSIS) and Linux (.deb) builds alongside macOS.
- Opt-in local text translation and Whisper auto-transcription.
- Lead-in stabilization toggles for Custom Voice and Voice Design.
- Model and cache data scoped to the app's data folder; Windows uninstaller can keep the voice library.
- Local API protected by a per-launch token; backend 500 errors sanitized.
- Fixes for orphaned sidecars holding port 8765, CORS preflight, waveform rendering and the Windows taskbar icon.
