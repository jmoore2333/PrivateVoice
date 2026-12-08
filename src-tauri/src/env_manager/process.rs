//! Child-process helpers shared by setup, validation and GPU detection.
//!
//! Every command the environment manager starts goes through
//! [`hidden_command`], so release builds on Windows never flash a console
//! window. Commands that run uv or the runtime's Python also go through
//! [`isolated_command`], which starts from an empty environment and passes
//! through only an allowlist, so a user's `UV_*`/`PIP_*` settings, uv.toml,
//! `PYTHONHOME`/`PYTHONPATH` or an AppImage's library paths cannot change
//! what gets installed or imported.

use std::ffi::{OsStr, OsString};
use std::io::{BufRead, BufReader, Read};
use std::process::Command;

/// Longest line passed on from a child's output; longer lines are cut.
pub const MAX_LINE_BYTES: usize = 8 * 1024;

/// Environment variables passed through to uv and the runtime Python.
/// Compared case-insensitively (Windows variable names are case-insensitive).
///
/// Proxy and CA-bundle variables stay so setup works behind corporate
/// proxies. GPU selection variables stay so the CUDA/ROCm check in setup sees
/// the same devices the server will. Nothing that steers uv's resolution
/// (UV_INDEX*, UV_*_URL, UV_INSECURE_HOST, UV_PYTHON_INSTALL_MIRROR, ...) or
/// Python's import system (PYTHONHOME, PYTHONPATH, ...) is passed.
const PASSTHROUGH_ENV: &[&str] = &[
    // Process basics.
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "TMP",
    "TEMP",
    // Windows essentials (networking and crypto need SYSTEMROOT).
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "COMMONPROGRAMFILES",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "USERNAME",
    "USERDOMAIN",
    "COMPUTERNAME",
    "OS",
    // Network.
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    // GPU device selection and runtime location.
    "CUDA_VISIBLE_DEVICES",
    "HIP_VISIBLE_DEVICES",
    "ROCR_VISIBLE_DEVICES",
    "HSA_OVERRIDE_GFX_VERSION",
    "ROCM_PATH",
];

