//! First-run install, update and repair of the Python runtime.
//!
//! The core ([`ensure_runtime`]) works on plain paths and reports progress
//! through a callback, so it can run outside Tauri (see
//! `tests/runtime_install.rs`). [`ensure_environment`] and [`run_setup`] are
//! the thin Tauri adapters used by the app.
//!
//! What an install does, in order:
//!
//! 1. choose the torch variant: keep the recorded one, or detect hardware
//!    (first install, explicit repair, or a new hardware mapping);
//! 2. check free disk space against the variant's measured footprint;
//! 3. stage a copy of the bundled server source (no bytecode);
//! 4. `uv python install <exact 3.11.x>` into `python_env/python`;
//! 5. `uv venv --clear --relocatable` into `venv.new`;
//! 6. `uv pip sync --require-hashes --no-build` of the bundled
//!    `pylock.<variant>.toml`, offline from the cache first, then online;
//! 7. import the server's real dependency graph with the new venv, and on
//!    CUDA/ROCm run a tensor on the GPU (falling back to the CPU build);
//! 8. swap `venv.new` → `venv` and the staged source into place, keeping the
//!    old venv until the new one has verified;
//! 9. write the marker atomically, then `uv cache prune`.
//!
//! Nothing here ever deletes `python_env/huggingface` (downloaded models) or
//! the voice library.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use tauri::Emitter;

use super::gpu::{self, GpuTarget, TorchVariant, TORCH_TARGET_GENERATION};
use super::marker::{self, SetupMarker, MARKER_SCHEMA};
use super::paths::{self, RuntimePaths};
use super::process::{for_each_line_lossy, hidden_command, isolated_command};
use super::validate::{self, Action, VariantChoice};

/// uv version the build bundles (scripts/uv-version.txt).
pub fn expected_uv_version() -> &'static str {
    include_str!("../../../scripts/uv-version.txt").trim()
}

/// Exact CPython the runtime uses (python/.python-version).
pub fn expected_python_version() -> &'static str {
    include_str!("../../../python/.python-version").trim()
}

/// Free space required before installing a variant, in bytes: the installed
/// size plus downloads and a margin. The MPS figure is measured; the others
/// are estimated from the wheel sizes in the locks (torch+CUDA unpacks to
/// roughly 5-8 GB, torch+ROCm to roughly 18 GB).
pub fn required_disk_bytes(variant: TorchVariant) -> u64 {
    const GB: u64 = 1_000_000_000;
    match variant {
        TorchVariant::Mps => 3 * GB,
        TorchVariant::Cpu => 4 * GB,
        TorchVariant::Cu132 | TorchVariant::Cu126 => 12 * GB,
        TorchVariant::Rocm => 25 * GB,
    }
}

/// Progress reported by the setup core.
#[derive(Clone, Debug, PartialEq)]
pub enum SetupEvent {
    /// A step started or advanced (drives the loading screen).
    Phase {
        phase: String,
        message: String,
        progress: u8,
    },
    /// One line of tool output (drives the debug console).
    Log(String),
}

/// Options for [`ensure_runtime`].
#[derive(Clone, Debug, Default)]
pub struct EnsureOptions {
    /// Use this variant instead of the recorded or detected one.
    pub force_variant: Option<TorchVariant>,
}

/// What [`ensure_runtime`] did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    AlreadyReady,
    SourceRefreshed,
    Installed { variant: TorchVariant },
}

type Report<'a> = &'a (dyn Fn(SetupEvent) + Sync);

fn phase(report: Report, phase: &str, message: impl Into<String>, progress: u8) {
    let message = message.into();
    println!("[env_manager::setup] {} — {}", phase, message);
    report(SetupEvent::Phase {
        phase: phase.to_string(),
        message,
        progress,
    });
}

// ---------------------------------------------------------------------------
// Tauri adapters
// ---------------------------------------------------------------------------

#[derive(Clone, serde::Serialize)]
struct StartupPayload {
    phase: String,
    message: String,
    progress: u8,
}

fn tauri_reporter(app: &tauri::AppHandle) -> impl Fn(SetupEvent) + Sync + '_ {
    move |event| match event {
        SetupEvent::Phase {
            phase,
            message,
            progress,
        } => {
            let _ = app.emit(
                "sidecar-startup",
                StartupPayload {
                    phase,
                    message,
                    progress,
                },
            );
        }
        SetupEvent::Log(line) => {
            let _ = app.emit(
                "sidecar-log",
                serde_json::json!({
                    "level": "INFO",
                    "message": format!("[setup] {}", line),
                    "timestamp": chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%.3f").to_string(),
                }),
            );
        }
    }
}

