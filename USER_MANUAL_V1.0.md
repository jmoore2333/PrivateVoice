# PrivateVoice User Manual (v1.0)

Applies to: v1.0.5  
Updated: December 8, 2026

## 1. What PrivateVoice Does

PrivateVoice generates speech locally with Qwen3-TTS.
You can:
- use preset speakers (Custom Voice)
- clone a voice from reference audio (Voice Clone)
- create a voice from a description (Voice Design)

See [CHANGELOG.md](CHANGELOG.md) for what changed in each version.

## 2. Platform Status

| Platform | Status |
|---|---|
| macOS 14 (Sonoma) or later, Apple Silicon | Tested. GPU acceleration via MPS. |
| Windows x64 | Builds published, untested by the maintainer. NVIDIA CUDA or CPU. |
| Linux x64 (.deb, .rpm, AppImage) | Builds published, untested by the maintainer. NVIDIA CUDA, AMD ROCm or CPU. |
| Intel Macs | Not supported. |

Apple Silicon (MPS) is the only tested GPU path. 16 GB of RAM is recommended: 0.6B models need about 8 GB free, 1.7B models about 12 GB.

The builds are not code-signed. On macOS, right-click the app and choose **Open**, or use **System Settings > Privacy & Security > Open Anyway**. On Windows, choose **More info > Run anyway** in SmartScreen. The [README](README.md#install) explains how to verify a download.

## 3. Installer Model

The installer is small. It does **not** include Python or the models.

On first launch the app:
1. detects your hardware (GPU/CPU) and picks a matching PyTorch build
2. checks free disk space (about 3 GB on Apple Silicon, 4 GB for CPU, 12 GB for NVIDIA CUDA, 25 GB for AMD ROCm, models not included)
3. installs a private copy of Python 3.11 with the bundled `uv`
4. creates a virtual environment and installs the hash-locked dependencies
5. verifies setup and starts the local speech engine

Meanwhile the welcome screen asks which model to use. No model is downloaded until you click **Get Started**; the chosen model downloads once the engine is ready.

If setup has already completed, future launches skip this process. An app update that changes the dependencies rebuilds the runtime once, next to the old one; your models and library are kept.

## 4. First Launch Expectations

- First launch can take several minutes
- A startup progress screen shows setup phases
- Network is required for setup and for the first use of each model
- No admin rights are needed (per-user install on Windows)

If setup fails or is interrupted, open **Settings -> Environment** and use the repair controls.

## 5. Generation Modes

### 5.1 Custom Voice

Use one of the preset speakers.

Steps:
1. Open `Custom Voice`
2. Enter text (max 2000 chars)
3. Select language and speaker
4. (Optional) add style instruction (max 500 chars; the 0.6B model ignores it)
5. Click `Generate`

Required model: `0.6b` or `1.7b`

Lead-in behavior:
- By default, PrivateVoice uses a stable lead-in path to reduce short filler speech at the start of generated audio.
- If you want the original model-default expressive behavior, disable `Stable Custom Voice lead-in` in `Settings -> Advanced`.

Seed control:
- Open the `Advanced` section in the panel and set an optional seed.
- Reusing the same seed (with the same model/device/runtime) produces reproducible sampling behavior.

### 5.2 Voice Clone

Clone voice from reference audio.

Steps:
1. Open `Voice Clone`
2. Provide reference audio (record or import WAV, AIFF, FLAC, Ogg or MP3, up to 50 MB)
3. Enter transcript (or use low-quality mode)
4. Enter target text
5. Click `Generate`

Required model: `0.6b-base` or `1.7b-base`

Notes:
- 5-15 seconds of clear speech works best. References from 0.5 s to 300 s are accepted. Low-quality mode uses only the first 60 s; with a transcript, the whole clip is used, and the 2000-character transcript limit means about 2 minutes of speech is the practical maximum.
- `Clear` removes the reference clip so it is not used or saved.
- Saving a Voice Clone result also saves its reference recording, so you can reuse the voice later from the Library (it opens in Voice Clone).
- If recording is unavailable in your environment, importing audio still works.
- Only clone voices you have the right to use.

Seed control:
- Voice Clone also supports the optional `Advanced` seed field for reproducible generation.

### 5.3 Voice Design

Create a voice from descriptive text.

Steps:
1. Open `Voice Design`
2. Describe the target voice (max 1000 chars)
3. Enter target text
4. Click `Generate`

Voice Design generates long text in one take, so very long text uses more memory than in the other modes.

Required model: `1.7b-design`

Lead-in behavior:
- Voice Design also uses stable lead-in by default to reduce minor front filler.
- You can switch back to model-default behavior with `Stable Voice Design lead-in` in `Settings -> Advanced`.

Seed control:
- Voice Design supports the same optional `Advanced` seed input for reproducibility.

## 6. Model Compatibility Reference

| Model | Custom Voice | Voice Clone | Voice Design |
|---|:---:|:---:|:---:|
| `0.6b` | Yes | No | No |
| `1.7b` | Yes | No | No |
| `0.6b-base` | No | Yes | No |
| `1.7b-base` | No | Yes | No |
| `1.7b-design` | No | No | Yes |

When incompatible, the app shows warnings and model-load actions.

## 7. GPU Selection (Windows and Linux, untested)

GPU detection runs at first setup, on Repair, and once after an update that changes the hardware mapping:
- NVIDIA Turing or newer (RTX 20xx to RTX 50xx) with driver R580 or newer: CUDA 13.2
- Older NVIDIA GPUs, or an older driver (R525+ on Linux, R528+ on Windows): CUDA 12.6, best effort
- RTX 50-series on a driver older than R580: CPU, with a prompt to update the driver and then run Repair
- AMD on Linux, when ROCm works: ROCm 7.2
- AMD on Windows, Intel GPUs and everything else: CPU

If the GPU check after install fails, setup installs the CPU build instead and shows why. If `flash_attn` is not installed, attention falls back to SDPA.

## 8. Whisper Auto-Transcription

Whisper is optional and can auto-fill Voice Clone transcript text.

Enable:
1. Open `Settings`
2. Enable `Auto-transcription`
3. Pick/load Whisper model

Use:
1. Add reference audio in Voice Clone
2. Click `Auto-transcribe`
3. Review transcript and generate

## 9. Translation Helpers (Optional, Separate from Whisper)

Translation helpers are independent from Whisper.
You can enable translation without enabling auto-transcription.

Enable and load:
1. Open `Settings`
2. In `Optional Features`, enable `Translation helpers`
3. Select a translation model
4. Click `Load Model` (first load downloads model files)

Current model option:
- `NLLB Distilled 600M` (download: ~2.5 GB). This model is licensed **CC-BY-NC-4.0: non-commercial use only**.

Use:
1. In any mode, set your target speech language
2. Enter your input text
3. Click `Translate text to <Language>`
4. The text is translated locally, then used for generation

Notes:
- Long text is translated sentence by sentence; nothing is cut off (max 2000 chars per request)
- If you choose a source language equal to the target, text is returned unchanged; text that is only auto-detected as the target language is still translated
- If translation model is not loaded, translation requests are rejected until loaded
- First-time model download can be slow depending on network

## 10. Library and Export

### Save to Library

- `Save` (`Cmd/Ctrl + S`) stores generated output in the library
- Tabs: `Recent`, `Saved Voices`, `Audio`
- Rename, Export and Delete work from the Library and from Recent items; Delete asks for confirmation
- The number of Recent items is set in Settings (Recent Cache Size)
- If the library index cannot be read, the library becomes read-only and offers `Try again`; `Start a new library index` appears only when the index file is damaged. Your audio files are never deleted by this.

### Export

- `Export` opens the native save dialog, starting in your Export Folder (or Documents)
- File names look like `PrivateVoice_CustomVoice_2026-12-08_143015.wav` (local date and time)
- Formats: WAV or MP3, controlled by Settings
- MP3 bitrate: 128, 192 (default), 256 or 320 kbps

WAV format controls:
- When default format is WAV, you can set sample rate and bit depth:
  - Sample rate: Native, 8000, 16000, 22050, 24000, 44100, 48000 Hz
  - Bit depth: 16-bit, 24-bit, 32-bit PCM
- These controls apply to one-off generation and batch processing when WAV is selected.

## 11. Settings Overview

Key settings include:
- Theme
- Default model / default speaker
- Auto-load model
- Stable Custom Voice lead-in
- Stable Voice Design lead-in
- Export folder + default format
- WAV sample rate + WAV bit depth (shown when format is WAV)
- MP3 bitrate
- Recent cache size
- Whisper auto-transcription controls
- Translation helper controls (separate toggle, model, load/unload, status)
- Batch mode visibility toggle (Optional Features, off by default)
- Debug console on startup
- Reset to Defaults (asks for confirmation; keeps onboarding completed)

## 12. Batch Processing

Batch mode allows processing multiple text files into individual audio outputs.
It is hidden by default until enabled in Settings.

Use:
1. Open `Settings -> Optional Features` and enable `Batch mode`
2. In the main workspace input panel, toggle `Batch mode` on
3. Add one or more `.txt` or `.md` files (drag/drop or browse); up to 200 items and 200,000 characters in total
4. Review/edit output filenames
5. Click `Process All`
6. Monitor batch progress and current item
7. Download resulting ZIP when complete

Behavior:
- Batch uses your current mode and voice configuration (speaker/instruction, clone reference, or voice description).
- Batch uses your current export format settings (WAV/MP3, including WAV sample rate/bit depth when applicable).
- Batch runs items sequentially on the loaded model.
- In Voice Clone batch mode, reference audio is required, and reference text is required unless low-quality mode is enabled.
- `Cancel` stops the current item; no ZIP is produced for a cancelled batch.
- If one item fails, the batch stops and names the failing item.
- Output names keep non-Latin letters; duplicates get ` (2)`, ` (3)` suffixes.
- Model switching is disabled while a batch runs.

### Environment Section (New)

The `Environment` section shows:
- setup state (ready, update needed, corrupted, etc.)
- GPU target
- environment disk usage
- uv version
- venv path
- backend refresh reason when source/dependencies changed

Actions:
- `Repair (re-verify)`: re-detects the GPU and rebuilds the environment
- `Full rebuild`: also deletes and re-downloads the managed Python and package cache (asks for confirmation)

Both run at the next launch, and both keep your downloaded models and voice library. Use them if first-run setup or environment validation fails.

## 13. Keyboard Shortcuts

- `Cmd/Ctrl + Enter`: Generate
- `Cmd/Ctrl + S`: Save
- `Cmd/Ctrl + 1`: Custom Voice
- `Cmd/Ctrl + 2`: Voice Clone
- `Cmd/Ctrl + 3`: Voice Design
- `Space`: Play/pause (not when a button, link or text field has focus)
- `Escape`: Close the topmost panel or dialog, or cancel a rename

Shortcuts other than Escape pause while a dialog is open. `Cmd/Ctrl + Enter` does not start a batch.

## 14. Troubleshooting

### Setup takes too long

First launch may take time due to Python/dependency install and downloads.
Keep the app open until setup completes.

### Setup failed

Open **Settings -> Environment** and run `Repair` or `Full rebuild`, then relaunch.
Also verify network and free disk space.

### Speech engine stopped unexpectedly

A banner shows the exit code and a `Restart` button. If it keeps happening, open the Debug console (the `</>` button at the bottom right) and include its log when you report the problem. The log never contains your text.

### "Busy" messages

Only one heavy task (generation, batch, model load, transcription or translation) runs at a time. Wait for the current one to finish, or cancel it.

### Translation shows `Not Found` or endpoint errors

This usually means the app is running an older backend environment.
Use **Settings -> Environment -> Repair (re-verify)**, then restart.
If needed, run **Full rebuild** once.

### GPU not used

Check `System` and `Environment` sections in Settings.
If CUDA is unavailable, the app falls back to CPU. On NVIDIA, update the driver (R580 or newer for CUDA 13.2) and run `Repair`.

### Voice Clone errors

- Ensure Base model is loaded (`0.6b-base` or `1.7b-base`)
- Provide clear reference audio
- Try import if microphone recording is blocked

### Generated audio starts with filler speech

- Ensure `Stable Custom Voice lead-in` (Custom Voice) or `Stable Voice Design lead-in` (Voice Design) is enabled in `Settings -> Advanced`.
- If you prefer more expressive but less deterministic behavior, you can disable those toggles.

### Reproducibility does not match previous run

- Ensure the same mode/model is loaded.
- Reuse the same seed value.
- Keep the same hardware/backend (CPU/MPS/CUDA) and runtime versions.

### Model download issues

Models are fetched from Hugging Face the first time you use them (about 2.5 GB for 0.6B models, 4.5 GB for 1.7B models).
Check connectivity and available disk. A model whose files fail their integrity check is downloaded again; this needs the network.

### Out of memory

Use smaller models (`0.6b` / `0.6b-base`) and close other heavy apps.

## 15. Privacy and Network

- Generation, transcription and translation run locally; your text and audio are never uploaded
- The network is used only to install the runtime (first launch, an update that changes it, or Full rebuild: GitHub for Python, PyPI and, on Windows/Linux, download.pytorch.org for packages) and to download each model from Hugging Face the first time you use it, at a pinned version with integrity checks
- After that the app makes no network requests and works offline
- No telemetry or analytics; logs never contain your text
- The speech engine listens on `127.0.0.1` only (port 8765, or 8766-8770 if 8765 is taken) and requires a per-launch token

## 16. Advanced API Access

The local API is for the app's own UI. It requires a random `X-API-Key` token that the app generates at each launch and does not expose, so it is not meant for third-party scripting. For experiments, run the server by hand in dev mode (`TTS_SERVER_DEV=1`).

See endpoint details, limits and status codes in [docs/API_REFERENCE.md](docs/API_REFERENCE.md).
