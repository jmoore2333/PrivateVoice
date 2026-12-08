//! Launch-time assessment of the runtime, the Settings status, and repair.
//!
//! [`assess`] only reads files and hashes (no Python, no GPU tools), so it is
//! cheap enough for every launch. It never fails: anything unreadable maps to
//! a recoverable state whose action rebuilds the runtime and keeps the models.

use std::path::Path;

use super::gpu::{TorchVariant, TORCH_TARGET_GENERATION};
use super::marker::{self, short_hash, SetupMarker};
use super::paths::{self, RuntimePaths};
use super::setup;

/// Represents the current state of the Python environment.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub enum SetupState {
    /// Environment is ready to use.
    Ready {
        gpu_target: String,
        gpu_display: String,
    },
    /// No runtime yet: first install.
    NeedsSetup,
    /// The bundle changed (dependencies, Python, source or hardware mapping)
    /// or a repair was requested.
    NeedsUpdate { reason: String },
    /// The runtime is damaged (venv interpreter missing, unreadable marker).
    /// Recovered by rebuilding the runtime; models are kept.
    Corrupted { reason: String },
}

/// How to pick the torch variant for an install.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VariantChoice {
    /// Reuse the variant recorded in the marker.
    Keep(TorchVariant),
    /// Run hardware detection (first install, repair, new mapping).
    Detect,
}

/// What has to happen before the sidecar can start.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    None,
    /// Only the server source changed: copy it and rewrite the marker.
    RefreshSource,
    /// Build a new venv (beside the old one) from the bundled lock.
    Install {
        choice: VariantChoice,
        /// Delete the runtime pieces (never models or the library) first.
        wipe_runtime: bool,
        reason: String,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Assessment {
    pub state: SetupState,
    pub action: Action,
    pub marker: Option<SetupMarker>,
}

/// Kind of repair requested from Settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RepairKind {
    /// Re-detect hardware and rebuild the venv (cache reused; offline if possible).
    Reinstall,
    /// Also delete the managed Python, the uv cache and the source copy.
    Full,
}

impl RepairKind {
    fn as_str(self) -> &'static str {
        match self {
            RepairKind::Reinstall => "reinstall",
            RepairKind::Full => "full",
        }
    }
}

pub fn read_repair_request(path: &Path) -> Option<RepairKind> {
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    Some(if text.trim() == "full" {
        RepairKind::Full
    } else {
        RepairKind::Reinstall
    })
}

fn install(choice: VariantChoice, reason: impl Into<String>) -> Action {
    Action::Install {
        choice,
        wipe_runtime: false,
        reason: reason.into(),
    }
}

/// Assess the runtime under `paths` against the bundled resources.
pub fn assess(paths: &RuntimePaths) -> Assessment {
    let venv_python_exists = paths.venv_python().is_file();
    let bundled_lock_hash = |v: TorchVariant| setup::lock_file_hash(&paths.bundled_pylock(v)).ok();
    let bundled_source_hash = || setup::compute_dir_sha256(&paths.bundled_source_dir()).ok();
    assess_with(
        marker::read_marker(&paths.marker_path()),
        read_repair_request(&paths.repair_request_path()),
        venv_python_exists,
        paths.source_dir().join("main.py").is_file(),
        bundled_lock_hash,
        bundled_source_hash,
        setup::expected_python_version(),
    )
}

