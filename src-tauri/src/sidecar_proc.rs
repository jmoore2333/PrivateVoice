//! Process and port helpers for the Python sidecar.
//!
//! Everything here is independent of Tauri so the decision logic (which port,
//! whose process, is it an orphan) can be unit-tested on any OS. Process
//! inspection uses the `sysinfo` crate instead of shelling out to `ps`, `kill`,
//! `wmic` or `taskkill`: WMIC is gone from current Windows 11, `ps`/`wmic`
//! output is locale- and encoding-dependent, and every console tool flashes a
//! window on Windows. The only remaining external tools are `lsof` (Unix) and
//! `netstat` (Windows) for "who listens on this port", and both are parsed in a
//! locale-independent way.

use std::collections::HashMap;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

/// The port the sidecar uses unless something else already holds it.
pub const DEFAULT_PORT: u16 = 8765;
/// Fallback ports, tried in order when 8765 is held by a foreign process.
/// The release CSP lists exactly 8765..=8770, so keep the two in step.
pub const FALLBACK_PORTS: std::ops::RangeInclusive<u16> = 8766..=8770;

/// Ports to try, in order: 8765, then 8766..=8770.
pub fn candidate_ports() -> impl Iterator<Item = u16> {
    std::iter::once(DEFAULT_PORT).chain(FALLBACK_PORTS)
}

/// A `Command` that never opens a console window on Windows.
///
/// Release builds use the GUI subsystem, so every console program started
/// without CREATE_NO_WINDOW flashes a black window (and can steal focus).
pub fn hidden_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Truncate to at most `max_chars` characters, never splitting a UTF-8
/// sequence. (The old byte-slicing version panicked on a multi-byte character
/// at the cut, which poisoned the sidecar mutex.)
pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    match s.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => format!("{}...", &s[..byte_idx]),
        None => s.to_string(),
    }
}

/// True when nothing is listening on 127.0.0.1:`port` right now.
///
/// This is only a hint: the port can be taken between this probe and the
/// sidecar's own bind. That race is closed later by checking that the process
/// actually listening is our child (see `listener_is_ours`) and by the sidecar
/// exiting (EADDRINUSE) if it cannot bind.
pub fn port_is_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

// ---------------------------------------------------------------------------
// Who is listening on a port
// ---------------------------------------------------------------------------