/// Bring the runtime up to date before the sidecar starts: nothing when it
/// is ready, a source refresh after a source-only update, otherwise an
/// install that keeps the working venv until the new one verifies.
pub fn ensure_environment(app: &tauri::AppHandle) -> Result<Outcome, String> {
    let paths = RuntimePaths::from_app(app)?;
    let report = tauri_reporter(app);
    ensure_runtime(&paths, &EnsureOptions::default(), &report)
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

/// Assess the runtime and do whatever is needed to make it ready.
pub fn ensure_runtime(
    paths: &RuntimePaths,
    options: &EnsureOptions,
    report: Report,
) -> Result<Outcome, String> {
    let assessment = validate::assess(paths);
    println!(
        "[env_manager::setup] Environment state: {:?}",
        assessment.state
    );
    let action = match (options.force_variant, assessment.action) {
        (None, action) => action,
        (
            Some(forced),
            Action::Install {
                wipe_runtime,
                reason,
                ..
            },
        ) => Action::Install {
            choice: VariantChoice::Keep(forced),
            wipe_runtime,
            reason,
        },
        (Some(forced), action) if installed_variant(paths) != Some(forced) => Action::Install {
            choice: VariantChoice::Keep(forced),
            wipe_runtime: false,
            reason: format!(
                "Forced torch variant {} differs from the installed one",
                forced.id()
            ),
        },
        (Some(_), action) => action,
    };

    match action {
        Action::None => Ok(Outcome::AlreadyReady),
        Action::RefreshSource => {
            refresh_source(paths, report)?;
            Ok(Outcome::SourceRefreshed)
        }
        Action::Install {
            choice,
            wipe_runtime,
            reason,
        } => install(paths, choice, wipe_runtime, reason, report)
            .map(|variant| Outcome::Installed { variant }),
    }
}

fn installed_variant(paths: &RuntimePaths) -> Option<TorchVariant> {
    marker::read_marker(&paths.marker_path())
        .ok()
        .flatten()
        .and_then(|m| m.torch_variant())
}

/// Source-only update: copy the new server source and rewrite the marker.
fn refresh_source(paths: &RuntimePaths, report: Report) -> Result<(), String> {
    phase(
        report,
        "setup-copying-source",
        "Updating the speech server...",
        50,
    );
    let source_hash = stage_source(paths)?;
    swap_source(paths)?;
    let mut marker = marker::read_marker(&paths.marker_path())?
        .ok_or("setup marker disappeared during the source update")?;
    marker.source_hash = Some(source_hash);
    marker.app_version = Some(env!("CARGO_PKG_VERSION").to_string());
    marker.version = Some(env!("CARGO_PKG_VERSION").to_string());
    marker.timestamp = Some(chrono::Utc::now().to_rfc3339());
    marker::write_marker(&paths.marker_path(), &marker)?;
    phase(report, "starting-server", "Starting TTS server...", 100);
    Ok(())
}

/// Install or rebuild the runtime. Returns the variant that was installed.
pub fn install(
    paths: &RuntimePaths,
    choice: VariantChoice,
    wipe_runtime: bool,
    reason: String,
    report: Report,
) -> Result<TorchVariant, String> {
    println!("[env_manager::setup] Installing runtime: {}", reason);
    std::fs::create_dir_all(&paths.env_dir)
        .map_err(|e| format!("Failed to create {:?}: {}", paths.env_dir, e))?;

    let uv = paths.uv_binary();
    if !uv.is_file() {
        return Err(format!(
            "uv binary not found at {:?}. The app bundle is incomplete; reinstall PrivateVoice.",
            uv
        ));
    }

    if wipe_runtime {
        phase(
            report,
            "setup-cleaning",
            "Removing the old Python runtime (downloaded models are kept)...",
            1,
        );
        // The marker goes first: if a later delete fails (a locked file on
        // Windows), the next launch still knows the runtime is incomplete.
        remove_file_if_exists(&paths.marker_path())?;
        for part in paths.runtime_parts() {
            remove_path(&part)?;
        }
    } else {
        // Left over from an interrupted earlier attempt.
        remove_path(&paths.venv_new_dir())?;
        let _ = remove_path(&paths.venv_old_dir());
    }

    // 1. Torch variant.
    let mut target = match choice {
        VariantChoice::Keep(variant) => {
            let mut target = GpuTarget::new(variant);
            if let Ok(Some(m)) = marker::read_marker(&paths.marker_path()) {
                if m.torch_variant() == Some(variant) {
                    if let Some(display) = m.gpu_display {
                        target.display = display;
                    }
                }
            }
            target
        }
        VariantChoice::Detect => {
            phase(
                report,
                "setup-detecting-hardware",
                "Detecting hardware...",
                2,
            );
            let detected = gpu::detect_gpu();
            if let Some(advisory) = &detected.advisory {
                report(SetupEvent::Log(advisory.clone()));
            }
            detected
        }
    };
    if !paths.bundled_pylock(target.variant).is_file() {
        if target.variant != TorchVariant::Cpu && paths.bundled_pylock(TorchVariant::Cpu).is_file()
        {
            report(SetupEvent::Log(format!(
                "This build has no {} runtime; using the CPU build.",
                target.variant.id()
            )));
            target = GpuTarget::new(TorchVariant::Cpu);
        } else {
            return Err(format!(
                "The app bundle has no dependency lock for this platform ({:?} is missing). \
                 Reinstall PrivateVoice.",
                paths.bundled_pylock(target.variant)
            ));
        }
    }
    phase(
        report,
        "setup-detecting-hardware",
        format!("Detected: {}", target.display_name()),
        3,
    );

    // 2. Disk space.
    phase(
        report,
        "setup-checking-disk",
        "Checking available disk space...",
        4,
    );
    check_disk_space(&paths.env_dir, target.variant, report)?;

    // 3. Source.
    phase(
        report,
        "setup-copying-source",
        "Copying Python source files...",
        5,
    );
    let source_hash = stage_source(paths)?;

    // 4. Python.
    let python_version = expected_python_version();
    phase(
        report,
        "setup-installing-python",
        format!("Installing Python {}...", python_version),
        7,
    );
    let python_bin = install_python(paths, &uv, python_version, report)?;

    // 5. Fresh venv beside the current one.
    phase(
        report,
        "setup-creating-venv",
        "Creating virtual environment...",
        15,
    );
    create_venv(paths, &uv, &python_bin, &paths.venv_new_dir(), report)?;
    let new_python = paths::venv_python_in(&paths.venv_new_dir());

    // 6 + 7. Dependencies, then verification (with a CPU fallback for GPUs).
    let mut lock_hash = sync_dependencies(paths, &uv, &new_python, target.variant, report)?;
    phase(
        report,
        "setup-verifying",
        "Verifying Python environment...",
        86,
    );
    let mut verified =
        match verify_runtime(paths, &new_python, &paths.staging_dir(), target.variant) {
            Ok(v) => v,
            Err(e) => {
                let _ = remove_path(&paths.venv_new_dir());
                return Err(e);
            }
        };
    if target.variant.uses_cuda_api() && !verified.gpu_ok {
        let why = verified
            .gpu_error
            .clone()
            .unwrap_or_else(|| "unknown error".to_string());
        let advisory = format!(
            "{} could not run on the GPU ({}). Using the CPU build instead; \
             update the GPU driver and use Settings > Repair to try again.",
            target.display, why
        );
        println!("[env_manager::setup] {}", advisory);
        report(SetupEvent::Log(advisory.clone()));
        if !paths.bundled_pylock(TorchVariant::Cpu).is_file() {
            let _ = remove_path(&paths.venv_new_dir());
            return Err(advisory);
        }
        target = GpuTarget {
            variant: TorchVariant::Cpu,
            display: "CPU (GPU check failed)".to_string(),
            advisory: Some(advisory),
        };
        lock_hash = sync_dependencies(paths, &uv, &new_python, TorchVariant::Cpu, report)?;
        verified = match verify_runtime(paths, &new_python, &paths.staging_dir(), TorchVariant::Cpu)
        {
            Ok(v) => v,
            Err(e) => {
                let _ = remove_path(&paths.venv_new_dir());
                return Err(e);
            }
        };
    }

    // 8. Swap in the new venv and source.
    phase(report, "setup-finishing", "Finishing setup...", 95);
    swap_dirs(
        &paths.venv_new_dir(),
        &paths.venv_dir(),
        &paths.venv_old_dir(),
    )?;
    swap_source(paths)?;
    remove_stale_pythons(&paths.python_install_dir(), python_version);
    let _ = remove_file_if_exists(&paths.env_dir.join("requirements.txt"));

    // 9. Marker, then housekeeping.
    let app_version = env!("CARGO_PKG_VERSION").to_string();
    let marker = SetupMarker {
        schema: MARKER_SCHEMA,
        variant: Some(target.variant.id().to_string()),
        torch_generation: Some(TORCH_TARGET_GENERATION),
        lock_hash: Some(lock_hash.clone()),
        python_version: Some(
            verified
                .python_version
                .clone()
                .unwrap_or_else(|| python_version.to_string()),
        ),
        source_hash: Some(source_hash),
        uv_version: Some(expected_uv_version().to_string()),
        app_version: Some(app_version.clone()),
        gpu_target: Some(target.variant.id().to_string()),
        gpu_display: Some(target.display.clone()),
        version: Some(app_version),
        requirements_hash: Some(lock_hash),
        timestamp: Some(chrono::Utc::now().to_rfc3339()),
    };
    marker::write_marker(&paths.marker_path(), &marker)?;
    remove_file_if_exists(&paths.repair_request_path())?;
    println!(
        "[env_manager::setup] Runtime ready: {} (torch {})",
        target.display,
        verified.torch_version.as_deref().unwrap_or("?")
    );

    phase(report, "setup-complete", "Setup complete!", 97);
    prune_uv_cache(paths, &uv);
    phase(report, "starting-server", "Starting TTS server...", 100);
    Ok(target.variant)
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

/// A uv command with the app's isolation rules: cleared environment, no
/// uv.toml discovery, app-scoped cache, nothing written outside python_env.
fn uv_command(paths: &RuntimePaths, uv: &Path) -> Result<Command, String> {
    std::fs::create_dir_all(paths.uv_cache_dir())
        .map_err(|e| format!("Failed to create the uv cache directory: {}", e))?;
    let mut cmd = isolated_command(uv);
    cmd.current_dir(&paths.env_dir)
        .arg("--no-config")
        .env("UV_NO_CONFIG", "1")
        .env("UV_CACHE_DIR", paths.uv_cache_dir())
        .env("UV_PYTHON_INSTALL_DIR", paths.python_install_dir())
        .env("UV_PYTHON_INSTALL_BIN", "0")
        .env("UV_PYTHON_INSTALL_REGISTRY", "0")
        .env("UV_NO_PROGRESS", "1")
        .env("UV_COLOR", "never")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(cmd)
}

/// Run a command, streaming its output as log lines, and return its exit
/// status with the last lines of output (for error messages).
fn run_streaming(
    mut cmd: Command,
    what: &str,
    report: Report,
    progress: Option<(&str, u8, u8)>,
) -> Result<(bool, Vec<String>), String> {
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run {}: {}", what, e))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let tail = std::sync::Mutex::new(std::collections::VecDeque::<String>::new());
    let count = std::sync::atomic::AtomicU32::new(0);

    let on_line = |line: String| {
        if line.trim().is_empty() {
            return;
        }
        println!("[uv] {}", line);
        {
            let mut tail = tail.lock().unwrap_or_else(|e| e.into_inner());
            if tail.len() == 30 {
                tail.pop_front();
            }
            tail.push_back(line.clone());
        }
        report(SetupEvent::Log(line.clone()));
        if let Some((phase_name, start, end)) = progress {
            let n = count.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            let span = (end - start) as f32;
            let p = start + ((n.min(150) as f32 / 150.0) * span) as u8;
            report(SetupEvent::Phase {
                phase: phase_name.to_string(),
                message: line,
                progress: p.min(end),
            });
        }
    };

    std::thread::scope(|scope| {
        if let Some(out) = stdout {
            scope.spawn(|| for_each_line_lossy(out, on_line));
        }
        if let Some(err) = stderr {
            scope.spawn(|| for_each_line_lossy(err, on_line));
        }
    });
    let status = child
        .wait()
        .map_err(|e| format!("{} did not complete: {}", what, e))?;
    let tail = tail.into_inner().unwrap_or_else(|e| e.into_inner());
    Ok((status.success(), tail.into_iter().collect()))
}

/// Turn tool output into a user-facing error, recognising a full disk.
fn failure_message(what: &str, env_dir: &Path, tail: &[String]) -> String {
    let text = tail.join("\n");
    if is_disk_full(&text) {
        let free = get_available_disk_space(env_dir)
            .map(|b| format!("{:.1} GB", b as f64 / 1e9))
            .unwrap_or_else(|| "unknown".to_string());
        return format!(
            "Not enough disk space to finish setup ({} free on the drive holding {}). \
             Free up space and press Retry.",
            free,
            env_dir.display()
        );
    }
    let last: Vec<&String> = tail.iter().rev().take(8).collect::<Vec<_>>();
    let mut lines: Vec<&str> = last.into_iter().rev().map(|s| s.as_str()).collect();
    if lines.is_empty() {
        lines.push("(no output)");
    }
    format!("{} failed:\n{}", what, lines.join("\n"))
}

pub fn is_disk_full(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("no space left on device")
        || lower.contains("not enough space on the disk")
        || lower.contains("os error 28")
        || lower.contains("os error 112")
}

fn install_python(
    paths: &RuntimePaths,
    uv: &Path,
    version: &str,
    report: Report,
) -> Result<PathBuf, String> {
    let install_dir = paths.python_install_dir();
    std::fs::create_dir_all(&install_dir)
        .map_err(|e| format!("Failed to create {:?}: {}", install_dir, e))?;
    if let Ok(bin) = find_python_in_dir(&install_dir, version) {
        println!("[env_manager::setup] Python {} already installed", version);
        return Ok(bin);
    }
    let mut cmd = uv_command(paths, uv)?;
    cmd.args([
        "python",
        "install",
        version,
        "--no-bin",
        "--no-registry",
        "--install-dir",
    ])
    .arg(&install_dir);
    let (ok, tail) = run_streaming(
        cmd,
        "Installing Python",
        report,
        Some(("setup-installing-python", 7, 14)),
    )?;
    if !ok {
        return Err(failure_message("Installing Python", &paths.env_dir, &tail));
    }
    find_python_in_dir(&install_dir, version)
}

/// Find the interpreter of exactly `version` among uv's install directories
/// (`cpython-<version>-<platform>`). Other patch versions and uv's
/// `cpython-3.11-<platform>` minor-version link are ignored.
pub fn find_python_in_dir(python_dir: &Path, version: &str) -> Result<PathBuf, String> {
    let prefix = format!("cpython-{}-", version);
    let entries = std::fs::read_dir(python_dir)
        .map_err(|e| format!("Failed to read {:?}: {}", python_dir, e))?;
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with(&prefix))
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();
    for dir in dirs {
        let candidates = if cfg!(target_os = "windows") {
            vec![dir.join("python.exe")]
        } else {
            vec![
                dir.join("bin").join("python3"),
                dir.join("bin").join("python"),
            ]
        };
        if let Some(found) = candidates.into_iter().find(|c| c.is_file()) {
            return Ok(found);
        }
    }
    Err(format!(
        "Python {} is not installed in {:?}",
        version, python_dir
    ))
}

/// Delete uv-installed CPython directories of other patch versions. Only
/// called after the venv that might have used them has been replaced.
fn remove_stale_pythons(python_dir: &Path, keep_version: &str) {
    let Ok(entries) = std::fs::read_dir(python_dir) else {
        return;
    };
    let keep = format!("cpython-{}-", keep_version);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(rest) = name.strip_prefix("cpython-") else {
            continue;
        };
        let version = rest.split('-').next().unwrap_or("");
        let is_full_patch = version.split('.').count() == 3;
        if name.starts_with(&keep) || !is_full_patch {
            continue;
        }
        match remove_path(&entry.path()) {
            Ok(()) => println!("[env_manager::setup] Removed old Python {}", name),
            Err(e) => println!("[env_manager::setup] Could not remove {}: {}", name, e),
        }
    }
}

