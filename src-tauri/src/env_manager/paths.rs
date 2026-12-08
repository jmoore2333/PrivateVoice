//! Locations of the bundled resources and of the per-user runtime.
//!
//! The runtime lives under `python_env/`:
//!
//! ```text
//! python_env/
//!   .setup-complete     marker (JSON), written last and atomically
//!   .repair-request     written by Settings > Repair, consumed on next start
//!   python/             uv-managed CPython (exact patch, see .python-version)
//!   venv/               the runtime virtual environment
//!   venv.new/ venv.old/ only while an install or update is swapping venvs
//!   tts_server/         copy of the bundled server source
//!   .staging/           new source copy while it is verified
//!   uv-cache/           uv download cache
//!   huggingface/        downloaded models: never deleted by setup or repair
//! ```
//!
//! On macOS and Linux `python_env/` sits in the app data directory. On
//! Windows new installs use `%LOCALAPPDATA%` (the runtime and models are
//! machine-specific and large, so they must not roam); an existing pre-1.0.5
//! runtime in `%APPDATA%` keeps being used in place, and nothing is moved.

use std::path::{Path, PathBuf};
use tauri::Manager;

use super::gpu::TorchVariant;

pub const MARKER_FILE: &str = ".setup-complete";
pub const REPAIR_REQUEST_FILE: &str = ".repair-request";

/// Every path the environment manager reads or writes, derived from two roots.
#[derive(Clone, Debug)]
pub struct RuntimePaths {
    /// Bundled resources: `{resource_dir}/resources` in an installed app.
    pub resources: PathBuf,
    /// The per-user `python_env` directory.
    pub env_dir: PathBuf,
}

impl RuntimePaths {
    pub fn new(resources: impl Into<PathBuf>, env_dir: impl Into<PathBuf>) -> Self {
        Self {
            resources: resources.into(),
            env_dir: env_dir.into(),
        }
    }

    pub fn from_app(app: &tauri::AppHandle) -> Result<Self, String> {
        Ok(Self::new(bundled_resources_dir(app)?, python_env_dir(app)?))
    }

    // Bundled (read-only) resources.

    pub fn uv_binary(&self) -> PathBuf {
        self.resources.join(if cfg!(target_os = "windows") {
            "uv.exe"
        } else {
            "uv"
        })
    }

    pub fn bundled_source_dir(&self) -> PathBuf {
        self.resources.join("tts_server")
    }

    pub fn bundled_runtime_dir(&self) -> PathBuf {
        self.resources.join("runtime")
    }

    /// Hash-locked dependency set for one torch variant.
    pub fn bundled_pylock(&self, variant: TorchVariant) -> PathBuf {
        self.bundled_runtime_dir()
            .join(format!("pylock.{}.toml", variant.id()))
    }

    // Per-user runtime.

    pub fn marker_path(&self) -> PathBuf {
        self.env_dir.join(MARKER_FILE)
    }

    pub fn repair_request_path(&self) -> PathBuf {
        self.env_dir.join(REPAIR_REQUEST_FILE)
    }

    pub fn python_install_dir(&self) -> PathBuf {
        self.env_dir.join("python")
    }

    pub fn venv_dir(&self) -> PathBuf {
        self.env_dir.join("venv")
    }

    pub fn venv_new_dir(&self) -> PathBuf {
        self.env_dir.join("venv.new")
    }

    pub fn venv_old_dir(&self) -> PathBuf {
        self.env_dir.join("venv.old")
    }

    pub fn venv_python(&self) -> PathBuf {
        venv_python_in(&self.venv_dir())
    }

    pub fn source_dir(&self) -> PathBuf {
        self.env_dir.join("tts_server")
    }

    /// Parent of the source copy being verified (it must be named tts_server
    /// to be importable, so it sits in its own directory).
    pub fn staging_dir(&self) -> PathBuf {
        self.env_dir.join(".staging")
    }

    pub fn uv_cache_dir(&self) -> PathBuf {
        self.env_dir.join("uv-cache")
    }

    pub fn huggingface_home_dir(&self) -> PathBuf {
        self.env_dir.join("huggingface")
    }

    /// Everything a repair may delete. The model cache and the voice library
    /// (which lives outside python_env) are deliberately absent.
    pub fn runtime_parts(&self) -> Vec<PathBuf> {
        vec![
            self.venv_dir(),
            self.venv_new_dir(),
            self.venv_old_dir(),
            self.python_install_dir(),
            self.uv_cache_dir(),
            self.source_dir(),
            self.staging_dir(),
            self.env_dir.join("tts_server.old"),
            // Left behind by pre-1.0.5 installers.
            self.env_dir.join("requirements.txt"),
        ]
    }
}

