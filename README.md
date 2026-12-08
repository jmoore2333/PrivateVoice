# PrivateVoice

**Local text-to-speech that never leaves your machine.** Generate natural speech, clone voices, and design new ones — powered by [Qwen3-TTS](https://huggingface.co/Qwen) models running entirely on your hardware.

No cloud APIs. No subscriptions. Your text and audio are never uploaded.
Have ideas or requests? Open an issue or PR, or [support the project](#support).

<p align="center">
  <img src="docs/images/screenshot-custom-voice.png" alt="PrivateVoice — Custom Voice mode" width="720" />
</p>

---

## Three Ways to Generate Speech

<table>
<tr>
<td width="33%" valign="top">

### Custom Voice
Pick from preset speakers, choose a language, and type your text. Optionally add style instructions to control tone and delivery.

</td>
<td width="33%" valign="top">

### Voice Clone
Record or import a reference audio clip, and PrivateVoice will generate new speech in that voice. Includes optional Whisper auto-transcription.

</td>
<td width="33%" valign="top">

### Voice Design
Describe the voice you want in plain text — *"warm baritone, slight British accent, nature documentary narrator"* — and the model creates it.

</td>
</tr>
</table>

<p align="center">
  <img src="docs/images/screenshot-voice-clone.png" alt="Voice Clone mode" width="355" />
  <img src="docs/images/screenshot-voice-design.png" alt="Voice Design mode" width="355" />
</p>

## Key Features

- **Runs locally** — inference on your own hardware. Your text, recordings, voices and generated audio are never uploaded.
- **Lightweight installer** — ships a small desktop app; installs a pinned Python runtime on first launch and downloads each model the first time you use it.
- **5 model variants** — from fast 0.6B to higher-quality 1.7B, with one-click switching between compatible models.
- **Deterministic seed control** — optional seed input for reproducible generations across Custom Voice, Voice Clone, and Voice Design.
- **Voice library** — save generated audio and cloned voices, organize with tabs (Recent / Saved Voices / Audio), search, rename, export and replay.
- **Export to WAV or MP3** — MP3 at 128/192/256/320 kbps, plus WAV sample rate and bit depth controls.
- **Batch processing** — queue multiple `.txt` or `.md` files and generate a ZIP of per-file outputs with progress tracking and cancellation.
- **Optional Whisper transcription** — auto-fill Voice Clone transcripts from reference audio.
- **Optional translation** — translate input text locally before generating speech (NLLB-200 600M, non-commercial licence; see [Licenses](#licenses)).
- **Keyboard shortcuts** — `Cmd/Ctrl+Enter` to generate, `Cmd/Ctrl+S` to save, `Space` to play/pause, and more.
- **Debug console** — live logs and system info for troubleshooting. Logs never contain your text.

## Platform Support

| Platform | Download | Status |
|---|---|---|
| **macOS 14 (Sonoma) or later, Apple Silicon** | `.dmg` | Tested. GPU acceleration via MPS. |
| **Windows x64** | NSIS `-setup.exe` | Published, **untested by the maintainer**. NVIDIA CUDA or CPU. |
| **Linux x64** (glibc 2.28+) | `.deb`, `.rpm`, `.AppImage` | Published, **untested by the maintainer**. NVIDIA CUDA, AMD ROCm or CPU. The AppImage had a known UI freeze in earlier testing ([details](docs/appimage-issues.md)); prefer the `.deb` or `.rpm`. |
| **Intel Macs** | — | Not supported. No Intel build is published. |

Apple Silicon (MPS) is the only tested GPU path. NVIDIA CUDA and AMD ROCm support exists but is untested; when no supported GPU is found, PrivateVoice runs on the CPU (much slower).

### Requirements

- **RAM:** 16 GB recommended. The app checks free memory before loading a model: 0.6B models need about 8 GB, 1.7B models about 12 GB.
- **Disk:** first-run setup needs free space for the Python runtime (models not included): about 3 GB on Apple Silicon, 4 GB for CPU-only, 12 GB with NVIDIA CUDA, 25 GB with AMD ROCm. Each model adds 2.5–4.5 GB (see [Model Reference](#model-reference)).
- **Network:** needed for first-run setup and for the first use of each model. See [Security & privacy](#security--privacy).

### Input limits

| Input | Limit |
|---|---|
| Text per generation, batch item or translation | 2,000 characters |
| Custom Voice style instruction | 500 characters |
| Voice Design description | 1,000 characters |
| Voice Clone reference transcript | 2,000 characters |
| Batch | 200 items and 200,000 characters in total |
| Uploaded audio file | 50 MB |
| Voice Clone reference audio | 0.5 s to 300 s (5–15 s recommended; low-quality mode uses only the first 60 s) |
| Audio for auto-transcription | 10 minutes |

Reference audio can be WAV, AIFF, FLAC, Ogg or MP3. Only one heavy task (generation, batch, model load, transcription or translation) runs at a time.

## Install

Download the latest release from [GitHub Releases](https://github.com/jmoore2333/PrivateVoice/releases/latest).

**macOS:** the app is not signed with an Apple Developer ID and is not notarized, so Gatekeeper blocks the first launch. After dragging PrivateVoice to Applications, either right-click (Control-click) the app and choose **Open**, or try to open it once, then go to **System Settings > Privacy & Security** and click **Open Anyway**. Do not disable Gatekeeper globally.

**Windows:** the installer is not code-signed, so Microsoft Defender SmartScreen may warn you. Click **More info**, then **Run anyway**.

**Verify your download** (recommended, especially because the builds are unsigned). Each release includes `SHA256SUMS.txt`, and every asset has a GitHub build-provenance attestation:

```bash
# macOS / Linux: run in the folder that holds the download and SHA256SUMS.txt
shasum -a 256 -c SHA256SUMS.txt --ignore-missing

# Windows (PowerShell): compare the output with the line in SHA256SUMS.txt
Get-FileHash .\PrivateVoice_<version>_x64-setup.exe -Algorithm SHA256

# Any platform, with the GitHub CLI: proves the file was built by this repository's release workflow
gh attestation verify <file> --repo jmoore2333/PrivateVoice
```

### First launch

On first launch PrivateVoice:
1. Detects your hardware and picks a matching PyTorch build (MPS, CUDA 13.2, CUDA 12.6, ROCm or CPU)
2. Checks free disk space
3. Installs a private copy of Python 3.11 and the hash-locked dependencies into the app's data folder
4. Starts the local speech engine

Meanwhile a welcome screen asks which model to use. No model is downloaded until you click **Get Started**; the chosen model then downloads once the engine is ready.

This takes a few minutes. Later launches skip setup and start in seconds. Updating the app rebuilds the Python runtime only when its dependencies changed; your models and voice library are kept.

### Build from source

```bash
pnpm install
cd python && uv sync && cd ..   # macOS; on Windows/Linux use `uv sync --extra cpu`
pnpm tauri dev                  # development with hot reload
```

For a release build:

```bash
# macOS / Linux
./scripts/build-release.sh

# Windows (PowerShell)
.\scripts\build-release.ps1
```

See the [Development Guide](docs/DEVELOPMENT.md) for details.

## Model Reference

| Model | Download | Custom Voice | Voice Clone | Voice Design |
|---|---|:---:|:---:|:---:|
| `0.6b` (0.6B-CustomVoice) | ~2.5 GB | Yes | — | — |
| `0.6b-base` (0.6B-Base) | ~2.5 GB | — | Yes | — |
| `1.7b` (1.7B-CustomVoice) | ~4.5 GB | Yes | — | — |
| `1.7b-base` (1.7B-Base) | ~4.5 GB | — | Yes | — |
| `1.7b-design` (1.7B-VoiceDesign) | ~4.5 GB | — | — | Yes |

Optional models, downloaded only if you use the feature: Whisper for auto-transcription (about 80 MB for `tiny` up to ~3.1 GB for `large-v3`; `large-v3-turbo` is ~1.6 GB) and NLLB-200 distilled 600M for translation (~2.5 GB). Sizes are decimal GB, from the pinned file lists.

The app shows compatibility indicators on mode tabs and offers one-click model loading when you switch to an incompatible mode.

## How It Works

```
┌─────────────────────────────────────────────────────┐
│  Svelte 5 Frontend  (TypeScript + Tailwind CSS 4)   │
│  ↕ HTTP 127.0.0.1:8765 (or 8766-8770), token auth   │
│  Python FastAPI Server  (Qwen3-TTS inference)       │
│  ↕ managed by                                       │
│  Tauri 2 Rust Shell  (sidecar lifecycle, native OS) │
└─────────────────────────────────────────────────────┘
```

The Tauri desktop shell starts a Python sidecar that runs the TTS models, and stops it when you quit. The Svelte frontend talks to it over HTTP on the loopback interface. The Python runtime, model weights and caches live in app-scoped folders; nothing is installed into your system Python or global caches.

## Security & privacy

**Local only.** Speech generation, transcription and translation run on your machine. Your text, recordings, cloned voices and generated audio are never uploaded.

**The local server.** The speech engine listens on `127.0.0.1` only (port 8765, or the first free port from 8766 to 8770). Every request must carry a random 48-character token that the app generates at each launch and keeps in memory, so other programs and web pages on your computer cannot use the engine. The app sends the token only after it has checked that the process on the port is its own engine. The UI's content security policy only allows connections to those local ports, its file access is limited to the voice library folder (plus files you pick in a Save or Open dialog), and it can only open the project's GitHub page and the Buy Me a Coffee page in your browser.

**When PrivateVoice uses the network:**

| When | Hosts | What is downloaded |
|---|---|---|
| First-run setup, an update that changes the Python runtime, or **Full rebuild** | `github.com` (and GitHub's download CDN) | Python 3.11 from [python-build-standalone](https://github.com/astral-sh/python-build-standalone), fetched by the bundled `uv` |
| | `pypi.org`, `files.pythonhosted.org` | Python packages |
| | `download.pytorch.org` (Windows and Linux only) | PyTorch builds for your GPU or CPU |
| First use of each model | `huggingface.co` and Hugging Face's download CDN | Model files |

Every package is pinned by SHA-256 in a lock file, and nothing is resolved on your machine. Every model is pinned to an exact Hugging Face commit, and every file is checked against a pinned SHA-256; a corrupt file is downloaded again from the same commit. Model configs that would load remote code are refused. Whisper and the translation model are downloaded only if you enable those features.

**After that, no network use.** Loading models that are already downloaded and generating speech make no network requests, so the app works offline. There is no auto-updater.

**No telemetry.** The app has no analytics, crash reporting or telemetry. The engine is started with telemetry opt-outs for its libraries (`ORT_DISABLE_TELEMETRY=1` for onnxruntime, `HF_HUB_DISABLE_TELEMETRY=1` for Hugging Face, `DO_NOT_TRACK=1`, and Gradio analytics off), and onnxruntime is pinned to a version without Microsoft's telemetry collector. Any Hugging Face token in your environment is removed, so downloads are anonymous. Logs and the Debug console never contain your text, voice descriptions, transcripts or file names.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Settings & Environment

Configure theme, default model/speaker, export format and folder, MP3 bitrate, auto-load behavior, and optional features (Whisper, translation, batch mode). The **Environment** section shows the GPU target, setup state and disk usage, with **Repair (re-verify)** and **Full rebuild** buttons if anything goes wrong. Both run at the next launch and keep your downloaded models and voice library.

## Advanced Generation Controls

- **Seed (optional):** available in each generation mode under `Advanced`. Use the same seed + same setup for reproducible outputs.
- **WAV tuning:** when export format is WAV, choose `Native / 8k / 16k / 22.05k / 24k / 44.1k / 48k` sample rates and `16/24/32-bit` depth.
- **Batch mode:** enable it in Settings, toggle `Batch mode`, add `.txt`/`.md` files, and generate all outputs using the current voice configuration. Results are saved as a ZIP.

## Storage & Uninstall

| Platform | Voice library | Python runtime and models (`python_env`) |
|---|---|---|
| macOS | `~/Library/Application Support/com.privatevoice.desktop/library` | `~/Library/Application Support/com.privatevoice.desktop/python_env` |
| Windows | `%APPDATA%\com.privatevoice.desktop\library` | `%LOCALAPPDATA%\com.privatevoice.desktop\python_env` (installs set up before 1.0.5 keep using `%APPDATA%\com.privatevoice.desktop\python_env`) |
| Linux | `~/.local/share/com.privatevoice.desktop/library` | `~/.local/share/com.privatevoice.desktop/python_env` |

`python_env` holds the runtime and all downloaded models and is usually several GB; it is safe to delete (the app reinstalls on next launch). `library` holds your saved voices and audio.

- **Windows:** the uninstaller asks whether to keep your voice library (default: keep) and whether to remove models and the Python runtime (default: keep). Upgrades never ask and never delete data. A silent uninstall (`/S`) keeps everything.
- **macOS:** quit the app and move it to the Trash. To free disk space, delete the `python_env` folder above; for a full wipe also delete `~/Library/Application Support/com.privatevoice.desktop`, `~/Library/Caches/com.privatevoice.desktop` and `~/Library/WebKit/com.privatevoice.desktop`.
- **Linux:** remove the package (for example `sudo apt remove privatevoice`), then delete the folders above if you no longer need them.

## Troubleshooting

- **First launch takes a while.** Setup downloads several hundred MB to several GB depending on your GPU. Keep the app open; progress is shown on the loading screen.
- **Setup failed or the engine will not start.** Open **Settings > Environment** and click **Repair (re-verify)**, or **Full rebuild**, then relaunch. Check free disk space and that the hosts in [Security & privacy](#security--privacy) are reachable.
- **"Speech engine stopped unexpectedly".** Use the **Restart** button in the banner. If it keeps happening, open the Debug console (the `</>` button at the bottom right) and include its log when you file an issue.
- **Port in use.** If another program holds port 8765, the app uses the next free port up to 8770. A leftover engine from a crashed PrivateVoice is stopped automatically.
- **Out of memory.** Use a 0.6B model, shorter text, or close other apps.
- **GPU not used (Windows/Linux).** Update your NVIDIA driver (R580 or newer for CUDA 13.2), then run **Repair**.

More in the [User Manual](USER_MANUAL_V1.0.md#14-troubleshooting).

## Development

```bash
pnpm install                    # frontend dependencies
cd python && uv sync && cd ..   # Python dev environment (python/.venv)
pnpm tauri dev                  # full app with hot reload
pnpm dev                        # frontend only (no TTS backend)

# Tests
pnpm test:run                   # unit tests (Vitest)
pnpm test:e2e                   # Playwright E2E
pnpm check                      # TypeScript/Svelte type check
cd python && uv run pytest tests/          # Python backend tests
cargo test --manifest-path src-tauri/Cargo.toml   # Rust tests (needs staged resources)
```

Test suites: 397 unit tests (Vitest, 21 files), 127 E2E tests (Playwright, 7 spec files), 232 Python backend tests (pytest, plus 2 opt-in tests skipped by default) and 90 Rust unit tests (`cargo test` on macOS). CI runs them on every pull request.

## Documentation

- [User Manual](USER_MANUAL_V1.0.md)
- [Changelog](CHANGELOG.md)
- [Security Policy](SECURITY.md)
- [API Reference](docs/API_REFERENCE.md)
- [Development Guide](docs/DEVELOPMENT.md)
- [Cross-Platform Notes](docs/crossplatform.md)
- [Production Test Procedure](docs/PRODUCTION_TEST_PROCEDURE.md)

## Support

If PrivateVoice is useful to you, you can support ongoing development.
Issues, feature requests, and PRs are always welcome.

<p align="center">
  <a href="https://www.buymeacoffee.com/jmoore2333" target="_blank" rel="noopener noreferrer">
    <img src="static/bmc-button.png" alt="Buy me a coffee" width="220" />
  </a>
</p>

## Licenses

PrivateVoice itself is released under the [MIT License](LICENSE).

The models are downloaded from Hugging Face and have their own licences:

| Model | Used for | Licence |
|---|---|---|
| Qwen3-TTS-12Hz (0.6B/1.7B CustomVoice, Base, VoiceDesign) | Speech generation | Apache-2.0 |
| faster-whisper (Systran tiny…large-v3, dropbox-dash large-v3-turbo) | Optional auto-transcription | MIT |
| NLLB-200 distilled 600M (facebook) | Optional translation | **CC-BY-NC-4.0 (non-commercial use only)** |

The translation model is only downloaded if you enable translation. Only clone voices you have the right to use.