fn create_venv(
    paths: &RuntimePaths,
    uv: &Path,
    python_bin: &Path,
    venv: &Path,
    report: Report,
) -> Result<(), String> {
    let mut cmd = uv_command(paths, uv)?;
    cmd.args([
        "venv",
        "--clear",
        "--relocatable",
        "--no-project",
        "--python",
    ])
    .arg(python_bin)
    .arg(venv);
    let (ok, tail) = run_streaming(cmd, "Creating the virtual environment", report, None)?;
    if !ok {
        return Err(failure_message(
            "Creating the virtual environment",
            &paths.env_dir,
            &tail,
        ));
    }
    Ok(())
}

/// Install exactly the bundled lock for `variant` into the venv. Tries the
/// local cache first (no network), then online. Returns the lock's hash.
fn sync_dependencies(
    paths: &RuntimePaths,
    uv: &Path,
    venv_python: &Path,
    variant: TorchVariant,
    report: Report,
) -> Result<String, String> {
    let pylock = paths.bundled_pylock(variant);
    let lock_hash = lock_file_hash(&pylock)?;
    phase(
        report,
        "setup-installing-deps",
        format!("Installing dependencies ({})...", variant.default_display()),
        22,
    );
    let build = |offline: bool| -> Result<Command, String> {
        let mut cmd = uv_command(paths, uv)?;
        cmd.args([
            "pip",
            "sync",
            // pylock.toml installs are a preview feature in uv 0.13; the uv
            // version is pinned, so opt in explicitly (also silences the warning).
            "--preview-features",
            "pylock",
            "--require-hashes",
            "--no-build",
        ]);
        if offline {
            cmd.arg("--offline");
        }
        cmd.arg("--python").arg(venv_python).arg(&pylock);
        Ok(cmd)
    };

    let (ok, _) = run_streaming(
        build(true)?,
        "Installing dependencies (offline)",
        report,
        None,
    )?;
    if ok {
        println!("[env_manager::setup] Dependencies installed from the local cache");
        return Ok(lock_hash);
    }
    println!("[env_manager::setup] Cache incomplete; downloading dependencies");
    let (ok, tail) = run_streaming(
        build(false)?,
        "Installing dependencies",
        report,
        Some(("setup-installing-deps", 22, 85)),
    )?;
    if !ok {
        return Err(failure_message(
            "Installing dependencies",
            &paths.env_dir,
            &tail,
        ));
    }
    Ok(lock_hash)
}

