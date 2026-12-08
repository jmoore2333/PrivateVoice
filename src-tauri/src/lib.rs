mod env_manager;
mod sidecar_proc;

// The MCP bridge runs arbitrary JavaScript in the main webview for anyone who
// can reach its WebSocket, with no authentication. It is a developer test
// hook and must never be compiled into a build that could be shipped.
#[cfg(all(feature = "mcp-bridge", not(debug_assertions)))]
compile_error!(
    "the mcp-bridge feature is debug-only: build it with `pnpm tauri build --debug --features mcp-bridge` or `pnpm tauri dev --features mcp-bridge`"
);

use rand::{distributions::Alphanumeric, Rng};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

const MAX_LOG_ENTRIES: usize = 500;
/// Longest sidecar log line kept; the rest of an over-long line is read as
/// the next line, so a runaway print cannot grow memory without bound.
const MAX_LOG_LINE_BYTES: usize = 8 * 1024;
/// How often the monitor checks whether the sidecar is still running.
const MONITOR_INTERVAL: Duration = Duration::from_millis(300);

#[derive(Clone, serde::Serialize)]
struct LogEntry {
    level: String,
    message: String,
    timestamp: String,
}

#[derive(Clone, serde::Serialize)]
struct StartupEvent {
    phase: String,
    message: String,
    progress: u8,
}

/// Payload of the `sidecar-exited` event (contract C3).
#[derive(Clone, serde::Serialize)]
struct SidecarExitedEvent {
    /// Process exit code; `null` when it was killed by a signal.
    code: Option<i32>,
    /// True when it exited before its listener was verified (i.e. before the
    /// server ever became reachable).
    during_startup: bool,
    /// Why the shell stopped the engine itself, when it did (for example a
    /// listener that is not ours). Absent for a plain crash.
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

/// Payload of the `sidecar-ready` event: the sidecar's listener is verified to
/// be our own child process on this port.
#[derive(Clone, serde::Serialize)]
struct SidecarReadyEvent {
    port: u16,
}

/// The running sidecar. The mutex around this is only ever held for short,
/// non-blocking sections (never across setup, port reclaim, kill/wait or
/// sleeps), so the window-close and app-exit handlers on the main thread can
/// always take it promptly.
struct SidecarState {
    child: Option<Child>,
    /// Held for the child's lifetime. Closing it (on stop, or when this
    /// process dies for any reason) gives the sidecar EOF on stdin, which it
    /// can use as a parent-death signal (TTS_PARENT_LIFELINE=1).
    stdin: Option<ChildStdin>,
    /// Bumped whenever a child is stored or taken, so monitor and reader
    /// threads belonging to an older child stand down.
    generation: u64,
    /// The listener was verified to be this child.
    ready: bool,
}

/// Lock-free flags shared by commands and lifecycle handlers.
struct SidecarControl {
    /// A start_tts_server call is in progress (setup can take many minutes).
    starting: AtomicBool,
    /// The app is closing: do not spawn anything new.
    shutting_down: AtomicBool,
    /// The port the sidecar was started on (contract C2).
    port: AtomicU16,
}

struct TtsServerAuthState {
    access_token: String,
}

struct LogBuffer {
    entries: VecDeque<LogEntry>,
}

impl LogBuffer {
    fn new() -> Self {
        Self {
            entries: VecDeque::with_capacity(MAX_LOG_ENTRIES),
        }
    }

    fn add(&mut self, entry: LogEntry) {
        if self.entries.len() >= MAX_LOG_ENTRIES {
            self.entries.pop_front();
        }
        self.entries.push_back(entry);
    }

