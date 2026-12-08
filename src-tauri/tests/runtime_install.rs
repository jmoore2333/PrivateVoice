//! End-to-end test of the first-run installer against the REAL bundled
//! resources: uv, the staged server source and the hash-locked dependency
//! export. It downloads CPython and the full dependency set (a few hundred MB
//! for CPU/MPS), so it is ignored by default.
//!
//!     scripts/stage-resources.sh            # or .\scripts\stage-resources.ps1
//!     PRIVATEVOICE_FORCE_TORCH_VARIANT=cpu \
//!       cargo test --manifest-path src-tauri/Cargo.toml --test runtime_install -- --ignored --nocapture
//!
//! Environment:
//! - PRIVATEVOICE_FORCE_TORCH_VARIANT  variant to install (default: detected)
//! - PRIVATEVOICE_TEST_RESOURCES       staged resources (default: src-tauri/resources)
//! - PRIVATEVOICE_TEST_APP_DATA        app data dir to install into; kept afterwards
//!                                     (default: a temporary dir, deleted on success)
//! - PRIVATEVOICE_TEST_SKIP_FULL_REPAIR=1  skip the final full-repair round
//!                                     (it downloads everything a second time)
//!
//! The environment-manager sources are compiled into this test directly, so
//! the test exercises exactly the code the app runs, without a Tauri app.

#![allow(dead_code)]

#[path = "../src/env_manager/mod.rs"]
mod env_manager;

use std::path::PathBuf;
use std::process::Command;

use env_manager::gpu::{self, TorchVariant};
use env_manager::marker;
use env_manager::paths::RuntimePaths;
use env_manager::setup::{self, EnsureOptions, Outcome, SetupEvent};
use env_manager::validate::{self, SetupState};

fn report(event: SetupEvent) {
    match event {
        SetupEvent::Phase {
            phase,
            message,
            progress,
        } => println!("[phase {:>3}%] {}: {}", progress, phase, message),
        SetupEvent::Log(line) => println!("    | {}", line),
    }
}