/// Hash of a bundled lock file (line endings normalised).
pub fn lock_file_hash(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let bytes = std::fs::read(path).map_err(|e| format!("Failed to read {:?}: {}", path, e))?;
    let normalized: Vec<u8> = bytes.into_iter().filter(|&b| b != b'\r').collect();
    Ok(format!("{:x}", Sha256::digest(&normalized)))
}

/// The verification script. Paths and the variant arrive through argv and
/// the environment; nothing is interpolated into this source.
const VERIFY_SCRIPT: &str = r#"
import platform, sys
import tts_server.main  # the sidecar's real import graph
import uvicorn
import torch
print("PV_PYTHON", platform.python_version())
print("PV_TORCH", torch.__version__)
variant = sys.argv[1]
if variant in ("cu132", "cu126", "rocm"):
    try:
        value = torch.ones(8, device="cuda").sum().item()
        if value != 8.0:
            raise RuntimeError("wrong result %r" % (value,))
        print("PV_GPU_OK", torch.cuda.get_device_name(0))
    except Exception as exc:
        print("PV_GPU_FAIL", repr(exc)[:300])
elif variant == "mps":
    print("PV_MPS", torch.backends.mps.is_available())
print("VERIFICATION_OK")
"#;

#[derive(Clone, Debug, Default)]
pub struct Verified {
    pub python_version: Option<String>,
    pub torch_version: Option<String>,
    pub gpu_ok: bool,
    pub gpu_error: Option<String>,
}