/// A `Command` that never opens a console window on Windows.
pub fn hidden_command(program: impl AsRef<OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// A hidden `Command` with a cleared environment plus [`PASSTHROUGH_ENV`].
pub fn isolated_command(program: impl AsRef<OsStr>) -> Command {
    let mut cmd = hidden_command(program);
    cmd.env_clear();
    for (name, value) in passthrough_env(std::env::vars_os(), inside_appimage()) {
        cmd.env(name, value);
    }
    cmd
}

/// Filter an environment down to the allowlist.
///
/// `LD_LIBRARY_PATH` passes through only outside an AppImage: inside one it
/// points at the image's bundled libraries, which break uv and CPython, but
/// elsewhere some driver installs rely on it to locate libcuda.
pub fn passthrough_env(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
    in_appimage: bool,
) -> Vec<(OsString, OsString)> {
    vars.into_iter()
        .filter(|(name, _)| {
            let Some(name) = name.to_str() else {
                return false;
            };
            let upper = name.to_ascii_uppercase();
            PASSTHROUGH_ENV.contains(&upper.as_str())
                || (upper == "LD_LIBRARY_PATH" && !in_appimage)
        })
        .collect()
}

fn inside_appimage() -> bool {
    cfg!(target_os = "linux")
        && (std::env::var_os("APPIMAGE").is_some() || std::env::var_os("APPDIR").is_some())
}

/// Read a child's output line by line without ever giving up on bad bytes.
///
/// Each line is decoded as lossy UTF-8 (a Windows code-page byte becomes
/// U+FFFD instead of ending the stream), stripped of `\r\n`, and cut to
/// [`MAX_LINE_BYTES`]. Reading stops only at end of stream or on an I/O error.
pub fn for_each_line_lossy<R: Read>(reader: R, mut on_line: impl FnMut(String)) {
    let mut reader = BufReader::new(reader);
    let mut buf = Vec::with_capacity(256);
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                while matches!(buf.last(), Some(b'\n') | Some(b'\r')) {
                    buf.pop();
                }
                if buf.len() > MAX_LINE_BYTES {
                    buf.truncate(MAX_LINE_BYTES);
                }
                on_line(String::from_utf8_lossy(&buf).into_owned());
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs
            .iter()
            .map(|(k, v)| (OsString::from(k), OsString::from(v)))
            .collect()
    }

    fn names(vars: &[(OsString, OsString)]) -> Vec<String> {
        vars.iter()
            .map(|(k, _)| k.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn passthrough_drops_uv_pip_and_python_settings() {
        let kept = passthrough_env(
            env(&[
                ("PATH", "/usr/bin"),
                ("HOME", "/home/u"),
                ("UV_INDEX_URL", "https://mirror.invalid/simple"),
                ("UV_EXTRA_INDEX_URL", "https://x.invalid"),
                ("UV_INSECURE_HOST", "pypi.org"),
                ("UV_PYTHON_INSTALL_MIRROR", "https://x.invalid"),
                ("UV_NO_BINARY", "1"),
                ("UV_CONFIG_FILE", "/tmp/uv.toml"),
                ("PIP_INDEX_URL", "https://x.invalid"),
                ("PYTHONHOME", "/opt/py"),
                ("PYTHONPATH", "/opt/lib"),
                ("PYTHONSTARTUP", "/tmp/evil.py"),
                ("HF_TOKEN", "secret"),
                ("HTTPS_PROXY", "http://proxy:3128"),
                ("SSL_CERT_FILE", "/etc/ca.pem"),
                ("CUDA_VISIBLE_DEVICES", "0"),
            ]),
            false,
        );
        assert_eq!(
            names(&kept),
            vec![
                "PATH",
                "HOME",
                "HTTPS_PROXY",
                "SSL_CERT_FILE",
                "CUDA_VISIBLE_DEVICES"
            ]
        );
    }

    #[test]
    fn passthrough_is_case_insensitive_like_windows() {
        let kept = passthrough_env(
            env(&[
                ("Path", "C:\\Windows"),
                ("SystemRoot", "C:\\Windows"),
                ("https_proxy", "http://p"),
            ]),
            false,
        );
        assert_eq!(names(&kept), vec!["Path", "SystemRoot", "https_proxy"]);
    }

    #[test]
    fn ld_library_path_is_dropped_only_inside_an_appimage() {
        let vars = env(&[("LD_LIBRARY_PATH", "/tmp/.mount_x/usr/lib")]);
        assert_eq!(passthrough_env(vars.clone(), false).len(), 1);
        assert!(passthrough_env(vars, true).is_empty());
    }

    #[test]
    fn lossy_reader_survives_invalid_utf8_and_crlf() {
        // 0xFC is 'ü' in cp1252 and invalid as UTF-8. lines() would stop here.
        let input: &[u8] = b"first\r\nGr\xFC\xDFe aus M\xFCnchen\nlast line without newline";
        let mut lines = Vec::new();
        for_each_line_lossy(input, |l| lines.push(l));
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0], "first");
        assert!(lines[1].starts_with("Gr\u{FFFD}"));
        assert_eq!(lines[2], "last line without newline");
    }

    #[test]
    fn lossy_reader_caps_line_length() {
        let long = vec![b'x'; MAX_LINE_BYTES * 3];
        let mut lines = Vec::new();
        for_each_line_lossy(&long[..], |l| lines.push(l));
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].len(), MAX_LINE_BYTES);
    }

    #[test]
    fn isolated_command_starts_from_an_allowlisted_env() {
        let cmd = isolated_command("uv");
        let explicit: Vec<String> = cmd
            .get_envs()
            .filter(|(_, v)| v.is_some())
            .map(|(k, _)| k.to_string_lossy().to_ascii_uppercase())
            .collect();
        for name in &explicit {
            assert!(
                PASSTHROUGH_ENV.contains(&name.as_str()) || name == "LD_LIBRARY_PATH",
                "{} leaked into the isolated environment",
                name
            );
        }
    }
}