    fn get_recent(&self, count: usize) -> Vec<LogEntry> {
        self.entries
            .iter()
            .rev()
            .take(count)
            .rev()
            .cloned()
            .collect()
    }
}

impl Drop for SidecarState {
    fn drop(&mut self) {
        self.stdin = None;
        if let Some(ref mut child) = self.child {
            let _ = child.kill();
            let _ = child.try_wait();
        }
    }
}

/// Classify a sidecar log line into a severity level.
///
/// stderr is NOT a severity signal. Python's `transformers` and `uvicorn` both
/// write ordinary warnings and startup banners there, and issue #13 showed a
/// Debug console full of red rows that were really benign `transformers`
/// output. So stderr is classified by content like stdout; only its *default*
/// differs (WARNING rather than INFO) so unrecognised stderr stays visible
/// without reading as failure.
fn classify_log_line(line: &str, is_stderr: bool) -> String {
    // Explicit level tokens win on either stream. Uppercase-only, and bounded
    // by a non-alphanumeric neighbour, so "errorless" is not an error.
    if contains_token(line, "CRITICAL")
        || contains_token(line, "ERROR")
        || line.starts_with("Traceback")
        || is_python_exception_line(line)
    {
        return "ERROR".to_string();
    }
    if contains_token(line, "WARNING") || contains_token(line, "WARN") {
        return "WARNING".to_string();
    }
    if contains_token(line, "DEBUG") {
        return "DEBUG".to_string();
    }
    if contains_token(line, "INFO") {
        return "INFO".to_string();
    }

    if is_stderr {
        "WARNING".to_string()
    } else {
        "INFO".to_string()
    }
}

/// True for the final line of a Python traceback, e.g. `ValueError: boom`.
///
/// Only the `Traceback (most recent call last):` header is recognisable by
/// prefix; the line that actually names the failure carries no level token, so
/// without this a crash would render as a warning while its header rendered
/// red. Deliberately strict: the line must START with an `*Error`/`*Exception`
/// identifier followed by a colon, so prose merely mentioning an error, a URL,
/// or a Windows path is unaffected.
fn is_python_exception_line(line: &str) -> bool {
    let Some((head, _)) = line.split_once(':') else {
        return false;
    };
    if head.is_empty() || head.len() > 64 {
        return false;
    }
    // Allow dotted paths such as `requests.exceptions.HTTPError`.
    if !head
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
    {
        return false;
    }
    let name = head.rsplit('.').next().unwrap_or(head);
    name.ends_with("Error") || name.ends_with("Exception")
}

/// True when `token` appears in `line` as a standalone word.
fn contains_token(line: &str, token: &str) -> bool {
    let bytes = line.as_bytes();
    let mut from = 0usize;
    while let Some(rel) = line[from..].find(token) {
        let start = from + rel;
        let end = start + token.len();
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let after_ok = end >= bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        from = start + 1;
    }
    false
}

fn get_timestamp() -> String {
    chrono::Local::now()
        .format("%Y-%m-%dT%H:%M:%S%.3f")
        .to_string()
}

fn generate_access_token() -> String {
    rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(48)
        .map(char::from)
        .collect()
}


fn log_line(app: &tauri::AppHandle, level: &str, message: String) {
    println!("[sidecar] {}", message);
    let entry = LogEntry {
        level: level.to_string(),
        message,
        timestamp: get_timestamp(),
    };
    let _ = app.emit("sidecar-log", entry.clone());
    if let Some(buffer) = app.try_state::<Mutex<LogBuffer>>() {
        if let Ok(mut buf) = buffer.lock() {
            buf.add(entry);
        }
    }
}

fn emit_startup(app: &tauri::AppHandle, phase: &str, message: impl Into<String>, progress: u8) {
    let _ = app.emit(
        "sidecar-startup",
        StartupEvent {
            phase: phase.to_string(),
            message: message.into(),
            progress,
        },
    );
}

/// Environment variables removed from both sidecar spawns (contract C1).
///
/// HF_TOKEN & co. would otherwise authenticate every Hub request with the
/// user's personal token, tying their PrivateVoice use to their account.
/// HF_ENDPOINT could redirect model downloads; PYTHONHOME breaks the managed
/// interpreter.
const SIDECAR_ENV_REMOVE: &[&str] = &[
    "HF_TOKEN",
    "HUGGING_FACE_HUB_TOKEN",
    "HF_TOKEN_PATH",
    "HF_ENDPOINT",
    "PYTHONHOME",
];

/// Environment set on both sidecar spawns (contract C1). The Python side sets
/// the telemetry opt-outs itself as well; this is defence in depth and covers
/// libraries that read them before tts_server's own code runs.
fn sidecar_env(
    port: u16,
    access_token: &str,
    hf_home: &Path,
    hf_hub_cache: &Path,
) -> Vec<(&'static str, String)> {
    vec![
        ("PYTHONUNBUFFERED", "1".into()),
        // Pipe-backed stdio otherwise uses the ANSI code page on Windows, and
        // the first non-cp1252 character in a log line raises inside logging.
        ("PYTHONIOENCODING", "utf-8".into()),
        ("TTS_SERVER_PORT", port.to_string()),
        ("TTS_HOST", "127.0.0.1".into()),
        ("TTS_SERVER_HOST", "127.0.0.1".into()),
        ("TTS_ACCESS_TOKEN", access_token.into()),
        // Keep all Hugging Face artifacts inside app-managed storage.
        ("HF_HOME", hf_home.to_string_lossy().into_owned()),
        ("HF_HUB_CACHE", hf_hub_cache.to_string_lossy().into_owned()),
        ("TRANSFORMERS_CACHE", hf_hub_cache.to_string_lossy().into_owned()),
        // No telemetry, no implicit credentials.
        ("ORT_DISABLE_TELEMETRY", "1".into()),
        ("HF_HUB_DISABLE_TELEMETRY", "1".into()),
        ("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1".into()),
        ("DO_NOT_TRACK", "1".into()),
        ("DISABLE_SAFETENSORS_CONVERSION", "true".into()),
        ("GRADIO_ANALYTICS_ENABLED", "False".into()),
        // stdin is a pipe this process keeps open for the child's lifetime.
        // EOF on it means PrivateVoice is gone (crash, force quit).
        ("TTS_PARENT_LIFELINE", "1".into()),
    ]
}

fn apply_sidecar_env(
    cmd: &mut Command,
    port: u16,
    access_token: &str,
    hf_home: &Path,
    hf_hub_cache: &Path,
) {
    for key in SIDECAR_ENV_REMOVE {
        cmd.env_remove(key);
    }
    for (key, value) in sidecar_env(port, access_token, hf_home, hf_hub_cache) {
        cmd.env(key, value);
    }
}

fn lock_state(state: &Mutex<SidecarState>) -> MutexGuard<'_, SidecarState> {
    // A panic elsewhere must not leave the sidecar unkillable.
    state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Detach the current child (if any) from state. Its monitor and readers see
/// the generation change and stop treating it as live, so a deliberate stop is
/// never reported as a crash.
fn take_child(app: &tauri::AppHandle) -> Option<(Child, Option<ChildStdin>)> {
    let state = app.state::<Mutex<SidecarState>>();
    let mut guard = lock_state(&state);
    guard.generation += 1;
    guard.ready = false;
    let stdin = guard.stdin.take();
    guard.child.take().map(|c| (c, stdin))
}

/// Our data directories, where the managed Python, the venv and the sidecar
/// run from: the app data dir, the local app data dir and the runtime dir
/// itself.
///
/// On Windows new installs keep the runtime under `%LOCALAPPDATA%` and older
/// ones under `%APPDATA%` (see `env_manager::paths::python_env_dir`). Both are
/// always listed, so an orphan from either location is recognised even if the
/// runtime has since moved. On macOS and Linux the two coincide.
fn our_data_dirs(app: &tauri::AppHandle) -> Vec<String> {
    program_dirs(app, false)
}

/// Directories whose programs belong to us: our data dirs (managed Python,
/// venv, sidecar) and the bundled resources (uv).
fn owned_program_dirs(app: &tauri::AppHandle) -> Vec<String> {
    program_dirs(app, true)
}

fn program_dirs(app: &tauri::AppHandle, include_resources: bool) -> Vec<String> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(d) = app.path().app_data_dir() {
        dirs.push(d);
    }
    if let Ok(d) = app.path().app_local_data_dir() {
        dirs.push(d);
    }
    if let Ok(d) = env_manager::paths::python_env_dir(app) {
        dirs.push(d);
    }
    if include_resources {
        if let Ok(d) = app.path().resource_dir() {
            dirs.push(d);
        }
    }
    sidecar_proc::dirs_variants(dirs.iter().map(PathBuf::as_path))
}

/// Kill a detached child and reap it, waiting at most ~2 s.
fn stop_child(app: &tauri::AppHandle, mut child: Child, stdin: Option<ChildStdin>) {
    let pid = child.id();
    drop(stdin);
    // On Windows the venv's python.exe is a launcher whose child is the real
    // interpreter; take down anything of ours underneath it first.
    sidecar_proc::kill_descendants_of(pid, &owned_program_dirs(app));
    let _ = child.kill();
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => break,
            Ok(None) if Instant::now() >= deadline => {
                println!("[sidecar] PID {} did not exit within 2 s of kill", pid);
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(20)),
        }
    }
}