/// Import the server with the given interpreter and source root.
pub fn verify_runtime(
    paths: &RuntimePaths,
    python: &Path,
    source_root: &Path,
    variant: TorchVariant,
) -> Result<Verified, String> {
    let mut cmd = isolated_command(python);
    cmd.current_dir(&paths.env_dir)
        .args(["-B", "-c", VERIFY_SCRIPT, variant.id()])
        .env("PYTHONPATH", source_root)
        .env("PYTHONNOUSERSITE", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        // main.py refuses to import without a token; this one is never served.
        .env("TTS_ACCESS_TOKEN", "setup-verification-only")
        .env("HF_HOME", paths.huggingface_home_dir())
        .env("HF_HUB_CACHE", paths.huggingface_home_dir().join("hub"))
        .env("HF_HUB_OFFLINE", "1")
        .env("HF_HUB_DISABLE_TELEMETRY", "1")
        .env("DO_NOT_TRACK", "1")
        .stdin(Stdio::null());
    let output = cmd
        .output()
        .map_err(|e| format!("Failed to run the environment check: {}", e))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    println!(
        "[env_manager::setup] Verification stdout: {}",
        stdout.trim()
    );
    if !stderr.trim().is_empty() {
        println!(
            "[env_manager::setup] Verification stderr: {}",
            stderr.trim()
        );
    }
    if !output.status.success() || !stdout.lines().any(|l| l.trim() == "VERIFICATION_OK") {
        let tail: Vec<&str> = stderr.lines().rev().take(12).collect();
        let tail: Vec<&str> = tail.into_iter().rev().collect();
        return Err(format!(
            "Environment verification failed: the speech server could not import its dependencies.\n{}",
            tail.join("\n")
        ));
    }
    let mut verified = Verified::default();
    for line in stdout.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("PV_PYTHON ") {
            verified.python_version = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("PV_TORCH ") {
            verified.torch_version = Some(v.trim().to_string());
        } else if line.starts_with("PV_GPU_OK") {
            verified.gpu_ok = true;
        } else if let Some(v) = line.strip_prefix("PV_GPU_FAIL ") {
            verified.gpu_error = Some(v.trim().to_string());
        } else if line == "PV_MPS False" {
            println!(
                "[env_manager::setup] WARNING: MPS is not available; the server will use the CPU"
            );
        }
    }
    Ok(verified)
}

/// Copy the bundled source into `.staging/tts_server` (bytecode excluded)
/// and return the bundled source hash.
fn stage_source(paths: &RuntimePaths) -> Result<String, String> {
    let src = paths.bundled_source_dir();
    if !src.join("main.py").is_file() {
        return Err(format!(
            "Bundled server source not found at {:?}. The app bundle is incomplete; reinstall PrivateVoice.",
            src
        ));
    }
    let staging = paths.staging_dir();
    remove_path(&staging)?;
    copy_dir_filtered(&src, &staging.join("tts_server"))?;
    compute_dir_sha256(&src)
}

/// Move `.staging/tts_server` into place.
fn swap_source(paths: &RuntimePaths) -> Result<(), String> {
    let staged = paths.staging_dir().join("tts_server");
    let old = paths.env_dir.join("tts_server.old");
    swap_dirs(&staged, &paths.source_dir(), &old)?;
    let _ = remove_path(&paths.staging_dir());
    Ok(())
}

/// Replace `current` with `new`: current → old, new → current, delete old.
/// If the second rename fails, the old directory is put back.
pub fn swap_dirs(new: &Path, current: &Path, old: &Path) -> Result<(), String> {
    remove_path(old)?;
    let had_current = current.exists();
    if had_current {
        rename_with_retry(current, old).map_err(|e| {
            format!(
                "Could not move {:?} aside ({}). Close other copies of PrivateVoice and retry.",
                current, e
            )
        })?;
    }
    if let Err(e) = rename_with_retry(new, current) {
        if had_current {
            let _ = rename_with_retry(old, current);
        }
        return Err(format!("Could not move {:?} into place: {}", new, e));
    }
    if had_current {
        if let Err(e) = remove_path(old) {
            println!(
                "[env_manager::setup] Leaving {:?} for later cleanup: {}",
                old, e
            );
        }
    }
    Ok(())
}

/// Rename, retrying briefly: on Windows an antivirus scan of freshly
/// written files can hold them open for a moment and make the rename fail.
fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if attempt < 8 && from.exists() && e.kind() != std::io::ErrorKind::NotFound => {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(250 * attempt));
            }
            Err(e) => return Err(e),
        }
    }
}