/// The decision table, separated from the filesystem for testing.
pub fn assess_with(
    marker: Result<Option<SetupMarker>, String>,
    repair: Option<RepairKind>,
    venv_python_exists: bool,
    source_copy_exists: bool,
    bundled_lock_hash: impl Fn(TorchVariant) -> Option<String>,
    bundled_source_hash: impl Fn() -> Option<String>,
    expected_python: &str,
) -> Assessment {
    let marker = match marker {
        Ok(m) => m,
        Err(e) => {
            println!("[env_manager::validate] {} — rebuilding the runtime", e);
            // A requested Full rebuild must still wipe the runtime: without
            // that, a damaged managed Python or uv cache is reused on every
            // retry and the marker stays unreadable, so the rebuild never runs.
            let action = match repair {
                Some(kind) => Action::Install {
                    choice: VariantChoice::Detect,
                    wipe_runtime: kind == RepairKind::Full,
                    reason: format!(
                        "unreadable setup marker; repair requested ({})",
                        kind.as_str()
                    ),
                },
                None => install(VariantChoice::Detect, "unreadable setup marker"),
            };
            return Assessment {
                state: SetupState::Corrupted {
                    reason: format!("The setup record is unreadable ({}).", e),
                },
                action,
                marker: None,
            };
        }
    };

    if let Some(kind) = repair {
        return Assessment {
            state: SetupState::NeedsUpdate {
                reason: "A repair was requested from Settings.".to_string(),
            },
            action: Action::Install {
                choice: VariantChoice::Detect,
                wipe_runtime: kind == RepairKind::Full,
                reason: format!("repair requested ({})", kind.as_str()),
            },
            marker,
        };
    }

    let Some(m) = marker else {
        return Assessment {
            state: SetupState::NeedsSetup,
            action: install(VariantChoice::Detect, "first-time setup"),
            marker: None,
        };
    };

    println!(
        "[env_manager::validate] Marker: variant={:?} gen={:?} lock={} python={:?} app={:?}",
        m.variant,
        m.torch_generation,
        short_hash(m.lock_hash.as_deref()),
        m.python_version,
        m.app_version.as_ref().or(m.version.as_ref())
    );

    let update = |choice, reason: &str| Assessment {
        state: SetupState::NeedsUpdate {
            reason: reason.to_string(),
        },
        action: install(choice, reason),
        marker: Some(m.clone()),
    };

    let variant = match m.torch_variant() {
        Some(v) if v.available_on_this_platform() => v,
        _ => {
            return update(
                VariantChoice::Detect,
                "The Python runtime predates this version and is being rebuilt.",
            )
        }
    };
    if m.torch_generation != Some(TORCH_TARGET_GENERATION) {
        return update(
            VariantChoice::Detect,
            "GPU support changed in this version; re-detecting hardware.",
        );
    }
    if !venv_python_exists {
        return Assessment {
            state: SetupState::Corrupted {
                reason: "The Python runtime is missing files and will be rebuilt.".to_string(),
            },
            action: install(VariantChoice::Keep(variant), "venv interpreter missing"),
            marker: Some(m.clone()),
        };
    }
    let Some(lock_hash) = bundled_lock_hash(variant) else {
        return update(
            VariantChoice::Detect,
            "This build does not include the installed GPU runtime; re-detecting hardware.",
        );
    };
    if m.lock_hash.as_deref() != Some(lock_hash.as_str()) {
        println!(
            "[env_manager::validate] Lock changed: marker={} bundled={}",
            short_hash(m.lock_hash.as_deref()),
            short_hash(Some(&lock_hash))
        );
        return update(
            VariantChoice::Keep(variant),
            "Application was updated — dependencies need to be reinstalled.",
        );
    }
    if m.python_version.as_deref() != Some(expected_python) {
        return update(
            VariantChoice::Keep(variant),
            "Application was updated — the Python interpreter is being upgraded.",
        );
    }

    let ready = SetupState::Ready {
        gpu_target: variant.id().to_string(),
        gpu_display: m
            .gpu_display
            .clone()
            .unwrap_or_else(|| variant.default_display().to_string()),
    };
    // Compare the bundled source_hash with the copy the marker recorded.
    let source_current = source_copy_exists
        && match (bundled_source_hash(), m.source_hash.as_deref()) {
            (Some(bundled), Some(recorded)) => bundled == recorded,
            // No bundled source (should not happen): keep what works.
            (None, _) => true,
            (Some(_), None) => false,
        };
    if !source_current {
        return Assessment {
            state: SetupState::NeedsUpdate {
                reason: "Application backend source changed — syncing Python server code."
                    .to_string(),
            },
            action: Action::RefreshSource,
            marker: Some(m),
        };
    }

    Assessment {
        state: ready,
        action: Action::None,
        marker: Some(m),
    }
}