/// Stop everything we started, without blocking on anything that can be held
/// for long. Safe to call more than once and from the main thread.
fn shutdown_sidecar(app: &tauri::AppHandle) {
    if let Some(control) = app.try_state::<SidecarControl>() {
        control.shutting_down.store(true, Ordering::SeqCst);
    }
    if app.try_state::<Mutex<SidecarState>>().is_some() {
        if let Some((child, stdin)) = take_child(app) {
            stop_child(app, child, stdin);
        }
    }
    // First-run setup runs uv and the managed Python as child processes of
    // this app; they are not tracked in SidecarState. Kill whatever of ours is
    // still running so a quit during setup leaves nothing behind.
    let killed = sidecar_proc::kill_own_descendants_under(&owned_program_dirs(app));
    if killed > 0 {
        println!("[sidecar] Stopped {} setup/engine process(es) on exit", killed);
    }
}

/// Pick the port for a new sidecar (contract C2).
///
/// 8765 first. A port held by our own orphaned sidecar (a previous run that
/// crashed or was force-quit) is reclaimed. A port held by anything else,
/// including another running PrivateVoice, is skipped for the next one in
/// 8766..=8770.
fn select_port(app: &tauri::AppHandle) -> Result<u16, String> {
    // Not the resource dir: a sidecar never runs from there, and listing it
    // would only widen what reclaim may kill.
    let app_data_dirs = our_data_dirs(app);
    let exe_stem = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "privatevoice".to_string());

    let mut procs = None;
    let mut busy = Vec::new();
    for port in sidecar_proc::candidate_ports() {
        if sidecar_proc::port_is_free(port) {
            return Ok(port);
        }
        let Some(pids) = sidecar_proc::listener_pids(port) else {
            busy.push(format!("{} (owner unknown)", port));
            continue;
        };
        if pids.is_empty() {
            // Not listening but not bindable either (e.g. just released).
            thread::sleep(Duration::from_millis(200));
            if sidecar_proc::port_is_free(port) {
                return Ok(port);
            }
            busy.push(format!("{} (unavailable)", port));
            continue;
        }
        let procs = procs.get_or_insert_with(sidecar_proc::snapshot_processes);
        let holders: Vec<(u32, sidecar_proc::PortHolder)> = pids
            .iter()
            .map(|pid| {
                (
                    *pid,
                    sidecar_proc::classify_port_holder(*pid, procs, &app_data_dirs, &exe_stem),
                )
            })
            .collect();

        if !app_data_dirs.is_empty()
            && holders
                .iter()
                .all(|(_, h)| *h == sidecar_proc::PortHolder::OurOrphan)
        {
            for (pid, _) in &holders {
                log_line(
                    app,
                    "WARNING",
                    format!("Reclaiming port {} from orphaned engine PID {}", port, pid),
                );
                // The snapshot's start time: if the orphan has exited since
                // and its PID was reused, the new process is left alone.
                let start_time = procs.get(pid).map(|i| i.start_time);
                sidecar_proc::terminate_process(*pid, start_time, Duration::from_secs(2));
            }
            thread::sleep(Duration::from_millis(300));
            if sidecar_proc::port_is_free(port) {
                return Ok(port);
            }
            busy.push(format!("{} (orphaned engine would not exit)", port));
            continue;
        }

        let who: Vec<String> = holders
            .into_iter()
            .map(|(pid, h)| match h {
                sidecar_proc::PortHolder::OurOrphan => format!("PID {}: orphaned engine", pid),
                sidecar_proc::PortHolder::LiveSibling { owner_pid } => format!(
                    "PID {}: engine of another running PrivateVoice (PID {})",
                    pid, owner_pid
                ),
                sidecar_proc::PortHolder::Foreign(desc) => desc,
            })
            .collect();
        log_line(
            app,
            "WARNING",
            format!("Port {} is in use ({}); trying the next port", port, who.join("; ")),
        );
        busy.push(format!("{} ({})", port, who.join("; ")));
    }
    Err(format!(
        "Could not find a free port for the speech engine. Ports 8765-8770 are all in use: {}. \
         Close the program using them and retry.",
        busy.join(" | ")
    ))
}