fn python_ok(python: &PathBuf, code: &str) -> bool {
    Command::new(python)
        .args(["-I", "-c", code])
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[test]
#[ignore = "downloads CPython and the runtime dependencies"]
fn runtime_install_end_to_end() {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let resources = std::env::var_os("PRIVATEVOICE_TEST_RESOURCES")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest.join("resources"));
    assert!(
        resources.join("runtime").is_dir(),
        "stage the resources first (scripts/stage-resources.sh): {:?}",
        resources
    );
    let keep = std::env::var_os("PRIVATEVOICE_TEST_APP_DATA").is_some();
    let app_data = std::env::var_os("PRIVATEVOICE_TEST_APP_DATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::temp_dir().join(format!("pv-runtime-install-{}", std::process::id()))
        });
    // An apostrophe and a space in the path, as in C:\Users\O'Brien Smith.
    let env_dir = app_data.join("O'Brien data").join("python_env");
    let paths = RuntimePaths::new(&resources, &env_dir);
    let options = EnsureOptions {
        force_variant: gpu::forced_variant(),
    };
    println!(
        "Installing into {:?} (forced variant: {:?})",
        env_dir, options.force_variant
    );

    // Models must survive every path below.
    let model = paths
        .huggingface_home_dir()
        .join("hub")
        .join("models--test--sentinel")
        .join("blob");
    std::fs::create_dir_all(model.parent().unwrap()).unwrap();
    std::fs::write(&model, b"weights").unwrap();

    // 1. First install.
    assert_eq!(validate::assess(&paths).state, SetupState::NeedsSetup);
    let outcome = setup::ensure_runtime(&paths, &options, &report).expect("first install");
    let Outcome::Installed { variant } = outcome else {
        panic!("expected an install, got {:?}", outcome)
    };
    if let Some(forced) = options.force_variant {
        assert_eq!(variant, forced);
    }
    let python = paths.venv_python();
    assert!(python.is_file(), "venv interpreter missing: {:?}", python);
    assert!(paths.source_dir().join("main.py").is_file());
    assert!(!paths.venv_new_dir().exists() && !paths.staging_dir().exists());
    let m = marker::read_marker(&paths.marker_path()).unwrap().unwrap();
    assert_eq!(m.torch_variant(), Some(variant));
    assert_eq!(
        m.python_version.as_deref(),
        Some(setup::expected_python_version())
    );
    assert_eq!(
        m.lock_hash,
        Some(setup::lock_file_hash(&paths.bundled_pylock(variant)).unwrap())
    );
    assert!(matches!(
        validate::assess(&paths).state,
        SetupState::Ready { .. }
    ));

    // The dependency set is the lock's: gradio is gone, certifi is current.
    assert!(
        !python_ok(&python, "import gradio"),
        "gradio must not be installed"
    );
    assert!(python_ok(
        &python,
        "import certifi,sys; v=tuple(int(x) for x in certifi.__version__.split('.')[:2]); sys.exit(v < (2026, 10))"
    ));
    let torch_ok = match variant {
        TorchVariant::Cpu => "import torch,sys; sys.exit(not torch.__version__.endswith('+cpu'))",
        TorchVariant::Mps => "import torch,sys; sys.exit(not torch.backends.mps.is_available())",
        _ => "import torch",
    };
    assert!(python_ok(&python, torch_ok), "unexpected torch build");
    // The real server import graph, from the installed copy.
    setup::verify_runtime(&paths, &python, &paths.env_dir, variant)
        .expect("verify installed runtime");

    // 2. Nothing to do on the next launch.
    assert_eq!(
        setup::ensure_runtime(&paths, &options, &report).unwrap(),
        Outcome::AlreadyReady
    );

    // 3. A source-only update copies the source and leaves the venv alone.
    let cfg = paths.venv_dir().join("pyvenv.cfg");
    let cfg_before = std::fs::metadata(&cfg).unwrap().modified().unwrap();
    let mut m = marker::read_marker(&paths.marker_path()).unwrap().unwrap();
    m.source_hash = Some("0".repeat(64));
    marker::write_marker(&paths.marker_path(), &m).unwrap();
    std::fs::remove_file(paths.source_dir().join("main.py")).unwrap();
    assert_eq!(
        setup::ensure_runtime(&paths, &options, &report).unwrap(),
        Outcome::SourceRefreshed
    );
    assert!(paths.source_dir().join("main.py").is_file());
    assert_eq!(
        std::fs::metadata(&cfg).unwrap().modified().unwrap(),
        cfg_before
    );

    // 4. A truncated marker is recovered by a rebuild from the cache.
    std::fs::write(paths.marker_path(), b"{\"variant\": \"cp").unwrap();
    assert!(matches!(
        validate::assess(&paths).state,
        SetupState::Corrupted { .. }
    ));
    assert!(matches!(
        setup::ensure_runtime(&paths, &options, &report).unwrap(),
        Outcome::Installed { .. }
    ));
    assert!(
        model.is_file(),
        "models were deleted by the corrupted-marker rebuild"
    );

    // 5. Full repair deletes only runtime pieces, then reinstalls.
    if std::env::var_os("PRIVATEVOICE_TEST_SKIP_FULL_REPAIR").is_none() {
        validate::request_repair(&paths.env_dir, true).unwrap();
        assert!(matches!(
            setup::ensure_runtime(&paths, &options, &report).unwrap(),
            Outcome::Installed { .. }
        ));
        assert!(!paths.repair_request_path().exists());
        assert!(model.is_file(), "models were deleted by the full repair");
        assert!(matches!(
            validate::assess(&paths).state,
            SetupState::Ready { .. }
        ));
    }

    let status = validate::status_for(&paths);
    println!(
        "status: {} total {:.0} MB, models {:?} MB, python {:?}",
        status.state,
        status.disk_usage_mb.unwrap_or(0.0),
        status.models_mb,
        status.python_version
    );
    assert!(status.setup_complete);

    if !keep {
        let _ = std::fs::remove_dir_all(&app_data);
    }
}
