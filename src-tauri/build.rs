use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

fn main() {
    for path in [
        "../python/uv.lock",
        "../python/pyproject.toml",
        "../python/tts_server",
        "../scripts/uv-version.txt",
        "../scripts/uv-checksums.txt",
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
    // The pin compiled into the app (setup.rs include_str!s uv-version.txt)
    // must be the uv that is bundled, or the marker and Settings report a
    // version the bundle does not contain.
    let uv_version_file = project_root.join("scripts").join("uv-version.txt");
    let uv_version = std::fs::read_to_string(&uv_version_file)
        .unwrap_or_else(|e| panic!("Failed to read {}: {}", uv_version_file.display(), e))
        .trim()
        .to_string();
    if !uv_stamp
        .iter()
        .any(|(k, v)| k == "version" && *v == uv_version)
    {
        panic!(
            "The staged uv is not version {} (scripts/uv-version.txt). {}",
            uv_version, restage
        );
    }
    let checksums_file = project_root.join("scripts").join("uv-checksums.txt");
    let checksums = std::fs::read_to_string(&checksums_file)
        .unwrap_or_else(|e| panic!("Failed to read {}: {}", checksums_file.display(), e));
    let archive = uv_archive_name(&target);
    let expected_archive_sha = archive_checksum(&checksums, &archive).unwrap_or_else(|| {
        panic!(
            "{} has no SHA-256 for {}.",
            checksums_file.display(),
            archive
        )
    });
    if !uv_stamp
        .iter()
        .any(|(k, v)| k == "archive_sha256" && v.eq_ignore_ascii_case(&expected_archive_sha))
    {
        panic!(
            "The staged uv was not downloaded from the archive listed in scripts/uv-checksums.txt \
             for {}. {}",
            archive, restage
        );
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
    let differences = tree_differences(&tree_hashes(&source), &tree_hashes(&staged));
    if !differences.is_empty() {
        panic!(
            "src-tauri/resources/tts_server differs from python/tts_server (bytecode and \
             dotfiles ignored): {}. {} If a listed file is not tracked by git (e.g. a *.log), \
             delete it or git add it.",
            differences.join(", "),
            restage
        );
    }
}

/// Paths that differ between two `tree_hashes` results, at most 10, each
/// marked with why: only in the source, only in the staged copy, or changed.
fn tree_differences(
    source: &BTreeMap<String, String>,
    staged: &BTreeMap<String, String>,
) -> Vec<String> {
    let mut out = Vec::new();
    for (path, hash) in source {
        match staged.get(path) {
            None => out.push(format!("{} (not staged)", path)),
            Some(h) if h != hash => out.push(format!("{} (changed)", path)),
            Some(_) => {}
        }
    }
    for path in staged.keys() {
        if !source.contains_key(path) {
            out.push(format!("{} (only in the staged copy)", path));
        }
    }
    if out.len() > 10 {
        let more = out.len() - 10;
        out.truncate(10);
        out.push(format!("and {} more", more));
    }
    out
}

/// The official uv release archive for `target`, as scripts/download-uv.sh
/// names it.
fn uv_archive_name(target: &str) -> String {
    if target.contains("windows") {
        format!("uv-{}.zip", target)
    } else {
        format!("uv-{}.tar.gz", target)
    }
}

/// The SHA-256 listed for `archive` in uv-checksums.txt (`<sha>  <file>`, or
/// `<sha> *<file>`; `#` lines are comments), lower-cased.
fn archive_checksum(checksums: &str, archive: &str) -> Option<String> {
    checksums
        .lines()
        .map(str::trim)
        .filter(|l| !l.starts_with('#'))
        .find_map(|l| {
            let mut cols = l.split_whitespace();
            let sha = cols.next()?;
            let file = cols.next()?;
            (file == archive || file.strip_prefix('*') == Some(archive))
                .then(|| sha.to_ascii_lowercase())
        })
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

/// Whether a file or directory name is left out of the source comparison:
/// `__pycache__`, compiled bytecode, and dotfiles (`.DS_Store`, editor swap
/// files such as `.main.py.swp`). The stage scripts never stage bytecode, and
/// Finder or an editor can drop dotfiles into the source tree at any time.
fn skipped_name(name: &str) -> bool {
    name == "__pycache__" || name.ends_with(".pyc") || name.ends_with(".pyo") || name.starts_with('.')
}

/// SHA-256 of every file in a source tree, keyed by its relative path with
/// forward slashes. Skips what `skipped_name` skips.
fn tree_hashes(root: &Path) -> BTreeMap<String, String> {
    fn collect(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
        let entries = std::fs::read_dir(dir)
            .unwrap_or_else(|e| panic!("Failed to read {}: {}", dir.display(), e));
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if skipped_name(&name) {
                continue;
            }
            let path = entry.path();
            if path.is_dir() {
                collect(root, &path, out);
            } else if path.is_file() {
                let rel = path
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                out.insert(rel, file_sha256(&path));
            }
        }
    }
    let mut out = BTreeMap::new();
    collect(root, root, &mut out);
    out
}