/// Read one sidecar output stream line by line until EOF.
///
/// Bytes, not `lines()`: a non-UTF-8 byte (e.g. cp1252 from a Windows pipe)
/// made the old reader stop for good. Invalid sequences become U+FFFD and the
/// reader carries on.
fn spawn_reader<S: Read + Send + 'static>(
    app: &tauri::AppHandle,
    stream: S,
    is_stderr: bool,
    generation: u64,
) {
    let app = app.clone();
    thread::spawn(move || {
        let mut reader = BufReader::new(stream);
        let mut buf = Vec::with_capacity(256);
        loop {
            buf.clear();
            match reader
                .by_ref()
                .take(MAX_LOG_LINE_BYTES as u64)
                .read_until(b'\n', &mut buf)
            {
                Ok(0) => break,
                Ok(_) => {
                    while matches!(buf.last(), Some(b'\n') | Some(b'\r')) {
                        buf.pop();
                    }
                    let line = String::from_utf8_lossy(&buf);
                    process_sidecar_line(&app, &line, is_stderr, generation);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });
}

/// Watch the child and report an unexpected exit (contract C3).
fn spawn_monitor(app: &tauri::AppHandle, generation: u64) {
    let app = app.clone();
    thread::spawn(move || loop {
        thread::sleep(MONITOR_INTERVAL);
        let state = app.state::<Mutex<SidecarState>>();
        let mut guard = lock_state(&state);
        if guard.generation != generation {
            return; // stopped or replaced on purpose
        }
        let Some(child) = guard.child.as_mut() else {
            return;
        };
        let status = match child.try_wait() {
            Ok(None) => continue,
            Ok(Some(status)) => status,
            Err(e) => {
                drop(guard);
                println!("[sidecar] cannot poll the engine process: {}", e);
                continue;
            }
        };
        let during_startup = !guard.ready;
        guard.child = None;
        guard.stdin = None;
        guard.ready = false;
        guard.generation += 1;
        drop(guard);

        if app.state::<SidecarControl>().shutting_down.load(Ordering::SeqCst) {
            return;
        }
        log_line(
            &app,
            "ERROR",
            format!(
                "The speech engine exited unexpectedly ({}{})",
                match status.code() {
                    Some(c) => format!("exit code {}", c),
                    None => "terminated by a signal".to_string(),
                },
                if during_startup { ", during startup" } else { "" }
            ),
        );
        let _ = app.emit(
            "sidecar-exited",
            SidecarExitedEvent {
                code: status.code(),
                during_startup,
                message: None,
            },
        );
        return;
    });
}

/// `sidecar-exited` payload for an engine the shell stopped itself because the
/// port's listener was not ours. It never became reachable, so it counts as
/// during startup; there is no exit code to report.
fn safety_stop_event(message: String) -> SidecarExitedEvent {
    SidecarExitedEvent {
        code: None,
        during_startup: true,
        message: Some(message),
    }
}

/// The sidecar says it is listening. Before telling the UI, check that the
/// process actually holding the port is our child (contract C2): another local
/// program could have taken the port between our probe and the server's bind.
fn on_server_listening(app: &tauri::AppHandle, generation: u64) {
    let app = app.clone();
    thread::spawn(move || {
        let port = app.state::<SidecarControl>().port.load(Ordering::SeqCst);
        let pid = {
            let state = app.state::<Mutex<SidecarState>>();
            let guard = lock_state(&state);
            if guard.generation != generation || guard.ready {
                return;
            }
            match guard.child.as_ref() {
                Some(c) => c.id(),
                None => return,
            }
        };

        // The listen line is printed right after bind; allow a moment for the
        // socket table to show it.
        let mut verdict = None;
        for _ in 0..5 {
            verdict = sidecar_proc::listener_is_ours(port, pid);
            if verdict != Some(false) {
                break;
            }
            thread::sleep(Duration::from_millis(200));
        }

        match verdict {
            Some(true) => {}
            None => log_line(
                &app,
                "WARNING",
                format!(
                    "Could not verify which process listens on port {} (lsof/netstat unavailable)",
                    port
                ),
            ),
            Some(false) => {
                let msg = format!(
                    "Another program is answering on port {}, not PrivateVoice's speech engine. \
                     The engine was stopped for safety. Close the other program and retry.",
                    port
                );
                log_line(&app, "ERROR", msg.clone());
                let taken = {
                    let state = app.state::<Mutex<SidecarState>>();
                    let mut guard = lock_state(&state);
                    if guard.generation == generation {
                        guard.generation += 1;
                        guard.ready = false;
                        let stdin = guard.stdin.take();
                        guard.child.take().map(|c| (c, stdin))
                    } else {
                        None
                    }
                };
                let stopped_here = taken.is_some();
                if let Some((child, stdin)) = taken {
                    stop_child(&app, child, stdin);
                }
                emit_startup(&app, "error", msg.clone(), 0);
                // The monitor sees the generation change and stays silent, and
                // the UI ignores startup phases once it has started (e.g. on a
                // Restart). Report the stop as an engine exit so the UI stops
                // polling and offers Restart in either phase.
                if stopped_here
                    && !app.state::<SidecarControl>().shutting_down.load(Ordering::SeqCst)
                {
                    let _ = app.emit("sidecar-exited", safety_stop_event(msg));
                }
                return;
            }
        }

        {
            let state = app.state::<Mutex<SidecarState>>();
            let mut guard = lock_state(&state);
            if guard.generation != generation {
                return;
            }
            guard.ready = true;
        }
        emit_startup(&app, "checking-models", "Server ready, checking models...", 20);
        let _ = app.emit("sidecar-ready", SidecarReadyEvent { port });
    });
}

/// Handle one line of sidecar output: emit it as a log event, buffer it, and
/// detect startup phases. Uvicorn prints its banner on stderr, so the
/// listening check runs for both streams; the other phases come from stdout.
fn process_sidecar_line(app: &tauri::AppHandle, line: &str, is_stderr: bool, generation: u64) {
    let entry = LogEntry {
        level: classify_log_line(line, is_stderr),
        message: line.to_string(),
        timestamp: get_timestamp(),
    };

    let _ = app.emit("sidecar-log", entry.clone());

    if let Some(buffer) = app.try_state::<Mutex<LogBuffer>>() {
        if let Ok(mut buf) = buffer.lock() {
            buf.add(entry);
        }
    }

    // "Uvicorn running on ..." is printed right after the socket is bound
    // ("Application startup complete" comes before the bind, so it is not a
    // listening signal).
    if line.contains("Uvicorn running") {
        on_server_listening(app, generation);
        return;
    }
    if is_stderr {
        return;
    }

    // Detect startup phases from server output
    if line.contains("Starting TTS server") {
        emit_startup(app, "starting-server", "TTS server starting...", 10);
    } else if line.contains("Downloading") || line.contains("downloading") {
        emit_startup(app, "downloading", "Downloading model files...", 40);
    } else if line.contains("Loading model") || line.contains("loading-model") {
        emit_startup(app, "loading-model", "Loading model into memory...", 70);
    } else if line.contains("Model loaded successfully") {
        emit_startup(app, "ready", "Model loaded and ready", 100);
    }
}

/// Clears `SidecarControl::starting` when start_tts_server returns, however it
/// returns.
struct StartingGuard<'a>(&'a AtomicBool);

impl Drop for StartingGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
async fn start_tts_server(app: tauri::AppHandle) -> Result<String, String> {
    // Setup and port reclaim block for a long time; keep them off the async
    // runtime and never under the SidecarState lock.
    tauri::async_runtime::spawn_blocking(move || start_tts_server_blocking(app))
        .await
        .map_err(|e| format!("Speech engine start task failed: {}", e))?
}

fn start_tts_server_blocking(app: tauri::AppHandle) -> Result<String, String> {
    let control = app.state::<SidecarControl>();
    if control.shutting_down.load(Ordering::SeqCst) {
        return Err("PrivateVoice is shutting down".to_string());
    }
    if control.starting.swap(true, Ordering::SeqCst) {
        return Err("The speech engine is already starting".to_string());
    }
    let _starting = StartingGuard(&control.starting);

    // Stop only the child process we own.
    if let Some((child, stdin)) = take_child(&app) {
        stop_child(&app, child, stdin);
    }

    // Keep all Hugging Face artifacts inside app-managed storage.
    let hf_home = env_manager::paths::huggingface_home_dir(&app)?;
    let hf_hub_cache = env_manager::paths::huggingface_hub_cache_dir(&app)?;
    std::fs::create_dir_all(&hf_hub_cache)
        .map_err(|e| format!("Failed to create Hugging Face cache directory: {}", e))?;

    emit_startup(&app, "initializing", "Starting Python environment...", 0);

    let access_token = app.state::<TtsServerAuthState>().access_token.clone();

    // Development mode: run Python directly from local venv (all platforms)
    #[cfg(debug_assertions)]
    let mut cmd = {
        let python_dir = app
            .path()
            .resource_dir()
            .map_err(|e| format!("Failed to get resource dir: {}", e))?
            .parent()
            .ok_or("No parent dir")?
            .parent()
            .ok_or("No grandparent dir")?
            .parent()
            .ok_or("No great-grandparent dir")?
            .join("python");

        println!("Dev mode: Python dir: {:?}", python_dir);

        // Use the virtual environment's Python (platform-aware path)
        let venv_python = if cfg!(target_os = "windows") {
            python_dir.join(".venv").join("Scripts").join("python.exe")
        } else {
            python_dir.join(".venv").join("bin").join("python")
        };
        let system_python = if cfg!(target_os = "windows") {
            "python"
        } else {
            "python3"
        };
        let python_cmd = if venv_python.exists() {
            println!("Using venv Python: {:?}", venv_python);
            venv_python.to_string_lossy().to_string()
        } else {
            println!("Warning: venv not found, using system {}", system_python);
            system_python.to_string()
        };

        let mut cmd = Command::new(&python_cmd);
        cmd.args(["-u", "-m", "tts_server.main"]) // -u for unbuffered output
            .current_dir(&python_dir)
            .env("TTS_SERVER_DEV", "true");
        cmd
    };

    // Release mode: unified deferred dependency installer for ALL platforms
    #[cfg(not(debug_assertions))]
    let mut cmd = {
        // Step 1: Validate or set up the Python environment
        let _ = app.emit(
            "sidecar-startup",
            StartupEvent {
                phase: "setup-detecting-hardware".to_string(),
                message: "Detecting hardware...".to_string(),
                progress: 1,
            },
        );

        // Install, update or repair the runtime as needed. Only a first
        // install or an explicit repair re-detects the GPU; an update that
        // changed only the server source just copies it. Downloaded models
        // are never deleted here.
        match env_manager::setup::ensure_environment(&app)? {
            env_manager::setup::Outcome::AlreadyReady => println!("Environment ready"),
            outcome => println!("Environment prepared: {:?}", outcome),
        }

        // Step 2: Spawn the TTS server from the venv
        let venv_python = env_manager::paths::venv_python(&app)?;
        let env_dir = env_manager::paths::python_env_dir(&app)?;

        println!("Release mode: spawning TTS server from {:?}", venv_python);

        if !venv_python.exists() {
            return Err(format!(
                "Python interpreter not found at {:?}. Environment setup may have failed.",
                venv_python
            ));
        }

        let mut cmd = Command::new(&venv_python);
        cmd.args(["-u", "-m", "tts_server.main"])
            .current_dir(&env_dir)
            .env("PYTHONPATH", env_dir.to_string_lossy().to_string());

        // Remove AppImage-injected env vars that break Python/uv on Linux.
        #[cfg(target_os = "linux")]
        {
            cmd.env_remove("PYTHONDONTWRITEBYTECODE");
            if std::env::var_os("APPIMAGE").is_some()
                || std::env::var_os("APPDIR").is_some()
            {
                cmd.env_remove("LD_LIBRARY_PATH");
                cmd.env_remove("GI_TYPELIB_PATH");
            }
        }
        cmd
    };

    // Setup can take minutes; the user may have quit meanwhile.
    if control.shutting_down.load(Ordering::SeqCst) {
        return Err("PrivateVoice is shutting down".to_string());
    }

    // Probe the port only now, right before the spawn: first-run setup can
    // take many minutes, and a port found free before it may be taken by the
    // time the engine binds. Orphan reclaim still happens before the bind.
    let port = select_port(&app)?;
    control.port.store(port, Ordering::SeqCst);

    apply_sidecar_env(&mut cmd, port, &access_token, &hf_home, &hf_hub_cache);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    // Suppress console window on Windows
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(sidecar_proc::CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn TTS server: {}", e))?;

    // Windows has no parent-death signal: tie the sidecar to this process so
    // a crash or force-kill of PrivateVoice takes it down too.
    #[cfg(target_os = "windows")]
    if let Err(e) = sidecar_proc::bind_child_to_app_lifetime(&child) {
        log_line(&app, "WARNING", format!("Could not tie the engine to the app's lifetime: {}", e));
    }

    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let generation = {
        let state = app.state::<Mutex<SidecarState>>();
        let mut guard = lock_state(&state);
        guard.generation += 1;
        guard.ready = false;
        guard.child = Some(child);
        guard.stdin = stdin;
        guard.generation
    };

    // A quit that raced the spawn: the exit handler may already have run.
    if control.shutting_down.load(Ordering::SeqCst) {
        if let Some((child, stdin)) = take_child(&app) {
            stop_child(&app, child, stdin);
        }
        return Err("PrivateVoice is shutting down".to_string());
    }

    if let Some(out) = stdout {
        spawn_reader(&app, out, false, generation);
    }
    if let Some(err) = stderr {
        spawn_reader(&app, err, true, generation);
    }
    spawn_monitor(&app, generation);

    emit_startup(
        &app,
        "starting-server",
        "Python server spawned, waiting for startup...",
        5,
    );

    Ok("Server started".to_string())
}

#[tauri::command]
async fn stop_tts_server(app: tauri::AppHandle) -> Result<String, String> {
    match take_child(&app) {
        Some((child, stdin)) => {
            let app2 = app.clone();
            tauri::async_runtime::spawn_blocking(move || stop_child(&app2, child, stdin))
                .await
                .map_err(|e| format!("Failed to stop server: {}", e))?;
            Ok("Server stopped".to_string())
        }
        None => Ok("Server not running".to_string()),
    }
}

#[tauri::command]
fn get_server_status(state: tauri::State<'_, Mutex<SidecarState>>) -> Result<bool, String> {
    let mut guard = lock_state(&state);
    let running = match guard.child.as_mut() {
        Some(child) => matches!(child.try_wait(), Ok(None)),
        None => false,
    };
    Ok(running)
}

/// The port the sidecar listens on (contract C2). 8765 until a server has
/// been started on another port.
#[tauri::command]
fn get_tts_port(control: tauri::State<'_, SidecarControl>) -> u16 {
    control.port.load(Ordering::SeqCst)
}

/// True once the sidecar's listener has been verified to be our own child
/// (the `sidecar-ready` event has been emitted for the current process).
#[tauri::command]
fn is_tts_server_verified(state: tauri::State<'_, Mutex<SidecarState>>) -> bool {
    let guard = lock_state(&state);
    guard.child.is_some() && guard.ready
}

#[tauri::command]
fn get_tts_access_token(
    auth_state: tauri::State<'_, TtsServerAuthState>,
) -> Result<String, String> {
    Ok(auth_state.access_token.clone())
}

#[tauri::command]
fn get_sidecar_logs(
    state: tauri::State<'_, Mutex<LogBuffer>>,
    count: Option<usize>,
) -> Result<Vec<LogEntry>, String> {
    let buffer = state.lock().map_err(|e| e.to_string())?;
    Ok(buffer.get_recent(count.unwrap_or(100)))
}

/// Get the current environment status (for frontend settings panel).
/// Async and on a blocking worker: it walks python_env to size it, which can
/// take seconds and must not freeze the UI.
#[tauri::command]
async fn get_environment_status(
    app: tauri::AppHandle,
) -> Result<env_manager::validate::EnvironmentStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        env_manager::validate::get_environment_status(&app)
    })
    .await
    .map_err(|e| format!("Environment status check failed: {}", e))?
}