/// PIDs of processes LISTENING on TCP `port`.
///
/// `None` means the lookup tool could not be run at all (so the caller cannot
/// tell), `Some(vec![])` means it ran and found no listener.
#[cfg(not(windows))]
pub fn listener_pids(port: u16) -> Option<Vec<u32>> {
    // -sTCP:LISTEN: only listening sockets, so a client merely *connected* to
    // the port (or an outbound connection to some host's :8765) is not
    // mistaken for its owner. -n/-P: no DNS or service-name lookups.
    let out = hidden_command("lsof")
        .args(["-nP", "-t", &format!("-iTCP:{}", port), "-sTCP:LISTEN"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    // lsof exits 1 when nothing matches; that is a valid "no listener" answer.
    Some(parse_lsof_pids(&String::from_utf8_lossy(&out.stdout)))
}

#[cfg(windows)]
pub fn listener_pids(port: u16) -> Option<Vec<u32>> {
    let out = hidden_command("netstat")
        .args(["-ano", "-p", "TCP"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(parse_netstat_listeners(
        &String::from_utf8_lossy(&out.stdout),
        port,
    ))
}

/// Parse `lsof -t` output: one PID per line.
#[cfg_attr(windows, allow(dead_code))]
pub fn parse_lsof_pids(text: &str) -> Vec<u32> {
    let mut pids: Vec<u32> = text
        .lines()
        .filter_map(|l| l.trim().parse::<u32>().ok())
        .collect();
    pids.sort_unstable();
    pids.dedup();
    pids
}

/// Parse `netstat -ano` output for sockets listening on `port`.
///
/// Locale-independent: the State column is translated on localized Windows
/// (LISTENING, ABHÖREN, ÉCOUTE, ...), so a listening row is recognised by its
/// shape instead: protocol TCP, local address ending in `:<port>`, and a
/// wildcard foreign address (`0.0.0.0:0` / `[::]:0`), which only listening
/// sockets have.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse_netstat_listeners(text: &str, port: u16) -> Vec<u32> {
    let suffix = format!(":{}", port);
    let mut pids: Vec<u32> = text
        .lines()
        .filter_map(|line| {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 5 || !cols[0].eq_ignore_ascii_case("TCP") {
                return None;
            }
            let local = cols[1];
            let foreign = cols[2];
            if !local.ends_with(&suffix) {
                return None;
            }
            if foreign != "0.0.0.0:0" && foreign != "[::]:0" {
                return None;
            }
            cols.last()?.parse::<u32>().ok()
        })
        .collect();
    pids.sort_unstable();
    pids.dedup();
    pids
}

// ---------------------------------------------------------------------------
// Process snapshots
// ---------------------------------------------------------------------------

/// What we need to know about a process to decide whether it is ours.
#[derive(Clone, Debug, Default)]
pub struct ProcInfo {
    pub pid: u32,
    pub parent: Option<u32>,
    /// Seconds since the epoch. Used to detect PID reuse: a "parent" that
    /// started after its child is a different process that reused the PID.
    pub start_time: u64,
    pub exe: Option<PathBuf>,
    pub cmd: Vec<String>,
    pub cwd: Option<PathBuf>,
}

/// Snapshot every process with its command line, executable and cwd.
pub fn snapshot_processes() -> HashMap<u32, ProcInfo> {
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_cmd(UpdateKind::Always)
            .with_exe(UpdateKind::Always)
            .with_cwd(UpdateKind::Always),
    );
    sys.processes()
        .iter()
        .map(|(pid, p)| {
            let pid = pid.as_u32();
            (
                pid,
                ProcInfo {
                    pid,
                    parent: p.parent().map(|pp| pp.as_u32()),
                    start_time: p.start_time(),
                    exe: p.exe().map(Path::to_path_buf),
                    cmd: p
                        .cmd()
                        .iter()
                        .map(|a| a.to_string_lossy().into_owned())
                        .collect(),
                    cwd: p.cwd().map(Path::to_path_buf),
                },
            )
        })
        .collect()
}

/// Normalise a path for prefix comparison: forward slashes, no trailing
/// slash, and lower-case (APFS and NTFS are case-insensitive by default, and a
/// case-sensitive compare there could be dodged by changing case).
fn norm(p: &str) -> String {
    let mut s = p.replace('\\', "/").to_lowercase();
    while s.ends_with('/') && s.len() > 1 {
        s.pop();
    }
    s
}

/// True when `path` is `base` or inside it.
pub fn path_is_under(path: &str, base: &str) -> bool {
    let (p, b) = (norm(path), norm(base));
    if b.is_empty() {
        return false;
    }
    p == b || p.starts_with(&format!("{}/", b))
}

/// True when any of `bases` contains `path`.
fn under_any(path: &str, bases: &[String]) -> bool {
    bases.iter().any(|b| path_is_under(path, b))
}

/// True when `info` is a PrivateVoice TTS sidecar that runs out of one of
/// `app_data_dirs`: the app's own data directories, raw and canonical. On
/// Windows that is both the roaming dir and the local one, because new
/// installs keep the runtime under `%LOCALAPPDATA%\<id>\python_env` while
/// older installs keep it under `%APPDATA%\<id>\python_env`.
///
/// Requires both:
/// - `tts_server.main` as an argument (`python -u -m tts_server.main`), and
/// - the executable, argv[0] or working directory inside our app data dir.
///
/// The executable alone is not enough to match on: on macOS it resolves the
/// venv symlink to the managed interpreter, and on Windows the listener is the
/// base interpreter started by the venv launcher. Both still live under the
/// runtime's `python_env` directory, which is what the second condition checks.
pub fn is_our_sidecar(info: &ProcInfo, app_data_dirs: &[String]) -> bool {
    let runs_server = info
        .cmd
        .iter()
        .any(|a| a == "tts_server.main" || a.ends_with("tts_server.main"));
    if !runs_server {
        return false;
    }
    let exe_in = info
        .exe
        .as_ref()
        .map(|e| under_any(&e.to_string_lossy(), app_data_dirs))
        .unwrap_or(false);
    let argv0_in = info
        .cmd
        .first()
        .map(|a| under_any(a, app_data_dirs))
        .unwrap_or(false);
    let cwd_in = info
        .cwd
        .as_ref()
        .map(|c| under_any(&c.to_string_lossy(), app_data_dirs))
        .unwrap_or(false);
    exe_in || argv0_in || cwd_in
}

/// What is holding a port.
#[derive(Debug, PartialEq, Eq)]
pub enum PortHolder {
    /// A PrivateVoice sidecar under our app data dir whose owning app is gone.
    OurOrphan,
    /// A PrivateVoice sidecar still owned by a running PrivateVoice instance.
    /// Never kill it: that would break the other window's engine.
    LiveSibling { owner_pid: u32 },
    /// Anything else. The string describes it for the error message.
    Foreign(String),
}

/// Decide what `pid` (a listener on our port) is.
///
/// `app_exe_stem` is the file stem of the running PrivateVoice executable
/// (`privatevoice` / `PrivateVoice`), compared case-insensitively so another
/// copy of the app (e.g. a dev build) still counts as a live owner.
pub fn classify_port_holder(
    pid: u32,
    procs: &HashMap<u32, ProcInfo>,
    app_data_dirs: &[String],
    app_exe_stem: &str,
) -> PortHolder {
    let Some(info) = procs.get(&pid) else {
        return PortHolder::Foreign(format!("PID {} (process details unavailable)", pid));
    };
    if !is_our_sidecar(info, app_data_dirs) {
        return PortHolder::Foreign(describe_process(info));
    }

    // Walk up past any interpreter layers that also live under app data (the
    // Windows venv launcher starts the real interpreter as a child), then look
    // at who owns that.
    let mut cur = info;
    for _ in 0..4 {
        let Some(parent_pid) = cur.parent else {
            return PortHolder::OurOrphan;
        };
        let Some(parent) = procs.get(&parent_pid) else {
            // Parent is gone (Windows does not reparent orphans).
            return PortHolder::OurOrphan;
        };
        if parent.start_time > cur.start_time {
            // The parent PID was reused by a newer, unrelated process.
            return PortHolder::OurOrphan;
        }
        let parent_exe = parent
            .exe
            .as_ref()
            .map(|e| e.to_string_lossy().into_owned())
            .unwrap_or_default();
        if !parent_exe.is_empty() && under_any(&parent_exe, app_data_dirs) {
            cur = parent;
            continue;
        }
        let parent_is_app = !parent_exe.is_empty()
            && file_stem_any_os(&parent_exe).eq_ignore_ascii_case(app_exe_stem);
        return if parent_is_app {
            PortHolder::LiveSibling {
                owner_pid: parent.pid,
            }
        } else {
            // Reparented to launchd/init/a subreaper, or anything else.
            PortHolder::OurOrphan
        };
    }
    PortHolder::OurOrphan
}

/// File name without extension, splitting on both `/` and `\\` so Windows
/// paths are handled the same on every OS (and in tests).
fn file_stem_any_os(path: &str) -> &str {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    match name.rfind('.') {
        Some(i) if i > 0 => &name[..i],
        _ => name,
    }
}

/// Short, char-boundary-safe description of a process for error messages.
pub fn describe_process(info: &ProcInfo) -> String {
    let what = if !info.cmd.is_empty() {
        info.cmd.join(" ")
    } else if let Some(exe) = &info.exe {
        exe.to_string_lossy().into_owned()
    } else {
        "unknown".to_string()
    };
    format!("PID {}: {}", info.pid, truncate_chars(&what, 120))
}

/// True when `pid` is `ancestor` or one of its descendants.
pub fn is_self_or_descendant(pid: u32, ancestor: u32, procs: &HashMap<u32, ProcInfo>) -> bool {
    let mut cur = pid;
    for _ in 0..16 {
        if cur == ancestor {
            return true;
        }
        let Some(info) = procs.get(&cur) else {
            return false;
        };
        match info.parent {
            Some(p) if p != cur => {
                // A parent that started after the child is a reused PID.
                if let Some(pi) = procs.get(&p) {
                    if pi.start_time > info.start_time {
                        return false;
                    }
                }
                cur = p;
            }
            _ => return false,
        }
    }
    false
}

/// Is the process listening on `port` our child `child_pid` (or one of its
/// descendants)?
///
/// - `Some(true)`: verified ours.
/// - `Some(false)`: someone else holds the port (or nobody does).
/// - `None`: cannot tell here (no lsof/netstat).
pub fn listener_is_ours(port: u16, child_pid: u32) -> Option<bool> {
    let pids = listener_pids(port)?;
    if pids.is_empty() {
        return Some(false);
    }
    let procs = snapshot_processes();
    Some(
        pids.iter()
            .any(|p| is_self_or_descendant(*p, child_pid, &procs)),
    )
}

// ---------------------------------------------------------------------------
// Killing
// ---------------------------------------------------------------------------

fn alive_with_start(sys: &mut System, pid: Pid, start_time: u64) -> bool {
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing(),
    );
    sys.process(pid)
        .map(|p| p.start_time() == start_time && p.status() != sysinfo::ProcessStatus::Zombie)
        .unwrap_or(false)
}

/// Ask `pid` to exit, wait up to `grace`, then kill it. Returns true when the
/// process is gone afterwards. No-op (true) if the PID is not running.
///
/// `expected_start_time` is the start time recorded when the process was
/// classified (e.g. as our orphan). If the PID now belongs to a process with a
/// different start time, the classified process already exited and the PID
/// was reused by something else: nothing is signalled and this returns true.
/// `None` skips that check (the caller has no earlier snapshot).
///
/// On Windows there is no SIGTERM, so this goes straight to TerminateProcess.
pub fn terminate_process(pid: u32, expected_start_time: Option<u64>, grace: Duration) -> bool {
    let spid = Pid::from_u32(pid);
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[spid]),
        true,
        ProcessRefreshKind::nothing(),
    );
    let Some(proc_) = sys.process(spid) else {
        return true;
    };
    let start_time = proc_.start_time();
    if expected_start_time.is_some_and(|expected| expected != start_time) {
        return true;
    }

    if proc_.kill_with(sysinfo::Signal::Term) == Some(true) {
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
            if !alive_with_start(&mut sys, spid, start_time) {
                return true;
            }
        }
    }

    if let Some(p) = sys.process(spid) {
        if p.start_time() == start_time {
            p.kill();
        }
    }
    let deadline = Instant::now() + Duration::from_millis(1000);
    while Instant::now() < deadline {
        if !alive_with_start(&mut sys, spid, start_time) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

/// PIDs of every descendant of `root`, deepest first, whose executable or
/// argv[0] lies under one of `dirs`.
pub fn descendants_under(root: u32, procs: &HashMap<u32, ProcInfo>, dirs: &[String]) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for info in procs.values() {
        if let Some(p) = info.parent {
            if p != info.pid {
                children.entry(p).or_default().push(info.pid);
            }
        }
    }
    let mut order = Vec::new();
    let mut stack = vec![root];
    let mut seen = std::collections::HashSet::new();
    while let Some(p) = stack.pop() {
        if let Some(kids) = children.get(&p) {
            for k in kids {
                if seen.insert(*k) {
                    order.push(*k);
                    stack.push(*k);
                }
            }
        }
    }
    order.reverse();
    order
        .into_iter()
        .filter(|pid| {
            let info = &procs[pid];
            let exe_in = info
                .exe
                .as_ref()
                .map(|e| under_any(&e.to_string_lossy(), dirs))
                .unwrap_or(false);
            let argv0_in = info
                .cmd
                .first()
                .map(|a| under_any(a, dirs))
                .unwrap_or(false);
            exe_in || argv0_in
        })
        .collect()
}

