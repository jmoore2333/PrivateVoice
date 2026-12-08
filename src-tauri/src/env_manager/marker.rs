//! The `.setup-complete` marker: what is installed, written last and atomically.

use std::io::Write;
use std::path::Path;

use super::gpu::TorchVariant;

/// Current marker layout. Every field is optional when reading, so a marker
/// from an older or newer app version always parses; what is missing decides
/// what has to be redone.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct SetupMarker {
    /// 2 for markers written by this code; absent in pre-1.0.5 markers.
    #[serde(default)]
    pub schema: u32,
    /// Torch variant id (`mps`, `cpu`, `cu132`, `cu126`, `rocm`).
    #[serde(default)]
    pub variant: Option<String>,
    /// Hardware→variant mapping generation the variant was chosen with.
    #[serde(default)]
    pub torch_generation: Option<u32>,
    /// SHA-256 of the bundled `pylock.<variant>.toml` that was installed.
    #[serde(default)]
    pub lock_hash: Option<String>,
    /// Exact CPython version of the venv, e.g. "3.11.18".
    #[serde(default)]
    pub python_version: Option<String>,
    /// SHA-256 of the server source tree that was copied (bytecode excluded).
    #[serde(default)]
    pub source_hash: Option<String>,
    #[serde(default)]
    pub uv_version: Option<String>,
    /// App version that wrote the marker. Informational only.
    #[serde(default)]
    pub app_version: Option<String>,
    #[serde(default)]
    pub gpu_target: Option<String>,
    #[serde(default)]
    pub gpu_display: Option<String>,
    /// Pre-1.0.5 fields. Still written so that an older app reading this
    /// marker after a downgrade parses it and rebuilds instead of failing.
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub requirements_hash: Option<String>,
    #[serde(default)]
    pub timestamp: Option<String>,
}

pub const MARKER_SCHEMA: u32 = 2;

impl SetupMarker {
    pub fn torch_variant(&self) -> Option<TorchVariant> {
        self.variant.as_deref().and_then(TorchVariant::from_id)
    }
}

/// Read and parse a marker. `Ok(None)` when there is none.
pub fn read_marker(path: &Path) -> Result<Option<SetupMarker>, String> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read setup marker: {}", e)),
    };
    let value: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|e| format!("setup marker is not valid JSON ({})", e))?;
    if !value.is_object() {
        return Err("setup marker is not a JSON object".to_string());
    }
    serde_json::from_value::<SetupMarker>(value)
        .map(Some)
        .map_err(|e| format!("setup marker has unexpected content ({})", e))
}

/// Write a file so that readers see either the old or the new content: write
/// a temporary sibling, flush it to disk, then rename it over the target.
pub fn write_atomic(path: &Path, contents: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    let result = (|| -> std::io::Result<()> {
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(contents)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.map_err(|e| format!("Failed to write {:?}: {}", path, e))
}

pub fn write_marker(path: &Path, marker: &SetupMarker) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(marker)
        .map_err(|e| format!("Failed to serialize setup marker: {}", e))?;
    write_atomic(path, &json)
}

/// Short prefix of a hash for logs; never panics on short or empty input.
pub fn short_hash(hash: Option<&str>) -> &str {
    hash.and_then(|h| h.get(..8)).unwrap_or("?")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "pv-marker-{}-{}-{}",
            name,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(".setup-complete")
    }

    #[test]
    fn missing_marker_is_none() {
        let path = temp_file("missing");
        assert_eq!(read_marker(&path).unwrap(), None);
    }

    #[test]
    fn empty_and_truncated_markers_are_errors_not_panics() {
        let path = temp_file("bad");
        for bad in [
            &b""[..],
            b"{\"gpu_target\": \"mps\", \"requirem",
            b"\xff\xfe",
            b"[]",
        ] {
            std::fs::write(&path, bad).unwrap();
            assert!(read_marker(&path).is_err(), "{:?} should not parse", bad);
        }
    }

    #[test]
    fn legacy_v104_marker_parses_without_variant() {
        let path = temp_file("legacy");
        std::fs::write(
            &path,
            br#"{"gpu_display":"Apple Silicon (MPS)","gpu_target":"mps","requirements_hash":"3bf3187","source_hash":"1b05d73","timestamp":"2026-08-15T17:00:44.702386+00:00","uv_version":"0.6.6","version":"1.0.4"}"#,
        )
        .unwrap();
        let marker = read_marker(&path).unwrap().unwrap();
        assert_eq!(marker.schema, 0);
        assert_eq!(marker.torch_variant(), None);
        assert_eq!(marker.gpu_target.as_deref(), Some("mps"));
        assert_eq!(marker.version.as_deref(), Some("1.0.4"));
    }

    #[test]
    fn unknown_fields_from_a_newer_app_are_ignored() {
        let path = temp_file("newer");
        std::fs::write(
            &path,
            br#"{"schema": 3, "variant": "cpu", "future": {"x": 1}}"#,
        )
        .unwrap();
        let marker = read_marker(&path).unwrap().unwrap();
        assert_eq!(marker.torch_variant(), Some(TorchVariant::Cpu));
    }

    #[test]
    fn written_marker_round_trips_and_keeps_fields_v104_requires() {
        let path = temp_file("roundtrip");
        let marker = SetupMarker {
            schema: MARKER_SCHEMA,
            variant: Some("cu132".into()),
            torch_generation: Some(2),
            lock_hash: Some("ab".repeat(32)),
            python_version: Some("3.11.18".into()),
            source_hash: Some("cd".repeat(32)),
            uv_version: Some("0.13.12".into()),
            app_version: Some("1.0.5".into()),
            gpu_target: Some("cu132".into()),
            gpu_display: Some("RTX".into()),
            version: Some("1.0.5".into()),
            requirements_hash: Some("ab".repeat(32)),
            timestamp: Some("now".into()),
        };
        write_marker(&path, &marker).unwrap();
        assert_eq!(read_marker(&path).unwrap().unwrap(), marker);
        assert!(!path.with_extension("tmp").exists());
        // 1.0.4 deserialised `version`, `gpu_target` and `requirements_hash`
        // as required strings; make sure they are present.
        let raw: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        for key in ["version", "gpu_target", "requirements_hash"] {
            assert!(raw[key].is_string(), "{} missing", key);
        }
    }

    #[test]
    fn short_hash_handles_short_values() {
        assert_eq!(short_hash(Some("0123456789")), "01234567");
        assert_eq!(short_hash(Some("abc")), "?");
        assert_eq!(short_hash(Some("")), "?");
        assert_eq!(short_hash(None), "?");
    }
}