/// Request a repair of the Python runtime. It runs on the next server start
/// (Retry or relaunch): `delete_venv` = full rebuild (also re-downloads the
/// managed Python and packages). Downloaded models and the library are kept.
#[tauri::command]
async fn repair_environment(
    app: tauri::AppHandle,
    delete_venv: Option<bool>,
) -> Result<String, String> {
    env_manager::validate::repair_environment(&app, delete_venv.unwrap_or(false))?;
    Ok("Environment marked for repair. Restart the app to re-run setup.".to_string())
}

/// Reset a cached WebView2 microphone decision (Windows only).
/// Called from the UI when the user is stuck with a denied microphone. Only
/// the microphone entry is touched; camera decisions are left as they are.
/// Returns true if something was cleared and a restart is needed.
#[tauri::command]
fn reset_mic_permissions() -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        use std::path::PathBuf;

        let local_app_data =
            std::env::var("LOCALAPPDATA").map_err(|_| "Could not find LOCALAPPDATA")?;
        let prefs_path = PathBuf::from(&local_app_data)
            .join("com.privatevoice.desktop")
            .join("EBWebView")
            .join("Default")
            .join("Preferences");

        if !prefs_path.exists() {
            return Ok(false); // No Preferences file = nothing to clear
        }

        let contents = std::fs::read_to_string(&prefs_path)
            .map_err(|e| format!("Failed to read Preferences: {}", e))?;

        let mut prefs: serde_json::Value = serde_json::from_str(&contents)
            .map_err(|e| format!("Failed to parse Preferences: {}", e))?;

        let mut modified = false;
        if let Some(profile) = prefs.get_mut("profile") {
            if let Some(content_settings) = profile.get_mut("content_settings") {
                if let Some(exceptions) = content_settings.get_mut("exceptions") {
                    if let Some(obj) = exceptions.as_object_mut() {
                        if obj.remove("media_stream_mic").is_some() {
                            modified = true;
                        }
                    }
                }
            }
        }

        if modified {
            let json_str = serde_json::to_string(&prefs)
                .map_err(|e| format!("Failed to serialize Preferences: {}", e))?;
            std::fs::write(&prefs_path, json_str)
                .map_err(|e| format!("Failed to write Preferences: {}", e))?;
        }

        Ok(modified)
    }

    #[cfg(not(target_os = "windows"))]
    {
        Ok(false) // No-op on non-Windows
    }
}