/// Kill every descendant of this process that runs a program from one of
/// `dirs` (the app data dirs, roaming and local, and the bundled resources:
/// the uv installer, the managed Python, the sidecar). WebView helper processes live elsewhere and
/// are left alone. Returns how many were killed.
pub fn kill_own_descendants_under(dirs: &[String]) -> usize {
    kill_descendants_of(std::process::id(), dirs)
}

/// Kill every descendant of `root` that runs a program from one of `dirs`.
/// Returns how many were killed.
pub fn kill_descendants_of(root: u32, dirs: &[String]) -> usize {
    if dirs.is_empty() {
        return 0;
    }
    let procs = snapshot_processes();
    let targets = descendants_under(root, &procs, dirs);
    if targets.is_empty() {
        return 0;
    }
    let mut sys = System::new();
    let pids: Vec<Pid> = targets.iter().map(|p| Pid::from_u32(*p)).collect();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::Some(&pids),
        true,
        ProcessRefreshKind::nothing(),
    );
    let mut n = 0;
    for pid in &targets {
        if let Some(p) = sys.process(Pid::from_u32(*pid)) {
            if procs.get(pid).map(|i| i.start_time) == Some(p.start_time()) && p.kill() {
                n += 1;
            }
        }
    }
    n
}

/// `dir_variants` for several directories, without duplicates. Used to build
/// the "programs that are ours" list from directories that may coincide (on
/// macOS and Linux the local and roaming app data dirs are the same).
pub fn dirs_variants<'a>(dirs: impl IntoIterator<Item = &'a Path>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for d in dirs {
        for v in dir_variants(d) {
            if !out.iter().any(|o| norm(o) == norm(&v)) {
                out.push(v);
            }
        }
    }
    out
}

