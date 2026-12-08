# Security Policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub Security Advisories:

**https://github.com/jmoore2333/PrivateVoice/security/advisories/new**

(Repository **Security** tab > **Report a vulnerability**.)

Do not open a public issue, pull request or discussion for a suspected vulnerability. Include the PrivateVoice version, your operating system and hardware, steps to reproduce, and the impact you expect. PrivateVoice is maintained by one person in their spare time, so there is no guaranteed response time; you will get an acknowledgement in the advisory thread, and fixes are released as a new version.

## Supported versions

Only the latest release receives security fixes. Please check that you can reproduce the issue on the [latest release](https://github.com/jmoore2333/PrivateVoice/releases/latest) before reporting.

| Version | Supported |
|---|---|
| Latest release | Yes |
| Anything older | No |

## Security model

PrivateVoice is a desktop app made of a Tauri (Rust) shell, a Svelte UI in the system WebView, and a Python FastAPI speech engine (the sidecar) that the shell starts and stops.

- **Loopback only.** The engine listens on `127.0.0.1` only, on port 8765 or the first free port from 8766 to 8770. Release builds ignore any environment setting that would bind elsewhere.
- **Per-launch token.** The shell generates a random 48-character token at each launch and passes it to the engine. Every request except CORS preflight must send it in the `X-API-Key` header, or the engine answers 401. The token is never written to disk. The UI does not send the token, or treat the engine as ready, until the shell has verified that the process listening on the port is its own engine, so a program that grabs the port first never receives it.
- **Restricted UI.** The release content security policy limits network connections to the app itself and the engine ports. The UI can read and write files only in its voice library folder, plus files the user picks in a Save or Open dialog, and can open only the project's GitHub pages and its Buy Me a Coffee page.
- **Request limits.** Request bodies, uploaded audio (50 MB), audio duration, text length and batch size are capped (see [docs/API_REFERENCE.md](docs/API_REFERENCE.md)). Only one heavy task runs at a time; others get 409. The interactive API docs (`/docs`, `/redoc`, `/openapi.json`) are disabled in release builds.
- **Pinned supply chain.** The bundled `uv` is verified against a pinned SHA-256. First-run setup installs Python and its packages from hash-locked lock files (`uv.lock`, exported per GPU variant), with no resolution and no source builds on the user's machine. Models are pinned to exact Hugging Face commits, every file is checked against a pinned SHA-256, and model configs that would load remote code are refused.
- **Network use.** The app contacts GitHub (Python runtime), PyPI and download.pytorch.org (packages) during setup, and Hugging Face the first time each model is used. After that it makes no network requests. There is no telemetry and no auto-updater; telemetry opt-outs are set for the engine's libraries and any Hugging Face token in the environment is removed.
- **Logs.** Server logs and the Debug console contain lengths, ids and settings, never user text, transcripts or file names.
- **Process lifetime.** Quitting the app stops the engine; the engine also exits when the app's stdin pipe closes (crash or force quit). On the next launch, a leftover engine is reclaimed only if it runs from PrivateVoice's own app-data folder and no running PrivateVoice owns it.

### Known limitations

- Release builds are **not code-signed or notarized** (macOS Gatekeeper and Windows SmartScreen will warn). Verify downloads with `SHA256SUMS.txt` and `gh attestation verify <file> --repo jmoore2333/PrivateVoice`; see the [README](README.md#install).
- Only macOS on Apple Silicon is tested by the maintainer. Windows and Linux builds are produced by CI but not exercised by hand.
- The token protects against other local programs and web pages, not against malware already running as your user, which can read the app's memory.

### In scope

The desktop app, the speech engine and its local API, the first-run installer and runtime setup, the Windows installer hooks, the release workflow and its published assets, and the privatevoice.org website.

### Out of scope

- Vulnerabilities in third-party models, PyTorch, or other dependencies that PrivateVoice does not make reachable (please report those upstream).
- The development-only `mcp-bridge` Cargo feature and the `privatevoice-control` developer plugin, which are never part of a release build.
- Attacks that require an already compromised user account or physical access.