/// Detect the current GPU target (for frontend display).
#[tauri::command]
fn detect_gpu() -> Result<String, String> {
    let gpu = env_manager::gpu::detect_gpu();
    serde_json::to_string(&serde_json::json!({
        "target": gpu.id(),
        "display": gpu.display_name(),
    }))
    .map_err(|e| e.to_string())
}


/// Auto-grant microphone access in WebView2 on Windows.
///
/// Desktop apps should not require a second browser-level permission prompt
/// after the user installed the app; voice cloning records with
/// `getUserMedia({ audio: true })`. Only the microphone is granted. The app
/// never uses the camera, so camera requests (and every other permission) keep
/// WebView2's default behaviour.
#[cfg(target_os = "windows")]
fn setup_webview2_permissions(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(|webview| {
        unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::*;
            use webview2_com::PermissionRequestedEventHandler;

            let core = match webview.controller().CoreWebView2() {
                Ok(core) => core,
                Err(e) => {
                    println!("WebView2: no core webview for permission handler: {:?}", e);
                    return;
                }
            };

            let mut token: i64 = 0;
            let _ = core.add_PermissionRequested(
                &PermissionRequestedEventHandler::create(Box::new(move |_webview, args| {
                    if let Some(args) = args {
                        let mut kind = COREWEBVIEW2_PERMISSION_KIND_UNKNOWN_PERMISSION;
                        let _ = args.PermissionKind(&mut kind);

                        if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                            let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                            println!("WebView2: auto-granted microphone permission");
                        }
                        // Everything else, camera included: default behaviour.
                    }
                    Ok(())
                })),
                &mut token,
            );
        }
    });
}

/// Configure Linux WebKit microphone behavior for Tauri.
///
/// WebKitGTK requires media stream support to be enabled, and user-media requests
/// come through the `permission-request` signal. Only audio-only requests are
/// approved; anything that asks for a video device is left to the default
/// (denied) handling.
#[cfg(target_os = "linux")]
fn setup_webkit_permissions(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(|webview| {
        use webkit2gtk::glib::object::Cast;
        use webkit2gtk::{
            PermissionRequestExt, SettingsExt, UserMediaPermissionRequestExt, WebViewExt,
        };

        let inner = webview.inner();

        if let Some(settings) = inner.settings() {
            settings.set_enable_media_stream(true);
        }

        inner.connect_permission_request(|_, request| {
            if let Some(media) =
                request.dynamic_cast_ref::<webkit2gtk::UserMediaPermissionRequest>()
            {
                if media.is_for_audio_device() && !media.is_for_video_device() {
                    request.allow();
                    println!("WebKitGTK: auto-granted microphone permission");
                    return true;
                }
            }
            false
        });
    });
}