/// Environment status for the Settings panel.
#[derive(serde::Serialize)]
pub struct EnvironmentStatus {
    pub setup_complete: bool,
    pub gpu_target: Option<String>,
    pub gpu_display: Option<String>,
    pub python_path: Option<String>,
    pub venv_path: Option<String>,
    /// Size of python_env in decimal megabytes (symlinks not followed).
    pub disk_usage_mb: Option<f64>,
    /// Of which downloaded models (python_env/huggingface).
    pub models_mb: Option<f64>,
    pub uv_version: Option<String>,
    pub uv_needs_update: bool,
    pub python_version: Option<String>,
    pub state: String,
    pub state_detail: Option<String>,
}

/// Status for the Settings panel. Never runs Python, uv or GPU tools; the
/// directory walk can take seconds, so call it off the main thread.
pub fn get_environment_status(app: &tauri::AppHandle) -> Result<EnvironmentStatus, String> {
    Ok(status_for(&RuntimePaths::from_app(app)?))
}

pub fn status_for(paths: &RuntimePaths) -> EnvironmentStatus {
    let assessment = assess(paths);
    let models = setup::dir_size(&paths.huggingface_home_dir());
    let total = setup::dir_size(&paths.env_dir);
    let marker = assessment.marker.as_ref();
    let uv_version = marker
        .and_then(|m| m.uv_version.clone())
        .unwrap_or_else(|| setup::expected_uv_version().to_string());
    let uv_needs_update = uv_version != setup::expected_uv_version();

    let (setup_complete, gpu_target, gpu_display, state, detail) = match &assessment.state {
        SetupState::Ready {
            gpu_target,
            gpu_display,
        } => (
            true,
            Some(gpu_target.clone()),
            Some(gpu_display.clone()),
            "ready",
            None,
        ),
        SetupState::NeedsSetup => (false, None, None, "needs_setup", None),
        SetupState::NeedsUpdate { reason } => {
            (false, None, None, "needs_update", Some(reason.clone()))
        }
        SetupState::Corrupted { reason } => (false, None, None, "corrupted", Some(reason.clone())),
    };

    EnvironmentStatus {
        setup_complete,
        gpu_target,
        gpu_display,
        python_path: Some(paths.venv_python().to_string_lossy().into_owned()),
        venv_path: Some(paths.venv_dir().to_string_lossy().into_owned()),
        disk_usage_mb: (total > 0).then(|| total as f64 / 1e6),
        models_mb: (models > 0).then(|| models as f64 / 1e6),
        uv_version: Some(uv_version),
        uv_needs_update,
        python_version: marker.and_then(|m| m.python_version.clone()),
        state: state.to_string(),
        state_detail: detail,
    }
}

/// Request a repair. Nothing is deleted here: the running sidecar may hold
/// files open (Windows). The next server start (Retry, or relaunch) stops
/// the old sidecar first and then rebuilds the runtime:
///
/// - `full == false`: re-detect hardware and rebuild the venv, reusing the
///   download cache.
/// - `full == true`: also delete the managed Python, the uv cache and the
///   source copy, so everything is downloaded again.
///
/// Downloaded models (`python_env/huggingface`) and the voice library are
/// never deleted. The old venv stays until the new one passes verification.
pub fn repair_environment(app: &tauri::AppHandle, full: bool) -> Result<(), String> {
    request_repair(&paths::python_env_dir(app)?, full)
}