fn is_bytecode(name: &str) -> bool {
    name == "__pycache__" || name.ends_with(".pyc") || name.ends_with(".pyo")
}

/// Recursively copy a directory, skipping bytecode and symlinks.
pub fn copy_dir_filtered(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("Failed to create {:?}: {}", dst, e))?;
    for entry in std::fs::read_dir(src).map_err(|e| format!("Failed to read {:?}: {}", src, e))? {
        let entry = entry.map_err(|e| format!("Failed to read {:?}: {}", src, e))?;
        let name = entry.file_name();
        if is_bytecode(&name.to_string_lossy()) {
            continue;
        }
        let file_type = entry
            .file_type()
            .map_err(|e| format!("Failed to stat {:?}: {}", entry.path(), e))?;
        let to = dst.join(&name);
        if file_type.is_dir() {
            copy_dir_filtered(&entry.path(), &to)?;
        } else if file_type.is_file() {
            std::fs::copy(entry.path(), &to)
                .map_err(|e| format!("Failed to copy {:?}: {}", entry.path(), e))?;
        }
    }
    Ok(())
}

/// Best-effort `uv cache prune` after a successful install.
fn prune_uv_cache(paths: &RuntimePaths, uv: &Path) {
    let Ok(mut cmd) = uv_command(paths, uv) else {
        return;
    };
    cmd.args(["cache", "prune"]);
    match cmd.output() {
        Ok(o) if o.status.success() => {
            let text = String::from_utf8_lossy(&o.stderr);
            println!("[env_manager::setup] uv cache prune: {}", text.trim());
        }
        Ok(o) => println!(
            "[env_manager::setup] uv cache prune failed: {}",
            String::from_utf8_lossy(&o.stderr).trim()
        ),
        Err(e) => println!("[env_manager::setup] uv cache prune failed: {}", e),
    }
}

// ---------------------------------------------------------------------------
// Disk space
// ---------------------------------------------------------------------------

fn check_disk_space(dir: &Path, variant: TorchVariant, report: Report) -> Result<(), String> {
    let required = required_disk_bytes(variant);
    match get_available_disk_space(dir) {
        Some(available) if available < required => Err(format!(
            "Not enough disk space: setup needs about {:.1} GB free for {}, \
             and {:.1} GB is free on the drive holding {}. Free up space and press Retry.",
            required as f64 / 1e9,
            variant.default_display(),
            available as f64 / 1e9,
            dir.display()
        )),
        Some(available) => {
            println!(
                "[env_manager::setup] Disk space check passed: {:.1} GB available, {:.1} GB needed",
                available as f64 / 1e9,
                required as f64 / 1e9
            );
            Ok(())
        }
        None => {
            let note = "Could not determine free disk space; continuing.".to_string();
            println!("[env_manager::setup] {}", note);
            report(SetupEvent::Log(note));
            Ok(())
        }
    }
}