/// The interpreter inside a virtual environment (platform-aware).
pub fn venv_python_in(venv: &Path) -> PathBuf {
    if cfg!(target_os = "windows") {
        venv.join("Scripts").join("python.exe")
    } else {
        venv.join("bin").join("python")
    }
}

/// Choose between the legacy (roaming) and the preferred runtime location.
///
/// A legacy runtime is kept in place when it holds a setup marker (even an
/// unreadable one, which repair fixes in place) or downloaded models, so an
/// update never re-downloads models or leaves them behind. Nothing is moved.
pub fn choose_env_dir(legacy: &Path, preferred: &Path) -> PathBuf {
    if legacy != preferred && (legacy.join(MARKER_FILE).exists() || has_models(legacy)) {
        legacy.to_path_buf()
    } else {
        preferred.to_path_buf()
    }
}

fn has_models(env_dir: &Path) -> bool {
    std::fs::read_dir(env_dir.join("huggingface").join("hub"))
        .map(|mut entries| entries.next().is_some())
        .unwrap_or(false)
}

/// Resolve the bundled resources subdirectory.
///
/// Tauri's `resource_dir()` returns the bundle root, and `tauri.conf.json`
/// lists resources relative to `src-tauri/` (`resources/uv*`, ...), so they
/// end up under `{resource_dir}/resources/` on all platforms.
fn bundled_resources_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Failed to get resource dir: {}", e))?;
    Ok(resource_dir.join("resources"))
}

/// Root of the per-user Python runtime (see the module docs for Windows).
pub fn python_env_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let roaming = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to get app data dir: {}", e))?
        .join("python_env");
    if cfg!(target_os = "windows") {
        let local = app
            .path()
            .app_local_data_dir()
            .map_err(|e| format!("Failed to get local app data dir: {}", e))?
            .join("python_env");
        return Ok(choose_env_dir(&roaming, &local));
    }
    Ok(roaming)
}

/// Path to the Python interpreter inside the venv (platform-aware).
pub fn venv_python(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(venv_python_in(&python_env_dir(app)?.join("venv")))
}

/// Root Hugging Face cache home for this app.
///
/// The Python sidecar sets HF_HOME to this path so all Hub/model artifacts stay
/// inside the app-managed data directory.
pub fn huggingface_home_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(python_env_dir(app)?.join("huggingface"))
}

/// Hugging Face Hub cache directory (`{HF_HOME}/hub`).
pub fn huggingface_hub_cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(huggingface_home_dir(app)?.join("hub"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pv-paths-{}-{}-{}",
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
    fn new_installs_use_the_preferred_location() {
        let root = temp_dir("fresh");
        let legacy = root.join("Roaming").join("python_env");
        let local = root.join("Local").join("python_env");
        assert_eq!(choose_env_dir(&legacy, &local), local);
        // An empty legacy directory is not a runtime.
        std::fs::create_dir_all(&legacy).unwrap();
        assert_eq!(choose_env_dir(&legacy, &local), local);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn legacy_runtime_with_a_marker_stays_in_place() {
        let root = temp_dir("marker");
        let legacy = root.join("Roaming").join("python_env");
        let local = root.join("Local").join("python_env");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join(MARKER_FILE), b"{ truncated").unwrap();
        assert_eq!(choose_env_dir(&legacy, &local), legacy);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn legacy_models_without_a_marker_stay_in_place() {
        let root = temp_dir("models");
        let legacy = root.join("Roaming").join("python_env");
        let local = root.join("Local").join("python_env");
        std::fs::create_dir_all(legacy.join("huggingface").join("hub").join("models--x")).unwrap();
        assert_eq!(choose_env_dir(&legacy, &local), legacy);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn same_location_is_returned_unchanged() {
        let root = temp_dir("same");
        let env = root.join("python_env");
        assert_eq!(choose_env_dir(&env, &env), env);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn runtime_parts_never_include_models_or_library() {
        let paths = RuntimePaths::new("/res", "/data/python_env");
        for part in paths.runtime_parts() {
            assert!(part.starts_with("/data/python_env"));
            assert!(!part.starts_with(paths.huggingface_home_dir()));
            assert_ne!(part, PathBuf::from("/data/python_env"));
            assert!(!part.to_string_lossy().contains("library"));
        }
    }

    #[test]
    fn pylock_paths_follow_the_variant_id() {
        let paths = RuntimePaths::new("/res", "/env");
        assert_eq!(
            paths.bundled_pylock(TorchVariant::Cu132),
            PathBuf::from("/res/runtime/pylock.cu132.toml")
        );
    }
}