/// String forms of `dir` for prefix matching: as given, and canonicalised
/// when it exists (e.g. resolving a symlinked home directory).
pub fn dir_variants(dir: &Path) -> Vec<String> {
    let mut v = vec![dir.to_string_lossy().into_owned()];
    if let Ok(c) = std::fs::canonicalize(dir) {
        let c = c.to_string_lossy().into_owned();
        // Windows canonicalize yields a \\?\ verbatim prefix.
        let c = c.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(c);
        if !v.contains(&c) {
            v.push(c);
        }
    }
    v
}

// ---------------------------------------------------------------------------
// Windows: tie the sidecar's lifetime to the app
// ---------------------------------------------------------------------------

/// Put `child` in a job object that kills its members when the app process
/// dies for any reason (crash, Task Manager, the installer's force-kill).
/// Processes the sidecar starts afterwards inherit the job.
///
/// The job handle is deliberately never closed: Windows closes it when this
/// process exits, and that close is what kills the sidecar.
#[cfg(windows)]
pub fn bind_child_to_app_lifetime(child: &std::process::Child) -> Result<(), String> {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    static JOB: OnceLock<Result<usize, String>> = OnceLock::new();
    let job = JOB
        .get_or_init(|| unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err("CreateJobObjectW failed".to_string());
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                return Err("SetInformationJobObject failed".to_string());
            }
            Ok(job as usize)
        })
        .clone()?;

    let ok = unsafe { AssignProcessToJobObject(job as _, child.as_raw_handle() as _) };
    if ok == 0 {
        return Err(format!(
            "AssignProcessToJobObject failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(pid: u32, parent: Option<u32>, start: u64, exe: &str, cmd: &[&str]) -> ProcInfo {
        ProcInfo {
            pid,
            parent,
            start_time: start,
            exe: if exe.is_empty() {
                None
            } else {
                Some(PathBuf::from(exe))
            },
            cmd: cmd.iter().map(|s| s.to_string()).collect(),
            cwd: None,
        }
    }

    fn map(v: Vec<ProcInfo>) -> HashMap<u32, ProcInfo> {
        v.into_iter().map(|i| (i.pid, i)).collect()
    }

    const MAC_DATA: &str = "/Users/ana/Library/Application Support/com.privatevoice.desktop";
    const WIN_DATA: &str = r"C:\Users\Jürgen\AppData\Roaming\com.privatevoice.desktop";

    #[test]
    fn ports_are_8765_then_8766_to_8770() {
        let v: Vec<u16> = candidate_ports().collect();
        assert_eq!(v, vec![8765, 8766, 8767, 8768, 8769, 8770]);
    }

    #[test]
    fn truncate_is_char_boundary_safe() {
        // 119 ASCII bytes then 'é' (2 bytes) straddling byte 120: the old
        // `&s[..120]` panicked here.
        let s = format!("{}é tail", "a".repeat(119));
        let t = truncate_chars(&s, 120);
        assert_eq!(t, format!("{}é...", "a".repeat(119)));
        assert_eq!(truncate_chars("short", 120), "short");
        assert_eq!(truncate_chars("日本語テキスト", 3), "日本語...");
        assert_eq!(truncate_chars("", 3), "");
    }

    #[test]
    fn lsof_output_parses() {
        assert_eq!(parse_lsof_pids("123\n456\n123\n"), vec![123, 456]);
        assert_eq!(parse_lsof_pids(""), Vec::<u32>::new());
        assert_eq!(parse_lsof_pids("garbage\n 77 \n"), vec![77]);
    }

    #[test]
    fn netstat_listeners_english() {
        let out = "\r\nActive Connections\r\n\r\n  Proto  Local Address          Foreign Address        State           PID\r\n  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1000\r\n  TCP    127.0.0.1:8765         0.0.0.0:0              LISTENING       4242\r\n  TCP    127.0.0.1:50000        127.0.0.1:8765         ESTABLISHED     5555\r\n  TCP    127.0.0.1:8765         127.0.0.1:50000        ESTABLISHED     4242\r\n  TCP    127.0.0.1:18765        0.0.0.0:0              LISTENING       9999\r\n";
        assert_eq!(parse_netstat_listeners(out, 8765), vec![4242]);
    }

    #[test]
    fn netstat_listeners_localized() {
        // German and French Windows translate the state column; the row shape
        // is what identifies a listener.
        let de = "  Proto  Lokale Adresse         Remoteadresse          Status           PID\n  TCP    127.0.0.1:8765         0.0.0.0:0              ABHÖREN         4242\n";
        let fr = "  Proto  Adresse locale         Adresse distante       État            PID\n  TCP    127.0.0.1:8765         0.0.0.0:0              ÉCOUTE          31\n  TCP    [::1]:8766             [::]:0                 ÉCOUTE          32\n";
        assert_eq!(parse_netstat_listeners(de, 8765), vec![4242]);
        assert_eq!(parse_netstat_listeners(fr, 8765), vec![31]);
        assert_eq!(parse_netstat_listeners(fr, 8766), vec![32]);
    }

    #[test]
    fn path_prefix_is_component_wise_and_case_insensitive() {
        assert!(path_is_under(
            &format!("{}/python_env/venv/bin/python", MAC_DATA),
            MAC_DATA
        ));
        assert!(path_is_under(MAC_DATA, MAC_DATA));
        assert!(path_is_under(
            &format!("{}/Python_Env/x", MAC_DATA.to_uppercase()),
            MAC_DATA
        ));
        // A sibling directory that merely shares the prefix is not inside.
        assert!(!path_is_under(
            &format!("{}-evil/python", MAC_DATA),
            MAC_DATA
        ));
        assert!(path_is_under(
            &format!(r"{}\python_env\python\cpython-3.11\python.exe", WIN_DATA),
            WIN_DATA
        ));
        assert!(!path_is_under("/usr/bin/python3", ""));
    }

    fn data() -> Vec<String> {
        vec![MAC_DATA.to_string()]
    }

    #[test]
    fn foreign_listener_is_foreign_and_described_safely() {
        let long_cmd = format!("python3 -m http.server 8765 {}é", "x".repeat(200));
        let procs = map(vec![p(500, Some(1), 10, "/usr/bin/python3", &[&long_cmd])]);
        match classify_port_holder(500, &procs, &data(), "privatevoice") {
            PortHolder::Foreign(desc) => {
                assert!(desc.starts_with("PID 500: python3 -m http.server"))
            }
            other => panic!("expected foreign, got {:?}", other),
        }
        // Unknown PID (e.g. another user's process we cannot inspect).
        assert!(matches!(
            classify_port_holder(9, &procs, &data(), "privatevoice"),
            PortHolder::Foreign(_)
        ));
    }

    #[test]
    fn a_tts_server_outside_our_app_data_is_foreign() {
        // Somebody else's checkout running the same module name.
        let procs = map(vec![p(
            600,
            Some(1),
            10,
            "/opt/other/python",
            &["/opt/other/python", "-u", "-m", "tts_server.main"],
        )]);
        assert!(matches!(
            classify_port_holder(600, &procs, &data(), "privatevoice"),
            PortHolder::Foreign(_)
        ));
    }

    #[test]
    fn reparented_sidecar_is_an_orphan() {
        let venv = format!("{}/python_env/venv/bin/python", MAC_DATA);
        let real = format!("{}/python_env/python/cpython-3.11/bin/python3.11", MAC_DATA);
        let procs = map(vec![
            p(1, None, 1, "/sbin/launchd", &["/sbin/launchd"]),
            p(
                700,
                Some(1),
                50,
                &real,
                &[&venv, "-u", "-m", "tts_server.main"],
            ),
        ]);
        assert_eq!(
            classify_port_holder(700, &procs, &data(), "privatevoice"),
            PortHolder::OurOrphan
        );
    }

    #[test]
    fn sidecar_of_a_running_app_is_a_live_sibling() {
        let venv = format!("{}/python_env/venv/bin/python", MAC_DATA);
        let procs = map(vec![
            p(
                100,
                Some(1),
                5,
                "/Applications/PrivateVoice.app/Contents/MacOS/privatevoice",
                &["/Applications/PrivateVoice.app/Contents/MacOS/privatevoice"],
            ),
            p(
                700,
                Some(100),
                50,
                &venv,
                &[&venv, "-u", "-m", "tts_server.main"],
            ),
        ]);
        assert_eq!(
            classify_port_holder(700, &procs, &data(), "privatevoice"),
            PortHolder::LiveSibling { owner_pid: 100 }
        );
    }

    #[test]
    fn windows_launcher_chain_is_walked() {
        let data = vec![WIN_DATA.to_string()];
        let launcher = format!(r"{}\python_env\venv\Scripts\python.exe", WIN_DATA);
        let base = format!(r"{}\python_env\python\cpython-3.11\python.exe", WIN_DATA);
        // App alive: launcher's parent is PrivateVoice.exe.
        let alive = map(vec![
            p(
                10,
                Some(4),
                5,
                r"C:\Program Files\PrivateVoice\PrivateVoice.exe",
                &[],
            ),
            p(
                20,
                Some(10),
                6,
                &launcher,
                &[&launcher, "-u", "-m", "tts_server.main"],
            ),
            p(
                30,
                Some(20),
                7,
                &base,
                &[&base, "-u", "-m", "tts_server.main"],
            ),
        ]);
        assert_eq!(
            classify_port_holder(30, &alive, &data, "privatevoice"),
            PortHolder::LiveSibling { owner_pid: 10 }
        );
        // App gone: Windows keeps the dead parent PID, which is not in the table.
        let orphan = map(vec![
            p(
                20,
                Some(10),
                6,
                &launcher,
                &[&launcher, "-u", "-m", "tts_server.main"],
            ),
            p(
                30,
                Some(20),
                7,
                &base,
                &[&base, "-u", "-m", "tts_server.main"],
            ),
        ]);
        assert_eq!(
            classify_port_holder(30, &orphan, &data, "privatevoice"),
            PortHolder::OurOrphan
        );
    }

    const WIN_LOCAL: &str = r"C:\Users\Jürgen\AppData\Local\com.privatevoice.desktop";

    /// New Windows installs keep the runtime under %LOCALAPPDATA%: the
    /// launcher, the real interpreter and the cwd all live there.
    fn local_appdata_chain(app_alive: bool) -> HashMap<u32, ProcInfo> {
        let env = format!(r"{}\python_env", WIN_LOCAL);
        let launcher = format!(r"{}\venv\Scripts\python.exe", env);
        let base = format!(
            r"{}\python\cpython-3.11.18-windows-x86_64-none\python.exe",
            env
        );
        let mut v = vec![
            ProcInfo {
                cwd: Some(PathBuf::from(&env)),
                ..p(20, Some(10), 6, &launcher, &[&launcher, "-u", "-m", "tts_server.main"])
            },
            ProcInfo {
                cwd: Some(PathBuf::from(&env)),
                ..p(30, Some(20), 7, &base, &[&base, "-u", "-m", "tts_server.main"])
            },
        ];
        if app_alive {
            v.push(p(
                10,
                Some(4),
                5,
                r"C:\Program Files\PrivateVoice\PrivateVoice.exe",
                &[],
            ));
        }
        map(v)
    }

    #[test]
    fn local_appdata_runtime_is_ours_when_the_local_dir_is_listed() {
        let dirs = vec![WIN_DATA.to_string(), WIN_LOCAL.to_string()];
        assert_eq!(
            classify_port_holder(30, &local_appdata_chain(false), &dirs, "privatevoice"),
            PortHolder::OurOrphan
        );
        // The walk goes interpreter -> launcher -> app.
        assert_eq!(
            classify_port_holder(30, &local_appdata_chain(true), &dirs, "privatevoice"),
            PortHolder::LiveSibling { owner_pid: 10 }
        );
        // Stop and quit cleanup reach both the launcher and the interpreter.
        let mut got = descendants_under(10, &local_appdata_chain(true), &dirs);
        got.sort_unstable();
        assert_eq!(got, vec![20, 30]);
    }

    #[test]
    fn local_appdata_runtime_is_missed_with_roaming_only() {
        // The 1.0.5 regression: with only %APPDATA% listed, an orphan under
        // %LOCALAPPDATA% looks foreign and is never reclaimed or stopped.
        let roaming_only = vec![WIN_DATA.to_string()];
        assert!(matches!(
            classify_port_holder(30, &local_appdata_chain(false), &roaming_only, "privatevoice"),
            PortHolder::Foreign(_)
        ));
        assert!(descendants_under(10, &local_appdata_chain(true), &roaming_only).is_empty());
    }

    #[test]
    fn dirs_variants_dedupes_coinciding_dirs() {
        // macOS/Linux: app_local_data_dir == app_data_dir.
        let a = Path::new(MAC_DATA);
        let got = dirs_variants([a, a, Path::new(&MAC_DATA.to_uppercase())]);
        assert_eq!(got, vec![MAC_DATA.to_string()]);
        let got = dirs_variants([Path::new(WIN_DATA), Path::new(WIN_LOCAL)]);
        assert_eq!(got, vec![WIN_DATA.to_string(), WIN_LOCAL.to_string()]);
    }

    #[test]
    fn reused_parent_pid_is_not_an_owner() {
        let venv = format!("{}/python_env/venv/bin/python", MAC_DATA);
        // PID 100 is now a NEW PrivateVoice that started after the orphan:
        // it cannot be the orphan's real parent.
        let procs = map(vec![
            p(
                100,
                Some(1),
                900,
                "/Applications/PrivateVoice.app/Contents/MacOS/privatevoice",
                &[],
            ),
            p(
                700,
                Some(100),
                50,
                &venv,
                &[&venv, "-u", "-m", "tts_server.main"],
            ),
        ]);
        assert_eq!(
            classify_port_holder(700, &procs, &data(), "privatevoice"),
            PortHolder::OurOrphan
        );
    }

    #[test]
    fn descendant_check() {
        let procs = map(vec![
            p(10, Some(1), 1, "/a", &[]),
            p(20, Some(10), 2, "/b", &[]),
            p(30, Some(20), 3, "/c", &[]),
            p(40, Some(1), 4, "/d", &[]),
        ]);
        assert!(is_self_or_descendant(30, 10, &procs));
        assert!(is_self_or_descendant(10, 10, &procs));
        assert!(!is_self_or_descendant(40, 10, &procs));
        assert!(!is_self_or_descendant(999, 10, &procs));
    }

    #[test]
    fn descendants_filter_by_directory() {
        let res = "/Applications/PrivateVoice.app/Contents/Resources";
        let dirs = vec![MAC_DATA.to_string(), res.to_string()];
        let procs = map(vec![
            p(
                10,
                Some(1),
                1,
                "/Applications/PrivateVoice.app/Contents/MacOS/privatevoice",
                &[],
            ),
            p(20, Some(10), 2, &format!("{}/uv", res), &[]),
            p(
                30,
                Some(20),
                3,
                &format!("{}/python_env/python/bin/python3.11", MAC_DATA),
                &[],
            ),
            p(40, Some(10), 4, "/System/Library/WebKit/WebContent", &[]),
        ]);
        let mut got = descendants_under(10, &procs, &dirs);
        got.sort_unstable();
        assert_eq!(got, vec![20, 30]);
    }

    #[test]
    fn hidden_command_builds() {
        // Smoke test: the helper must produce a usable Command on every OS.
        let out = hidden_command(if cfg!(windows) { "cmd" } else { "true" })
            .args(if cfg!(windows) {
                vec!["/C", "exit", "0"]
            } else {
                vec![]
            })
            .output();
        assert!(out.map(|o| o.status.success()).unwrap_or(false));
    }

    #[test]
    fn this_process_is_visible_to_the_snapshot() {
        let procs = snapshot_processes();
        let me = procs
            .get(&std::process::id())
            .expect("own process in snapshot");
        assert!(me.exe.is_some());
        assert!(is_self_or_descendant(
            std::process::id(),
            std::process::id(),
            &procs
        ));
    }

    #[test]
    fn listener_check_finds_a_real_listener_owned_by_this_process() {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(!port_is_free(port));
        if let Some(pids) = listener_pids(port) {
            assert!(pids.contains(&std::process::id()), "pids {:?}", pids);
            assert_eq!(listener_is_ours(port, std::process::id()), Some(true));
            // Not PID 1: on Linux every process descends from init, so use a
            // PID that cannot be an ancestor of this test.
            assert_eq!(listener_is_ours(port, u32::MAX), Some(false));
        }
        drop(l);
    }

    #[test]
    fn terminate_kills_a_real_child() {
        if cfg!(windows) {
            return;
        }
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        assert!(terminate_process(child.id(), None, Duration::from_millis(500)));
        let status = child.wait().unwrap();
        assert!(!status.success());
    }

    #[test]
    fn terminate_skips_a_process_whose_start_time_changed() {
        if cfg!(windows) {
            return;
        }
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let procs = snapshot_processes();
        let real_start = procs[&child.id()].start_time;
        // The classified process "was" one that started at another time: the
        // PID was reused, so nothing may be signalled.
        assert!(terminate_process(
            child.id(),
            Some(real_start.wrapping_add(1000)),
            Duration::from_millis(200)
        ));
        assert!(child.try_wait().unwrap().is_none(), "unrelated process was killed");
        // With the right start time it is terminated.
        assert!(terminate_process(child.id(), Some(real_start), Duration::from_millis(500)));
        assert!(!child.wait().unwrap().success());
    }
}
