use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

fn main() {
    for path in [
        "../python/uv.lock",
        "../python/pyproject.toml",
        "../python/tts_server",
        "../scripts/uv-version.txt",
        "resources/.stage-info",
        "resources/.uv-target",
        "resources/tts_server",
        "resources/runtime",
    ] {
        println!("cargo:rerun-if-changed={}", path);
    }

    verify_staged_resources();
    tauri_build::build()
}

/// Release builds must bundle resources staged by scripts/stage-resources.sh
/// (or .ps1) for this exact target and from the current sources. Debug builds
/// run the Python server from python/.venv and skip this.
fn verify_staged_resources() {
    if std::env::var("PROFILE").unwrap_or_default() != "release" {
        return;
    }
    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is not set"));
    let project_root = manifest_dir.parent().expect("no project root");
    let resources = manifest_dir.join("resources");
    let restage =
        "Run scripts/stage-resources.sh (or .\\scripts\\stage-resources.ps1) for this target, \
                   or scripts/build-release.sh.";

    let target = std::env::var("TARGET").expect("TARGET is not set");
    if target == "x86_64-apple-darwin" {
        panic!("Intel Macs are not supported: build for aarch64-apple-darwin.");
    }

    let stage_info = read_kv(&resources.join(".stage-info"))
        .unwrap_or_else(|| panic!("Missing src-tauri/resources/.stage-info. {}", restage));
    let get = |key: &str| {
        stage_info
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
            .unwrap_or_else(|| {
                panic!(
                    "src-tauri/resources/.stage-info has no '{}'. {}",
                    key, restage
                )
            })
    };

    if get("target") != target {
        panic!(
            "Resources were staged for {} but this build targets {}. {}",
            get("target"),
            target,
            restage
        );
    }
    let uv_stamp = read_kv(&resources.join(".uv-target"))
        .unwrap_or_else(|| panic!("Missing src-tauri/resources/.uv-target. {}", restage));
    if !uv_stamp.iter().any(|(k, v)| k == "target" && *v == target) {
        panic!("The staged uv binary is not for {}. {}", target, restage);
    }
    let uv_name = if target.contains("windows") {
        "uv.exe"
    } else {
        "uv"
    };
    let uv_bin = resources.join(uv_name);
    let uv_sha = file_sha256(&uv_bin);
    if !uv_stamp
        .iter()
        .any(|(k, v)| k == "binary_sha256" && *v == uv_sha)
    {
        panic!(
            "{} does not match the verified download. {}",
            uv_bin.display(),
            restage
        );
    }

    for (key, file) in [
        (
            "uv_lock_sha256",
            project_root.join("python").join("uv.lock"),
        ),
        (
            "pyproject_sha256",
            project_root.join("python").join("pyproject.toml"),
        ),
    ] {
        if get(key) != file_sha256(&file) {
            panic!(
                "{} changed since resources were staged (or the lock is stale). {}",
                file.display(),
                restage
            );
        }
    }

    let variants = get("variants");
    if variants.split_whitespace().next().is_none() {
        panic!("No torch variants were staged. {}", restage);
    }
    for variant in variants.split_whitespace() {
        let pylock = resources
            .join("runtime")
            .join(format!("pylock.{}.toml", variant));
        if !pylock.is_file() {
            panic!("Missing {}. {}", pylock.display(), restage);
        }
    }

    let source = project_root.join("python").join("tts_server");
    let staged = resources.join("tts_server");
    if dir_sha256(&source) != dir_sha256(&staged) {
        panic!(
            "src-tauri/resources/tts_server differs from python/tts_server (bytecode ignored). {}",
            restage
        );
    }
}

fn read_kv(path: &Path) -> Option<Vec<(String, String)>> {
    let text = std::fs::read_to_string(path).ok()?;
    Some(
        text.lines()
            .filter_map(|line| line.trim().split_once('='))
            .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
            .collect(),
    )
}

fn file_sha256(path: &Path) -> String {
    let bytes =
        std::fs::read(path).unwrap_or_else(|e| panic!("Failed to read {}: {}", path.display(), e));
    format!("{:x}", Sha256::digest(&bytes))
}

/// Hash of a source tree: sorted relative paths and contents, ignoring
/// `__pycache__` and compiled bytecode.
fn dir_sha256(root: &Path) -> String {
    fn collect(root: &Path, dir: &Path, out: &mut Vec<PathBuf>) {
        let entries = std::fs::read_dir(dir)
            .unwrap_or_else(|e| panic!("Failed to read {}: {}", dir.display(), e));
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == "__pycache__" || name.ends_with(".pyc") || name.ends_with(".pyo") {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                collect(root, &path, out);
            } else if path.is_file() {
                out.push(path.strip_prefix(root).unwrap().to_path_buf());
            }
        }
    }
    let mut files = Vec::new();
    collect(root, root, &mut files);
    let key = |p: &PathBuf| p.to_string_lossy().replace('\\', "/");
    files.sort_by_key(key);
    let mut hasher = Sha256::new();
    for rel in files {
        hasher.update(key(&rel).as_bytes());
        hasher.update([0]);
        hasher.update(std::fs::read(root.join(&rel)).unwrap());
        hasher.update([0xff]);
    }
    format!("{:x}", hasher.finalize())
}