/// Free bytes on the volume holding `path`, or None when unknown.
pub fn get_available_disk_space(path: &Path) -> Option<u64> {
    if !path.exists() {
        let _ = std::fs::create_dir_all(path);
    }
    #[cfg(target_os = "windows")]
    {
        let text = path.to_string_lossy();
        let bytes = text.as_bytes();
        // Drive-letter paths only (C:\...); UNC paths are reported as unknown.
        let drive = if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
            (bytes[0] as char).to_ascii_uppercase()
        } else if text.starts_with(r"\\?\") && bytes.len() >= 6 && bytes[5] == b':' {
            (bytes[4] as char).to_ascii_uppercase()
        } else {
            return None;
        };
        let output = hidden_command("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &format!("(Get-PSDrive -Name {}).Free", drive),
            ])
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        String::from_utf8_lossy(&output.stdout).trim().parse().ok()
    }
    #[cfg(not(target_os = "windows"))]
    {
        // -P: POSIX format, one line per filesystem even for long names.
        let output = hidden_command("df").arg("-Pk").arg(path).output().ok()?;
        if !output.status.success() {
            return None;
        }
        parse_df_available(&String::from_utf8_lossy(&output.stdout))
    }
}

/// Available bytes from `df -Pk` output.
pub fn parse_df_available(text: &str) -> Option<u64> {
    let line = text.lines().nth(1)?;
    let fields: Vec<&str> = line.split_whitespace().collect();
    // Filesystem 1024-blocks Used Available Capacity Mounted-on
    let kb: u64 = fields.get(3)?.parse().ok()?;
    Some(kb * 1024)
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

fn remove_file_if_exists(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Failed to delete {:?}: {}", path, e)),
    }
}

/// Remove a file, symlink or directory tree; missing is fine. Symlinks are
/// removed, never followed.
pub fn remove_path(path: &Path) -> Result<(), String> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("Failed to inspect {:?}: {}", path, e)),
    };
    let result = if meta.is_dir() {
        std::fs::remove_dir_all(path)
    } else {
        std::fs::remove_file(path).or_else(|e| {
            // A directory symlink on Windows must be removed with remove_dir.
            if cfg!(target_os = "windows") {
                std::fs::remove_dir(path)
            } else {
                Err(e)
            }
        })
    };
    result.map_err(|e| {
        format!(
            "Failed to delete {:?}: {}. Close PrivateVoice (and any program using that folder) and retry.",
            path, e
        )
    })
}

