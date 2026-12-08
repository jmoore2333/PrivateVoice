# PrivateVoice Development Guide

Complete guide for testing, running, and releasing PrivateVoice (formerly Qwen3-TTS Desktop).

## Table of Contents

- [Quick Start](#quick-start)
- [Development Setup](#development-setup)
- [Running the Application](#running-the-application)
- [Testing](#testing)
- [Building for Release](#building-for-release)
- [Release Checklist](#release-checklist)
- [Troubleshooting](#troubleshooting)
- [Dependency updates](#dependency-updates)

---

## Quick Start

```bash
# Clone and install
git clone https://github.com/jmoore2333/PrivateVoice.git
cd PrivateVoice
pnpm install
pnpm exec svelte-kit sync
(cd python && uv sync)       # macOS; Windows/Linux: uv sync --extra cpu

# Run tests
pnpm test:run

# Start development
pnpm tauri dev
```

---

## Development Setup

### Prerequisites

| Tool | Version | Install Command |
|------|---------|-----------------|
| Node.js | 22.12+ (CI uses 24) | `brew install node` |
| pnpm | 11.21.0 (`packageManager` in package.json) | `corepack enable` or `brew install pnpm` |
| Rust | stable | `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \| sh` |
| uv | 0.13.12 (`scripts/uv-version.txt`) | see https://docs.astral.sh/uv/ |

The Tauri CLI comes from the `@tauri-apps/cli` dev dependency (`pnpm tauri ...`); no `cargo install` is needed. uv installs the pinned Python (3.11.18, `python/.python-version`) itself. The SoX binary is optional; without it the sidecar logs a harmless "SoX not found" message.

### Install Dependencies

```bash
# Frontend dependencies
pnpm install --frozen-lockfile
pnpm exec svelte-kit sync        # once per fresh checkout, or Vitest cannot find .svelte-kit/tsconfig.json

# Python environment: creates python/.venv from python/uv.lock (used by `pnpm tauri dev`)
cd python
uv sync                          # macOS (MPS)
# uv sync --extra cpu            # Windows/Linux, CPU-only torch
# uv sync --extra cu132          # or cu126 / rocm for a GPU
cd ..
```

Python dependencies are declared in `python/pyproject.toml` and locked in `python/uv.lock`. After changing `pyproject.toml`, run `uv lock` in `python/` with uv 0.13.12 and commit `uv.lock`; staging and CI run `uv lock --check` and fail on a stale lock.

---

## Running the Application

### Development Mode

**Option 1: Full Tauri Development (Recommended)**

```bash
pnpm tauri dev
```

This starts both the Vite dev server (hot reload) and the Tauri application with the Python sidecar.

**Option 2: Frontend Only**

```bash
pnpm dev
```

Runs just the Svelte frontend at `http://localhost:1420`. Useful for UI development when you don't need the TTS backend.

**Option 3: Manual Python Server**

For debugging the Python backend separately:

```bash
# Terminal 1: Start Python server (dev mode: no token required, /docs enabled)
cd python
TTS_SERVER_DEV=1 .venv/bin/python -m tts_server.main

# Terminal 2: Start frontend
pnpm dev

# Terminal 3 (optional): Start Tauri shell
pnpm tauri dev
```

### API Testing

Test a Python server you started by hand in dev mode (`TTS_SERVER_DEV=1`, no `TTS_ACCESS_TOKEN`). The engine started by the app requires a per-launch `X-API-Key` token that scripts cannot obtain. See [API_REFERENCE.md](API_REFERENCE.md).

```bash
# Health check
curl http://127.0.0.1:8765/health

# Load a model
curl -X POST http://127.0.0.1:8765/load-model \
  -H "Content-Type: application/json" \
  -d '{"model_id": "0.6b"}'

# Generate speech
curl -X POST http://127.0.0.1:8765/generate/custom-voice \
  -H "Content-Type: application/json" \
  -d '{"text": "Hello world", "speaker": "serena"}' \
  --output test.wav
```

---

## Testing

### Test Commands

| Command | Description |
|---------|-------------|
| `pnpm test` | Run unit tests in watch mode |
| `pnpm test:run` | Run unit tests once |
| `pnpm test:coverage` | Run tests with coverage report |
| `pnpm test:e2e` | Run Playwright E2E tests |
| `pnpm test:e2e:ui` | Run E2E tests with Playwright UI |
| `pnpm test:e2e:headed` | Run E2E tests in headed browser |
| `pnpm test:all` | Run complete test suite (type check + unit + E2E) |
| `pnpm check` | TypeScript/Svelte type checking |

### Running the Full Test Suite

```bash
# Recommended: Run everything
pnpm test:all

# Or manually:
pnpm check          # Type checking
pnpm test:run       # Unit tests (397 tests)
pnpm test:e2e       # E2E tests (127 tests; Playwright starts the dev server)
cd python && uv run pytest tests/                    # Python backend tests
cargo test --manifest-path src-tauri/Cargo.toml      # Rust tests (stage resources first)
```

Get current counts with `pnpm exec playwright test --list`, `pnpm test:run`, `uv run pytest --collect-only -q` and `cargo test`.

### Test Structure

**397 unit tests** in 21 files across stores, components, API client, actions, utils and audio modules:

```
src/
├── lib/
│   ├── stores/          # Store tests (appStore, ttsStore, settingsStore, libraryStore, etc.)
│   ├── components/      # Component tests (layout, input, output, library, settings, etc.)
│   ├── api/             # API client and sidecar verification tests
│   ├── actions/         # modalDialog
│   ├── hooks/           # keyboard shortcuts
│   ├── utils/           # exportFile
│   └── audio/           # Audio utility tests (wavesurfer)
```

**127 E2E tests** across 7 Playwright spec files (shared mocks in `e2e/helpers.ts`; specs never import each other):

```
e2e/
├── batch-settings.spec.ts       # 11 tests - Batch voice settings, file pre-flight, capability docs
├── engine.spec.ts               # 10 tests - Auto-load, download progress, engine banner, sidecar verification
├── example.spec.ts              #  8 tests - Basic app loading and navigation
├── keyboard.spec.ts             #  6 tests - Shortcuts, modal dialogs, debug console
├── library.spec.ts              # 23 tests - Library save, search, tabs, persistence, actions
├── production.spec.ts           # 36 tests - Startup, generation, modes, settings, debug
└── visual-validation.spec.ts    # 33 tests - Module visibility, mode switching, visual checks
```

Set `PLAYWRIGHT_PORT` to run E2E on another port while a dev server from another checkout is running.

**232 Python backend tests** in `python/tests/` (plus 2 opt-in tests skipped by default).

**90 Rust unit tests** (`cargo test` on macOS), plus the ignored first-run install test in `src-tauri/tests/runtime_install.rs`.

### Writing Tests

**Unit Tests (Vitest + Testing Library)**

```typescript
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import MyComponent from './MyComponent.svelte';

describe('MyComponent', () => {
  it('renders correctly', () => {
    render(MyComponent, { props: { value: 'test' } });
    expect(screen.getByText('test')).toBeInTheDocument();
  });
});
```

**E2E Tests (Playwright)**

```typescript
import { test, expect } from '@playwright/test';

test('user can switch modes', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Voice Clone' }).click();
  await expect(page.getByText('Reference Audio')).toBeVisible();
});
```

### Coverage Reports

```bash
# Generate coverage
pnpm test:coverage

# View HTML report
open coverage/index.html
```

Coverage output locations:
- `coverage/` - HTML report
- `coverage/lcov.info` - LCOV format (CI uploads the report as a workflow artifact)

---

## Building for Release

There is no PyInstaller sidecar. The installer ships the Tauri app, the pinned `uv` binary, the Python source of `tts_server/`, and hash-locked dependency files; Python and the dependencies are installed into the user's app data folder on first launch.

### Full Release Build

```bash
./scripts/build-release.sh          # macOS / Linux (also Git Bash on Windows)
.\scripts\build-release.ps1         # Windows PowerShell
```

The script:
1. Runs `scripts/stage-resources.sh` for this machine's target: downloads the pinned `uv` and checks its SHA-256 against `scripts/uv-checksums.txt`, copies the git-tracked files of `python/tts_server/` (no bytecode), runs `uv lock --check`, and exports one `runtime/pylock.<variant>.toml` per torch variant plus `runtime/vendor/*.whl`, all into `src-tauri/resources/`
2. Installs frontend dependencies (`pnpm install --frozen-lockfile`)
3. Builds the Tauri application (`.app` + `.dmg` on macOS)

`build.rs` refuses a release build whose staged files are stale, staged for another target, or whose `uv` does not match `scripts/uv-version.txt` and `scripts/uv-checksums.txt`. After any change under `python/`, or a uv bump, re-run the staging script. Git-ignored files under `python/tts_server` other than bytecode and dotfiles (for example `*.log`) make staging fail; delete them.

### Step-by-Step Build

```bash
./scripts/stage-resources.sh        # or: .\scripts\stage-resources.ps1 [-Target <triple>]
pnpm tauri build
```

### Checks for runtime changes

```bash
./scripts/check-runtime-locks.sh    # dry-run every torch variant on every target, HEAD every PyTorch wheel (network)
./scripts/build-vendored-sox.sh     # python/vendor/sox wheel must rebuild byte-for-byte from the PyPI sdist

# Real first-run install into a temporary app-data folder (downloads CPython and the dependencies)
./scripts/stage-resources.sh && PRIVATEVOICE_FORCE_TORCH_VARIANT=cpu \
  cargo test --manifest-path src-tauri/Cargo.toml --test runtime_install -- --ignored --nocapture
```

`.github/workflows/runtime-install.yml` runs the install test on macOS, Windows and Linux, and weekly.

### Build Outputs

```
src-tauri/target/release/bundle/
├── macos/
│   └── PrivateVoice.app
└── dmg/
    └── PrivateVoice_<version>_aarch64.dmg   # tens of MB; Python and models download on first launch
```

### Testing the Built App

```bash
# Open the app bundle directly
open src-tauri/target/release/bundle/macos/PrivateVoice.app

# Or mount and test the DMG
open src-tauri/target/release/bundle/dmg/PrivateVoice_*.dmg
```

To start the first-run setup again, delete `~/Library/Application Support/com.privatevoice.desktop/python_env` except `huggingface/` (or use Settings > Environment > Full rebuild).

---

## Release Checklist

### Pre-Release Verification

- [ ] Dependency check done (see [Dependency updates](#dependency-updates)): advisories reviewed, wanted updates merged
- [ ] All tests pass: `pnpm test:all`
- [ ] Type checking passes: `pnpm check`
- [ ] Rust tests pass: `cargo test --manifest-path src-tauri/Cargo.toml`
- [ ] Python tests pass: `cd python && uv run pytest tests/`
- [ ] App builds successfully: `./scripts/build-release.sh`
- [ ] Test app launch from fresh DMG
- [ ] Verify all three TTS modes work
- [ ] Check first-run experience (onboarding)
- [ ] Test model download flow
- [ ] Verify settings persistence

### Version Bump

1. Update version in `package.json`
2. Update version in `src-tauri/tauri.conf.json`
3. Update version in `src-tauri/Cargo.toml`
4. Update version in `python/tts_server/__init__.py`
5. Run `cargo update -p privatevoice --offline --manifest-path src-tauri/Cargo.toml` so `src-tauri/Cargo.lock` carries the new version (the `--locked` CI steps and the release tag check fail otherwise)
6. Commit: `git commit -m "chore: bump version to X.Y.Z"`
7. Add a `CHANGELOG.md` entry

### Build Release Artifacts

```bash
# Clean previous builds
rm -rf src-tauri/target/release/bundle

# Full release build
./scripts/build-release.sh

# Note the output paths
```

### Code Signing

Current releases are **not** signed with an Apple Developer ID, not notarized, and the Windows installer is not code-signed. Users are told how to get past Gatekeeper and SmartScreen and how to verify downloads (`SHA256SUMS.txt` and `gh attestation verify`) in the README. If signing is added later, update the README install notes.

### Create GitHub Release

Releases are built by `.github/workflows/release.yml`:

1. Merge to `main`, then tag: `git tag vX.Y.Z && git push origin vX.Y.Z` (or run the workflow by hand with an existing tag)
2. The `validate` job checks that the tag is `v<major>.<minor>.<patch>[-suffix]`, is on `main`, matches the four version files and `Cargo.lock`, and has no published release
3. Build jobs produce the macOS Apple Silicon `.dmg` and `.app.tar.gz`, the Windows NSIS `-setup.exe`, and Linux `.deb`/`.rpm`/`.AppImage`
4. The `release` job writes `SHA256SUMS.txt`, attests every asset (GitHub build provenance), and uploads everything to a **draft** release
5. Write the release notes (from `CHANGELOG.md`, including which platforms were actually tested) and publish the draft by hand

---

## Troubleshooting

### Common Issues

**"Python server not starting"**

In a release build, the first launch installs Python and the dependencies with uv, which takes several minutes. The loading screen shows the phase; the Debug console (the `</>` button at the bottom right) shows the logs. If setup fails, use Settings > Environment > Repair or Full rebuild (applied at the next launch). In dev, check that `python/.venv` exists (`cd python && uv sync`).

**"Port 8765 is in use"**

The app falls back to the first free port in 8766-8770. A leftover release sidecar is reclaimed automatically. Dev sidecars (from `python/.venv`) exit when their parent app dies; if one survives, run `kill $(lsof -tiTCP:8765 -sTCP:LISTEN)`.

**"Model download stuck"**

Models are downloaded from Hugging Face on first use, at pinned commits:
- 0.6B models: ~2.5 GB
- 1.7B models: ~4.5 GB

Check your internet connection and disk space. Models are cached in `python_env/huggingface` in the app data folder (macOS: `~/Library/Application Support/com.privatevoice.desktop/python_env/huggingface`).

**"MPS device not available"**

PrivateVoice needs Apple Silicon and macOS 14 or later. Intel Macs are not supported.

**"Tests failing with module errors"**

```bash
# Clean and reinstall
rm -rf node_modules
pnpm install
```

**"E2E tests timing out"**

E2E tests require the dev server running. The Playwright config starts it automatically, but if you're running manually:

```bash
# Terminal 1
pnpm dev

# Terminal 2
pnpm test:e2e
```

**"Release build fails in build.rs"**

The staged resources are stale or for another target. Re-run `./scripts/stage-resources.sh` (or `build-release.sh`). If `uv lock --check` fails, run `uv lock` in `python/` with uv 0.13.12 and commit `uv.lock`.

### Debug Mode

Enable verbose logging:

1. Open the Debug console (the `</>` button at the bottom right of the window)
2. View real-time sidecar logs (user text is never logged)
3. Filter by log level if needed

### Memory Issues

The app requires significant memory:
- 0.6B model: ~8GB RAM
- 1.7B model: ~12GB RAM
- Recommended: 16 GB+ RAM

If you experience crashes, try the smaller 0.6B model.

---

## Dependency updates

There is no Dependabot: updates are checked by hand, every couple of months and before each release. Security fixes
come first; feature upgrades only when they are wanted. Make each kind of update on its own branch and let CI run.

**See what is out of date**

```bash
pnpm outdated                                   # npm (frontend, tooling)
pnpm audit --prod                               # npm advisories
cargo update --dry-run --manifest-path src-tauri/Cargo.toml   # Rust, within Cargo.toml ranges
cargo install cargo-audit && cargo audit --file src-tauri/Cargo.lock   # Rust advisories (RustSec)
cd python && uv tree --outdated --depth 1       # Python direct dependencies
cd python && uv export --frozen --no-hashes -o /tmp/pv-req.txt && uvx pip-audit --no-deps --disable-pip -r /tmp/pv-req.txt   # Python advisories
```

GitHub Actions are pinned to commit SHAs in `.github/workflows/*.yml`, with the version in a comment. To update one,
look up the new release's commit and replace both. Also check [GitHub's advisory database](https://github.com/advisories)
for anything affecting `tauri`, `torch`, `transformers` or `onnxruntime`.

**Rules that still apply**

- Tauri stays on the 2.11 line (`~` pins): move the crates, `@tauri-apps/*`, `webview2-com` and `webkit2gtk` together,
  deliberately, never as part of a routine update.
- `onnxruntime` stays pinned at 1.28.0 (later builds ship Microsoft's telemetry collector).
- Python: edit `python/pyproject.toml`, run `uv lock` with uv 0.13.12, commit `uv.lock`, then run
  `./scripts/check-runtime-locks.sh` so every GPU variant still resolves.
- Model pins (`python/tts_server/model_registry.py`) are commits plus SHA-256s: change them only on purpose.
- Known audit findings (checked 2026-12-08): `pip-audit` reports 9 advisories for `transformers` 4.57.3, which
  `qwen-tts` 0.1.1 hard-pins. All need an attacker-supplied model, config or checkpoint, or the Trainer /
  `save_pretrained` / `load_custom_generate` paths. PrivateVoice loads only SHA-256-pinned model files and refuses
  remote-code configs, so none is reachable today. Upgrade `transformers` as soon as a `qwen-tts` release allows it,
  and re-check if the app ever loads user-chosen models.

---

## Continuous Integration

`.github/workflows/ci.yml` runs on pushes and pull requests to `main` (actions pinned to commit SHAs, read-only token):

1. **lint-and-typecheck**: `pnpm check`
2. **unit-tests**: `pnpm test:coverage` (coverage uploaded as an artifact)
3. **rust-tests** (Linux, Windows, macOS): stage resources, `scripts/test-collect-installers.sh`, `cargo test`, `cargo check --locked --all-targets` (and the `mcp-bridge` feature on macOS)
4. **python-tests** (Linux): backend pytest
5. **mcp-server-tests** (macOS): `privatevoice-control` MCP server tests
6. **e2e-tests**: `pnpm test:e2e` with Playwright Chromium
7. **build**: verifies `pnpm build` succeeds

`.github/workflows/runtime-install.yml` runs the real first-run install test on all three OSes and weekly; `release.yml` builds draft releases (see above).

### Pre-commit Hooks

Husky runs `svelte-check` on staged `.ts` and `.svelte` files before each commit:

```bash
# Skip hooks if needed (not recommended)
git commit --no-verify -m "message"
```

---

## Project Architecture

```
PrivateVoice
├── Frontend (Svelte 5 + Tailwind CSS 4)
│   ├── Stores (Svelte 5 runes: $state, $derived, $effect)
│   ├── Components (layout, input, output, library)
│   └── API Client (ttsClient.ts)
│
├── Desktop Shell (Tauri 2)
│   ├── Window management
│   ├── Sidecar process control (lib.rs, sidecar_proc.rs)
│   ├── First-run installer (env_manager/)
│   └── Native file access
│
└── TTS Backend (Python + FastAPI)
    ├── Qwen3-TTS inference
    ├── MPS optimization (Apple Silicon)
    └── Pinned Hugging Face models (model_registry.py)
```

### Key Files

| File | Purpose |
|------|---------|
| `src/routes/+page.svelte` | Main application page |
| `src/lib/stores/ttsStore.svelte.ts` | TTS state management |
| `src/lib/api/ttsClient.ts` | HTTP client for Python backend |
| `python/tts_server/main.py` | FastAPI server |
| `python/tts_server/inference.py` | TTS model wrapper |
| `python/tts_server/model_registry.py` | Pinned model commits and file hashes |
| `python/tts_server/operations.py` | Model gate (one heavy task at a time, cancel) |
| `src-tauri/src/lib.rs` | Sidecar management, Tauri commands |
| `src-tauri/src/sidecar_proc.rs` | Ports, orphan detection, process cleanup |
| `src-tauri/src/env_manager/` | First-run runtime install, repair, GPU detection |
| `python/pyproject.toml`, `python/uv.lock` | Python dependencies and lock |