/// The bundle identifier, as in tauri.conf.json (a test keeps them in step).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const BUNDLE_IDENTIFIER: &str = "com.privatevoice.desktop";

/// Where tauri-plugin-single-instance 2.4 puts its lock socket on macOS:
/// `/tmp/<identifier with . and - as _>_si.sock`. /tmp is shared by every
/// account on the Mac.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn single_instance_socket_path(identifier: &str) -> PathBuf {
    PathBuf::from(format!("/tmp/{}_si.sock", identifier.replace(['.', '-'], "_")))
}

/// True when something at `path` belongs to another account.
///
/// The plugin connects to that socket and, if anything accepts, exits this
/// launch silently. Another account (a second user's running PrivateVoice
/// under fast user switching, or a hostile local user) could therefore stop
/// this user's app from opening.
#[cfg(unix)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn path_owned_by_other_user(path: &Path, my_uid: u32) -> bool {
    use std::os::unix::fs::MetadataExt;
    std::fs::symlink_metadata(path)
        .map(|m| m.uid() != my_uid)
        .unwrap_or(false)
}

/// Whether to register the single-instance plugin. On macOS it is skipped
/// (with a warning) when its fixed /tmp socket belongs to another account, so
/// this launch opens normally instead of exiting; a second PrivateVoice of
/// this user then just gets the next free engine port. Windows and Linux use
/// per-user locks, so the plugin is always used there.
fn single_instance_lock_usable() -> bool {
    #[cfg(target_os = "macos")]
    {
        let socket = single_instance_socket_path(BUNDLE_IDENTIFIER);
        // SAFETY: getuid has no preconditions and cannot fail.
        let uid = unsafe { libc::getuid() };
        if path_owned_by_other_user(&socket, uid) {
            eprintln!(
                "WARNING: {} belongs to another user; single-instance check disabled for this launch",
                socket.display()
            );
            return false;
        }
    }
    true
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let access_token = generate_access_token();

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();
    // Must be registered first. A second launch hands its arguments to the
    // running instance and exits, instead of starting a second engine (and
    // reclaiming the first instance's port out from under it).
    if single_instance_lock_usable() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }));
    }
    builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init());

    // MCP bridge for AI-driven testing: debug builds only (a release build with
    // the feature fails to compile, see the top of this file), loopback only.
    // It still has no authentication, so never use such a build day to day.
    #[cfg(all(feature = "mcp-bridge", debug_assertions))]
    {
        eprintln!(
            "WARNING: mcp-bridge enabled. An unauthenticated WebSocket on 127.0.0.1:9223 \
             can run JavaScript in this app. Test builds only."
        );
        builder = builder.plugin(tauri_plugin_mcp_bridge::init_with_config(
            tauri_plugin_mcp_bridge::Config::localhost_only(),
        ));
    }

    let app = builder
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                // Set window icon explicitly so the taskbar always shows the correct icon
                // (Windows caches the old icon from previous installs)
                let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))
                    .expect("failed to load app icon");
                let _ = window.set_icon(icon);

                // Auto-grant microphone permission on Windows
                #[cfg(target_os = "windows")]
                setup_webview2_permissions(&window);

                // Enable and auto-approve microphone requests on Linux WebKitGTK.
                #[cfg(target_os = "linux")]
                setup_webkit_permissions(&window);
            }
            Ok(())
        })
        .manage(Mutex::new(SidecarState {
            child: None,
            stdin: None,
            generation: 0,
            ready: false,
        }))
        .manage(SidecarControl {
            starting: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            port: AtomicU16::new(sidecar_proc::DEFAULT_PORT),
        })
        .manage(Mutex::new(LogBuffer::new()))
        .manage(TtsServerAuthState { access_token })
        .invoke_handler(tauri::generate_handler![
            start_tts_server,
            stop_tts_server,
            get_server_status,
            get_tts_port,
            is_tts_server_verified,
            get_tts_access_token,
            get_sidecar_logs,
            get_environment_status,
            repair_environment,
            detect_gpu,
            reset_mic_permissions
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                // Stop the server when the window is closed. Never blocks on
                // first-run setup: setup does not hold the state lock, and the
                // uv/python processes it started are killed here too.
                shutdown_sidecar(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        // Cmd+Q, the app menu's Quit, Dock Quit, logout and closing the last
        // window all end here; CloseRequested alone missed the macOS quit
        // paths and left the engine running with its model in memory.
        tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
            shutdown_sidecar(app_handle);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{
        apply_sidecar_env, classify_log_line, safety_stop_event, sidecar_env, SidecarExitedEvent,
        SIDECAR_ENV_REMOVE,
    };
    use std::collections::HashMap;
    use std::ffi::OsStr;
    use std::path::Path;

    #[test]
    fn single_instance_socket_matches_the_plugin_and_config() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], super::BUNDLE_IDENTIFIER);
        assert_eq!(
            super::single_instance_socket_path(super::BUNDLE_IDENTIFIER),
            Path::new("/tmp/com_privatevoice_desktop_si.sock")
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_socket_path_of_another_user_is_detected() {
        use std::os::unix::fs::MetadataExt;
        let dir = std::env::temp_dir().join(format!("pv-si-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("x.sock");
        std::fs::write(&f, b"").unwrap();
        let mine = std::fs::metadata(&f).unwrap().uid();
        assert!(!super::path_owned_by_other_user(&f, mine));
        assert!(super::path_owned_by_other_user(&f, mine.wrapping_add(1)));
        // Nothing there: the plugin may create its own socket.
        assert!(!super::path_owned_by_other_user(&dir.join("missing"), mine));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn crash_event_payload_is_unchanged() {
        // Contract C3: { code, during_startup }, nothing else for a crash.
        let v = serde_json::to_value(SidecarExitedEvent {
            code: Some(137),
            during_startup: false,
            message: None,
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({ "code": 137, "during_startup": false }));
    }

    #[test]
    fn safety_stop_is_reported_as_an_exit_with_its_reason() {
        let v = serde_json::to_value(safety_stop_event("port 8765 is not ours".into())).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "code": null,
                "during_startup": true,
                "message": "port 8765 is not ours"
            })
        );
    }

    #[test]
    fn stderr_warnings_are_not_errors() {
        // The exact line from issue #13's screenshot, emitted once per generated item.
        let line = "Setting `pad_token_id` to `eos_token_id`:2150 for open-end generation.";
        assert_eq!(classify_log_line(line, true), "WARNING");
    }

    #[test]
    fn stderr_defaults_to_warning_not_error() {
        assert_eq!(classify_log_line("some unremarkable stderr chatter", true), "WARNING");
    }

    #[test]
    fn stderr_real_errors_are_still_errors() {
        assert_eq!(classify_log_line("ERROR: model failed to load", true), "ERROR");
        assert_eq!(classify_log_line("Traceback (most recent call last):", true), "ERROR");
    }

    #[test]
    fn uvicorn_startup_on_stderr_is_info() {
        assert_eq!(
            classify_log_line("INFO:     Uvicorn running on http://127.0.0.1:8765", true),
            "INFO"
        );
        assert_eq!(classify_log_line("INFO:     Application startup complete.", true), "INFO");
    }

    #[test]
    fn stdout_still_defaults_to_info() {
        assert_eq!(classify_log_line("Model loaded successfully on mps", false), "INFO");
    }

    #[test]
    fn explicit_levels_win_on_both_streams() {
        assert_eq!(classify_log_line("[10:40:20] WARNING - low memory", false), "WARNING");
        assert_eq!(classify_log_line("[10:40:20] ERROR - boom", false), "ERROR");
        assert_eq!(classify_log_line("[10:40:20] DEBUG - noisy", false), "DEBUG");
    }

    #[test]
    fn substring_matches_do_not_false_positive() {
        // "error" inside a longer word must not promote the line to ERROR.
        assert_eq!(
            classify_log_line("[10:40:20] INFO - errorless run completed", false),
            "INFO"
        );
        // "ERRORS" is a different word and must not match the ERROR token.
        assert_eq!(classify_log_line("ERRORS everywhere", true), "WARNING");
    }

    #[test]
    fn python_exception_lines_are_errors() {
        // A traceback's last line carries the actual failure and has no level
        // token. Without this, only the "Traceback" header would be red and the
        // exception itself would render as a warning.
        assert_eq!(classify_log_line("ValueError: Unknown speaker: 3f2a-uuid", true), "ERROR");
        assert_eq!(classify_log_line("RuntimeError: Model not loaded", true), "ERROR");
        assert_eq!(classify_log_line("requests.exceptions.HTTPError: 503", true), "ERROR");
        assert_eq!(
            classify_log_line("  File \"main.py\", line 42, in generate_batch", true),
            "WARNING"
        );
    }

    #[test]
    fn prose_and_paths_are_not_promoted_to_errors() {
        // is_python_exception_line must not fire on ordinary colon-bearing text.
        assert_eq!(classify_log_line("Note: an error may occur later", true), "WARNING");
        assert_eq!(classify_log_line("https://huggingface.co/Qwen", true), "WARNING");
        assert_eq!(classify_log_line("C:\\Users\\x\\model.safetensors loaded", true), "WARNING");
    }

    #[test]
    fn multibyte_lines_do_not_panic() {
        // contains_token indexes bytes around a match; a non-ASCII neighbour
        // must not cause a slice on a non-char-boundary.
        assert_eq!(classify_log_line("日本語ERROR", true), "ERROR");
        assert_eq!(classify_log_line("émoji ERROR here", true), "ERROR");
        assert_eq!(classify_log_line("🎉 INFO 🎉", false), "INFO");
        assert_eq!(classify_log_line("", true), "WARNING");
    }

    /// Contract C1: what both sidecar spawns must set and remove.
    #[test]
    fn sidecar_env_meets_contract_c1() {
        let env: HashMap<&str, String> = sidecar_env(
            8767,
            "tok",
            Path::new("/data/hf"),
            Path::new("/data/hf/hub"),
        )
        .into_iter()
        .collect();
        for (k, v) in [
            ("ORT_DISABLE_TELEMETRY", "1"),
            ("HF_HUB_DISABLE_TELEMETRY", "1"),
            ("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1"),
            ("DO_NOT_TRACK", "1"),
            ("DISABLE_SAFETENSORS_CONVERSION", "true"),
            ("TTS_HOST", "127.0.0.1"),
            ("PYTHONUNBUFFERED", "1"),
            ("TTS_ACCESS_TOKEN", "tok"),
            ("TTS_SERVER_PORT", "8767"),
            ("HF_HOME", "/data/hf"),
            ("HF_HUB_CACHE", "/data/hf/hub"),
            ("TRANSFORMERS_CACHE", "/data/hf/hub"),
        ] {
            assert_eq!(env.get(k).map(String::as_str), Some(v), "{}", k);
        }
        for k in ["HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HF_ENDPOINT", "PYTHONHOME"] {
            assert!(SIDECAR_ENV_REMOVE.contains(&k), "{} must be removed", k);
            assert!(!env.contains_key(k), "{} must not be set", k);
        }
    }

    #[test]
    fn apply_sidecar_env_removes_inherited_credentials() {
        let mut cmd = std::process::Command::new("python");
        cmd.env("HF_TOKEN", "hf_secret");
        apply_sidecar_env(&mut cmd, 8765, "tok", Path::new("/h"), Path::new("/h/hub"));
        let envs: HashMap<&OsStr, Option<&OsStr>> = cmd.get_envs().collect();
        // A later env() would re-add it; env_remove after it must win.
        assert_eq!(envs.get(OsStr::new("HF_TOKEN")), Some(&None));
        assert_eq!(envs.get(OsStr::new("HUGGING_FACE_HUB_TOKEN")), Some(&None));
        assert_eq!(envs.get(OsStr::new("HF_ENDPOINT")), Some(&None));
        assert_eq!(envs.get(OsStr::new("PYTHONHOME")), Some(&None));
        assert_eq!(
            envs.get(OsStr::new("ORT_DISABLE_TELEMETRY")),
            Some(&Some(OsStr::new("1")))
        );
    }

    #[test]
    fn sidecar_env_is_applied_to_a_real_child() {
        // End to end through the OS: the child really sees the values.
        if cfg!(windows) {
            return;
        }
        let mut cmd = std::process::Command::new("/usr/bin/env");
        std::env::set_var("HUGGING_FACE_HUB_TOKEN", "hf_inherited");
        apply_sidecar_env(&mut cmd, 8765, "tok", Path::new("/h"), Path::new("/h/hub"));
        let out = cmd.output().expect("run env");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.lines().any(|l| l == "ORT_DISABLE_TELEMETRY=1"));
        assert!(text.lines().any(|l| l == "TTS_HOST=127.0.0.1"));
        assert!(!text.contains("HUGGING_FACE_HUB_TOKEN"));
    }
}