/// SHA-256 of a directory tree (relative paths and contents, sorted),
/// ignoring bytecode so a stray `__pycache__` never changes it.
pub fn compute_dir_sha256(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};

    fn collect(root: &Path, current: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
        for entry in std::fs::read_dir(current)
            .map_err(|e| format!("Failed to read {:?}: {}", current, e))?
        {
            let entry = entry.map_err(|e| format!("Failed to read dir entry: {}", e))?;
            if is_bytecode(&entry.file_name().to_string_lossy()) {
                continue;
            }
            let file_type = entry
                .file_type()
                .map_err(|e| format!("Failed to stat {:?}: {}", entry.path(), e))?;
            let p = entry.path();
            if file_type.is_dir() {
                collect(root, &p, out)?;
            } else if file_type.is_file() {
                out.push(
                    p.strip_prefix(root)
                        .map_err(|e| e.to_string())?
                        .to_path_buf(),
                );
            }
        }
        Ok(())
    }

    if !path.is_dir() {
        return Err(format!("Directory not found: {:?}", path));
    }
    let mut files = Vec::new();
    collect(path, path, &mut files)?;
    let key = |p: &PathBuf| p.to_string_lossy().replace('\\', "/");
    files.sort_by_key(key);
    let mut hasher = Sha256::new();
    for rel in files {
        hasher.update(key(&rel).as_bytes());
        hasher.update([0]);
        let data = std::fs::read(path.join(&rel))
            .map_err(|e| format!("Failed to read {:?}: {}", rel, e))?;
        hasher.update(&data);
        hasher.update([0xff]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Total size of the regular files under `path`, not following symlinks
/// (the Hugging Face cache links snapshots to blobs; following them would
/// count every model twice).
pub fn dir_size(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut size = 0u64;
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            size += dir_size(&entry.path());
        } else if file_type.is_file() {
            size += entry.metadata().map(|m| m.len()).unwrap_or(0);
        }
    }
    size
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pv-setup-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn versions_come_from_the_checked_in_files() {
        assert_eq!(expected_uv_version(), "0.13.12");
        assert!(expected_python_version().starts_with("3.11."));
        assert!(!expected_python_version().contains(char::is_whitespace));
    }

    #[test]
    fn finds_exactly_the_requested_python() {
        let root = temp_dir("findpy");
        let bin = |dir: &str| {
            if cfg!(target_os = "windows") {
                root.join(dir).join("python.exe")
            } else {
                root.join(dir).join("bin").join("python3")
            }
        };
        for dir in [
            "cpython-3.11.11-macos-aarch64-none",
            "cpython-3.11-macos-aarch64-none",
            "cpython-3.11.18-macos-aarch64-none",
        ] {
            let b = bin(dir);
            std::fs::create_dir_all(b.parent().unwrap()).unwrap();
            std::fs::write(&b, b"").unwrap();
        }
        assert_eq!(
            find_python_in_dir(&root, "3.11.18").unwrap(),
            bin("cpython-3.11.18-macos-aarch64-none")
        );
        assert_eq!(
            find_python_in_dir(&root, "3.11.11").unwrap(),
            bin("cpython-3.11.11-macos-aarch64-none")
        );
        assert!(find_python_in_dir(&root, "3.11.1").is_err());

        remove_stale_pythons(&root, "3.11.18");
        assert!(!root.join("cpython-3.11.11-macos-aarch64-none").exists());
        assert!(root.join("cpython-3.11.18-macos-aarch64-none").exists());
        assert!(root.join("cpython-3.11-macos-aarch64-none").exists());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn copy_and_hash_ignore_bytecode() {
        let root = temp_dir("copy");
        let src = root.join("src");
        std::fs::create_dir_all(src.join("pkg").join("__pycache__")).unwrap();
        std::fs::write(src.join("main.py"), b"print(1)\n").unwrap();
        std::fs::write(src.join("pkg").join("a.py"), b"x = 1\n").unwrap();
        let before = compute_dir_sha256(&src).unwrap();
        std::fs::write(
            src.join("pkg")
                .join("__pycache__")
                .join("a.cpython-311.pyc"),
            b"junk",
        )
        .unwrap();
        std::fs::write(src.join("stray.pyc"), b"junk").unwrap();
        assert_eq!(compute_dir_sha256(&src).unwrap(), before);

        let dst = root.join("dst");
        copy_dir_filtered(&src, &dst).unwrap();
        assert!(dst.join("main.py").is_file());
        assert!(dst.join("pkg").join("a.py").is_file());
        assert!(!dst.join("pkg").join("__pycache__").exists());
        assert!(!dst.join("stray.pyc").exists());
        assert_eq!(compute_dir_sha256(&dst).unwrap(), before);

        std::fs::write(src.join("main.py"), b"print(2)\n").unwrap();
        assert_ne!(compute_dir_sha256(&src).unwrap(), before);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn swap_keeps_old_until_new_is_in_place() {
        let root = temp_dir("swap");
        let (new, cur, old) = (
            root.join("venv.new"),
            root.join("venv"),
            root.join("venv.old"),
        );
        std::fs::create_dir_all(&new).unwrap();
        std::fs::write(new.join("v"), b"new").unwrap();
        std::fs::create_dir_all(&cur).unwrap();
        std::fs::write(cur.join("v"), b"old").unwrap();
        swap_dirs(&new, &cur, &old).unwrap();
        assert_eq!(std::fs::read(cur.join("v")).unwrap(), b"new");
        assert!(!new.exists());
        assert!(!old.exists());

        // A missing "new" leaves the current directory in place.
        assert!(swap_dirs(&new, &cur, &old).is_err());
        assert_eq!(std::fs::read(cur.join("v")).unwrap(), b"new");

        // First install: nothing to move aside.
        let fresh = root.join("fresh");
        std::fs::create_dir_all(&new).unwrap();
        swap_dirs(&new, &fresh, &old).unwrap();
        assert!(fresh.is_dir());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn lock_hash_ignores_line_endings() {
        let root = temp_dir("lockhash");
        std::fs::write(root.join("a"), b"x = 1\ny = 2\n").unwrap();
        std::fs::write(root.join("b"), b"x = 1\r\ny = 2\r\n").unwrap();
        assert_eq!(
            lock_file_hash(&root.join("a")).unwrap(),
            lock_file_hash(&root.join("b")).unwrap()
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn disk_full_is_recognised_on_every_os() {
        assert!(is_disk_full(
            "error: failed to write: No space left on device (os error 28)"
        ));
        assert!(is_disk_full(
            "There is not enough space on the disk. (os error 112)"
        ));
        assert!(!is_disk_full("error: connection reset"));
    }

    #[test]
    fn parses_posix_df_output() {
        let text = "Filesystem 1024-blocks Used Available Capacity Mounted on\n\
                    /dev/disk3s1 971350180 900000000 25000000 98% /System/Volumes/Data\n";
        assert_eq!(parse_df_available(text), Some(25_000_000 * 1024));
        assert_eq!(parse_df_available("garbage"), None);
    }

    #[test]
    fn disk_thresholds_cover_measured_sizes() {
        assert!(required_disk_bytes(TorchVariant::Rocm) > required_disk_bytes(TorchVariant::Cu132));
        assert!(required_disk_bytes(TorchVariant::Cu132) > required_disk_bytes(TorchVariant::Cpu));
        assert!(required_disk_bytes(TorchVariant::Cpu) >= required_disk_bytes(TorchVariant::Mps));
    }

    #[test]
    fn dir_size_does_not_follow_symlinks() {
        let root = temp_dir("size");
        std::fs::create_dir_all(root.join("blobs")).unwrap();
        std::fs::write(root.join("blobs").join("b"), vec![0u8; 1000]).unwrap();
        #[cfg(unix)]
        {
            std::fs::create_dir_all(root.join("snapshots")).unwrap();
            std::os::unix::fs::symlink(
                root.join("blobs").join("b"),
                root.join("snapshots").join("f"),
            )
            .unwrap();
            std::os::unix::fs::symlink(root.join("blobs"), root.join("dirlink")).unwrap();
        }
        assert_eq!(dir_size(&root), 1000);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn remove_path_removes_links_not_targets() {
        let root = temp_dir("rmlink");
        std::fs::create_dir_all(root.join("models")).unwrap();
        std::fs::write(root.join("models").join("m"), b"weights").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("models"), root.join("link")).unwrap();
            remove_path(&root.join("link")).unwrap();
            assert!(root.join("models").join("m").is_file());
        }
        remove_path(&root.join("missing")).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }
}