pub fn request_repair(env_dir: &Path, full: bool) -> Result<(), String> {
    std::fs::create_dir_all(env_dir)
        .map_err(|e| format!("Failed to create {:?}: {}", env_dir, e))?;
    let kind = if full {
        RepairKind::Full
    } else {
        RepairKind::Reinstall
    };
    marker::write_atomic(
        &env_dir.join(paths::REPAIR_REQUEST_FILE),
        kind.as_str().as_bytes(),
    )?;
    println!(
        "[env_manager::validate] Repair requested ({}); it runs on the next server start",
        kind.as_str()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env_manager::marker::MARKER_SCHEMA;

    const PY: &str = "3.11.18";

    fn platform_variant() -> TorchVariant {
        if cfg!(target_os = "macos") {
            TorchVariant::Mps
        } else {
            TorchVariant::Cpu
        }
    }

    fn good_marker() -> SetupMarker {
        let v = platform_variant();
        SetupMarker {
            schema: MARKER_SCHEMA,
            variant: Some(v.id().into()),
            torch_generation: Some(TORCH_TARGET_GENERATION),
            lock_hash: Some("lock-1".into()),
            python_version: Some(PY.into()),
            source_hash: Some("src-1".into()),
            uv_version: Some("0.13.12".into()),
            app_version: Some("1.0.5".into()),
            gpu_target: Some(v.id().into()),
            gpu_display: Some("Test GPU".into()),
            version: Some("1.0.5".into()),
            requirements_hash: Some("lock-1".into()),
            timestamp: None,
        }
    }

    fn run(marker: Result<Option<SetupMarker>, String>) -> Assessment {
        run_with(marker, None, true, true, "lock-1", "src-1")
    }

    fn run_with(
        marker: Result<Option<SetupMarker>, String>,
        repair: Option<RepairKind>,
        venv: bool,
        source_copy: bool,
        lock: &str,
        src: &str,
    ) -> Assessment {
        let lock = lock.to_string();
        let src = src.to_string();
        assess_with(
            marker,
            repair,
            venv,
            source_copy,
            move |_| Some(lock.clone()),
            move || Some(src.clone()),
            PY,
        )
    }

    #[test]
    fn current_marker_is_ready() {
        let a = run(Ok(Some(good_marker())));
        assert_eq!(a.action, Action::None);
        assert!(
            matches!(a.state, SetupState::Ready { ref gpu_display, .. } if gpu_display == "Test GPU")
        );
    }

    #[test]
    fn no_marker_needs_setup_with_detection() {
        let a = run(Ok(None));
        assert_eq!(a.state, SetupState::NeedsSetup);
        assert!(matches!(
            a.action,
            Action::Install {
                choice: VariantChoice::Detect,
                wipe_runtime: false,
                ..
            }
        ));
    }

    #[test]
    fn unreadable_marker_is_recoverable_corruption_not_an_error() {
        let a = run(Err("setup marker is not valid JSON (EOF)".into()));
        assert!(matches!(a.state, SetupState::Corrupted { .. }));
        assert!(matches!(
            a.action,
            Action::Install {
                wipe_runtime: false,
                ..
            }
        ));
    }

    #[test]
    fn unreadable_marker_honours_a_requested_full_rebuild() {
        let wipe = |repair| {
            let a = run_with(Err("bad".into()), repair, true, true, "lock-1", "src-1");
            assert!(matches!(a.state, SetupState::Corrupted { .. }));
            match a.action {
                Action::Install {
                    choice: VariantChoice::Detect,
                    wipe_runtime,
                    ..
                } => wipe_runtime,
                other => panic!("expected an install, got {:?}", other),
            }
        };
        assert!(wipe(Some(RepairKind::Full)));
        assert!(!wipe(Some(RepairKind::Reinstall)));
        assert!(!wipe(None));
    }

    #[test]
    fn app_version_alone_never_triggers_work() {
        let mut m = good_marker();
        m.app_version = Some("0.0.1".into());
        m.version = Some("0.0.1".into());
        assert_eq!(run(Ok(Some(m))).action, Action::None);
    }

    #[test]
    fn source_only_change_refreshes_source_without_venv_work() {
        let a = run_with(Ok(Some(good_marker())), None, true, true, "lock-1", "src-2");
        assert_eq!(a.action, Action::RefreshSource);
        let a = run_with(
            Ok(Some(good_marker())),
            None,
            true,
            false,
            "lock-1",
            "src-1",
        );
        assert_eq!(a.action, Action::RefreshSource);
    }

    #[test]
    fn lock_change_rebuilds_with_the_recorded_variant() {
        let a = run_with(Ok(Some(good_marker())), None, true, true, "lock-2", "src-1");
        assert_eq!(
            a.action,
            install(
                VariantChoice::Keep(platform_variant()),
                "Application was updated — dependencies need to be reinstalled."
            )
        );
    }

    #[test]
    fn python_change_rebuilds() {
        let mut m = good_marker();
        m.python_version = Some("3.11.11".into());
        assert!(matches!(
            run(Ok(Some(m))).action,
            Action::Install {
                choice: VariantChoice::Keep(_),
                ..
            }
        ));
    }

    #[test]
    fn legacy_and_old_generation_markers_redetect() {
        let legacy: SetupMarker = serde_json::from_str(
            r#"{"gpu_target":"cuda-cu124","requirements_hash":"x","version":"1.0.4","source_hash":"y"}"#,
        )
        .unwrap();
        assert!(matches!(
            run(Ok(Some(legacy))).action,
            Action::Install {
                choice: VariantChoice::Detect,
                ..
            }
        ));
        let mut m = good_marker();
        m.torch_generation = Some(1);
        assert!(matches!(
            run(Ok(Some(m))).action,
            Action::Install {
                choice: VariantChoice::Detect,
                ..
            }
        ));
    }

    #[test]
    fn missing_venv_is_corrupted_and_keeps_the_variant() {
        let a = run_with(
            Ok(Some(good_marker())),
            None,
            false,
            true,
            "lock-1",
            "src-1",
        );
        assert!(matches!(a.state, SetupState::Corrupted { .. }));
        assert!(matches!(
            a.action,
            Action::Install {
                choice: VariantChoice::Keep(_),
                wipe_runtime: false,
                ..
            }
        ));
    }

    #[test]
    fn repair_requests_redetect_and_only_full_wipes() {
        let a = run_with(
            Ok(Some(good_marker())),
            Some(RepairKind::Reinstall),
            true,
            true,
            "lock-1",
            "src-1",
        );
        assert!(matches!(
            a.action,
            Action::Install {
                choice: VariantChoice::Detect,
                wipe_runtime: false,
                ..
            }
        ));
        let a = run_with(
            Ok(Some(good_marker())),
            Some(RepairKind::Full),
            true,
            true,
            "lock-1",
            "src-1",
        );
        assert!(matches!(
            a.action,
            Action::Install {
                wipe_runtime: true,
                ..
            }
        ));
    }

    #[test]
    fn short_or_empty_hashes_do_not_panic() {
        let mut m = good_marker();
        m.lock_hash = Some(String::new());
        m.source_hash = Some("a".into());
        let a = run(Ok(Some(m)));
        assert!(matches!(a.action, Action::Install { .. }));
    }

    #[test]
    fn repair_request_round_trip_and_status_on_empty_dir() {
        let dir = std::env::temp_dir().join(format!(
            "pv-validate-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let paths = RuntimePaths::new(dir.join("res"), dir.join("python_env"));
        request_repair(&paths.env_dir, true).unwrap();
        assert_eq!(
            read_repair_request(&paths.repair_request_path()),
            Some(RepairKind::Full)
        );
        request_repair(&paths.env_dir, false).unwrap();
        assert_eq!(
            read_repair_request(&paths.repair_request_path()),
            Some(RepairKind::Reinstall)
        );
        let status = status_for(&paths);
        assert_eq!(status.state, "needs_update");
        assert!(!status.setup_complete);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
