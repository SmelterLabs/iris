//! Terminals of the workspace rail: interactive shells on this computer, each in its own
//! pseudo-terminal (ConPTY on Windows, a POSIX PTY elsewhere).
//!
//! `TerminalManager` owns every running shell. A shell is started by `spawn`, fed by
//! `write`, sized by `resize` and ended by `kill`; its output and its exit reach the caller
//! through a `TerminalSink`. The Tauri commands at the end of the file forward those to the
//! webview as the events `iris://terminal-data` and `iris://terminal-exit`.
//!
//! A shell lives exactly as long as its entry in the manager: removing the entry (by `kill`,
//! by `kill_all` when Iris exits, or because the manager itself is dropped) ends the process
//! and closes its pseudo-terminal, which also ends whatever the shell had started.
//!
//! The commands are part of the desktop app only. They are not served by `iris-web`, so a
//! browser client can never open a shell on the computer that runs the server.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub const TERMINAL_DATA_EVENT: &str = "iris://terminal-data";
pub const TERMINAL_EXIT_EVENT: &str = "iris://terminal-exit";

/// Shells that may run at once. A guard against a runaway caller, far above normal use.
pub const MAX_TERMINALS: usize = 16;

const MIN_CELLS: u16 = 2;
const MAX_CELLS: u16 = 1000;
/// How long the exit notice waits for the last output of a shell that has ended.
const OUTPUT_DRAIN_TIMEOUT: Duration = Duration::from_millis(750);
/// Coalescing window applied after a leading-edge emit so rapid bursts batch into fewer IPC events
/// while idle interactive keystrokes still flush immediately with zero added delay.
const OUTPUT_COALESCE_WINDOW: Duration = Duration::from_millis(12);
/// Flush buffered burst output early once it reaches this many raw bytes.
const OUTPUT_COALESCE_MAX_BYTES: usize = 64 * 1024;

/// A piece of a shell's output, as text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalData {
    pub id: String,
    pub data: String,
}

/// A shell has ended. `exit_code` is absent when the system could not report one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExit {
    pub id: String,
    pub exit_code: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TerminalEvent {
    Data(TerminalData),
    Exit(TerminalExit),
}

/// Receives the output and the exit of the shells it was handed to `spawn` with. Called from
/// background threads.
pub type TerminalSink = Arc<dyn Fn(TerminalEvent) + Send + Sync>;

#[derive(Debug, Clone, Default)]
pub struct SpawnRequest {
    /// Folder the shell starts in. Absent or blank means the user's home folder.
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
    /// Program to run. Absent or blank means the default shell of this computer.
    pub shell: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnedTerminal {
    pub id: String,
    /// The folder the shell started in.
    pub cwd: String,
    /// The program that was started.
    pub shell: String,
    /// Whether the pseudo-terminal is a Windows ConPTY, which a terminal emulator has to know
    /// to wrap resized lines correctly.
    pub conpty: bool,
}

struct Session {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    /// Set once the process is known to have ended, so its id is never signalled again.
    exited: AtomicBool,
}

impl Drop for Session {
    fn drop(&mut self) {
        if !self.exited.load(Ordering::SeqCst) {
            if let Ok(mut killer) = self.killer.lock() {
                let _ = killer.kill();
            }
        }
        // Dropping `master` afterwards closes the pseudo-terminal, which ends every process
        // still attached to it.
    }
}

#[derive(Default)]
struct Inner {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    next_id: AtomicU64,
}

/// The running shells. Cheap to clone; every clone refers to the same shells.
#[derive(Clone, Default)]
pub struct TerminalManager {
    inner: Arc<Inner>,
}

impl TerminalManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Start a shell and return its id. Output and exit are reported to `sink`.
    pub fn spawn(&self, request: SpawnRequest, sink: TerminalSink) -> Result<SpawnedTerminal, String> {
        if self.count() >= MAX_TERMINALS {
            return Err(format!(
                "{MAX_TERMINALS} terminals are already open. Close one to open another."
            ));
        }
        let cwd = resolve_cwd(request.cwd.as_deref())?;
        let shell = match request.shell.as_deref().map(str::trim) {
            Some(shell) if !shell.is_empty() => shell.to_string(),
            _ => default_shell(),
        };

        let pair = native_pty_system()
            .openpty(pty_size(request.cols, request.rows))
            .map_err(|e| format!("Could not open a terminal: {e}"))?;

        let mut command = CommandBuilder::new(&shell);
        command.cwd(&cwd);
        #[cfg(not(windows))]
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");

        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(|e| format!("Could not start {shell}: {e}"))?;
        // The shell holds its own end now. Keeping ours open would hide the end of its output.
        drop(pair.slave);

        let started = (|| {
            let reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
            let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
            Ok::<_, String>((reader, writer))
        })();
        let (reader, writer) = match started {
            Ok(io) => io,
            Err(e) => {
                let _ = child.kill();
                return Err(format!("Could not connect to the terminal: {e}"));
            }
        };

        let id = format!("term-{}", self.inner.next_id.fetch_add(1, Ordering::SeqCst) + 1);
        let session = Arc::new(Session {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            killer: Mutex::new(child.clone_killer()),
            exited: AtomicBool::new(false),
        });
        self.lock_sessions().insert(id.clone(), Arc::clone(&session));
        drop(session);

        // Output: read until the pseudo-terminal closes, coalescing rapid bursts after an
        // immediate leading-edge flush so typing echoes with zero added latency.
        let (drained_tx, drained_rx) = mpsc::channel::<()>();
        {
            let id = id.clone();
            let sink = Arc::clone(&sink);
            pump_pty_output(
                reader,
                OUTPUT_COALESCE_WINDOW,
                OUTPUT_COALESCE_MAX_BYTES,
                move |data| sink(TerminalEvent::Data(TerminalData { id: id.clone(), data })),
                drained_tx,
            );
        }

        // Exit: wait for the process, release its pseudo-terminal, then report.
        {
            let id = id.clone();
            let inner = Arc::downgrade(&self.inner);
            std::thread::spawn(move || {
                let exit_code = child.wait().ok().map(|status| status.exit_code());
                if let Some(inner) = inner.upgrade() {
                    let session = inner
                        .sessions
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .remove(&id);
                    if let Some(session) = session {
                        session.exited.store(true, Ordering::SeqCst);
                    }
                }
                // Closing the pseudo-terminal ends the output. Give its last piece a moment to
                // arrive so it is reported before the exit.
                let _ = drained_rx.recv_timeout(OUTPUT_DRAIN_TIMEOUT);
                sink(TerminalEvent::Exit(TerminalExit { id, exit_code }));
            });
        }

        Ok(SpawnedTerminal {
            id,
            cwd: cwd.to_string_lossy().into_owned(),
            shell,
            conpty: cfg!(windows),
        })
    }

    /// Send typed or pasted text to a shell.
    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let session = self.session(id)?;
        let mut writer = session
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        writer
            .write_all(data.as_bytes())
            .and_then(|()| writer.flush())
            .map_err(|e| format!("Could not write to the terminal: {e}"))
    }

    /// Tell a shell how many columns and rows its terminal shows.
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let session = self.session(id)?;
        let master = session
            .master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        master
            .resize(pty_size(cols, rows))
            .map_err(|e| format!("Could not resize the terminal: {e}"))
    }

    /// The size a shell was last given, as `(cols, rows)`.
    pub fn size(&self, id: &str) -> Result<(u16, u16), String> {
        let session = self.session(id)?;
        let master = session
            .master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        master
            .get_size()
            .map(|size| (size.cols, size.rows))
            .map_err(|e| e.to_string())
    }

    /// End a shell. Ending one that has already gone is not an error.
    pub fn kill(&self, id: &str) {
        let session = self.lock_sessions().remove(id);
        drop(session);
    }

    /// End every shell. Called when Iris exits.
    pub fn kill_all(&self) {
        let sessions: Vec<Arc<Session>> = self.lock_sessions().drain().map(|(_, s)| s).collect();
        drop(sessions);
    }

    /// How many shells are running.
    pub fn count(&self) -> usize {
        self.lock_sessions().len()
    }

    fn lock_sessions(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Session>>> {
        self.inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn session(&self, id: &str) -> Result<Arc<Session>, String> {
        self.lock_sessions()
            .get(id)
            .cloned()
            .ok_or_else(|| "This terminal is no longer running.".to_string())
    }
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.clamp(MIN_CELLS, MAX_CELLS),
        rows: rows.clamp(MIN_CELLS, MAX_CELLS),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// The folder a shell starts in: the one asked for, which has to exist on this computer, or
/// the user's home folder when none was asked for.
fn resolve_cwd(requested: Option<&str>) -> Result<PathBuf, String> {
    match requested.map(str::trim) {
        Some(path) if !path.is_empty() => {
            let folder = PathBuf::from(path);
            if folder.is_dir() {
                Ok(folder)
            } else {
                Err(format!("The folder {path} does not exist on this computer."))
            }
        }
        _ => directories::UserDirs::new()
            .map(|dirs| dirs.home_dir().to_path_buf())
            .or_else(|| std::env::current_dir().ok())
            .ok_or_else(|| "Could not find a folder to start the terminal in.".to_string()),
    }
}

/// The shell started when the caller names none: PowerShell 7 when it is installed, else
/// Windows PowerShell; on other systems the user's login shell, else `/bin/sh`.
pub fn default_shell() -> String {
    #[cfg(windows)]
    {
        find_on_path("pwsh.exe")
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_else(|| "powershell.exe".to_string())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL")
            .ok()
            .filter(|shell| !shell.trim().is_empty())
            .unwrap_or_else(|| "/bin/sh".to_string())
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn find_on_path(program: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    find_in_dirs(program, std::env::split_paths(&path))
}

fn find_in_dirs(program: &str, dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    dirs.into_iter()
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| Path::new(&dir).join(program))
        .find(|candidate| candidate.is_file())
}

/// Turns the bytes of a shell's output into text without breaking a character that arrives
/// split across two reads: the unfinished tail of one read is kept for the next.
#[derive(Default)]
struct Utf8Chunker {
    pending: Vec<u8>,
}

struct OutputBuffer {
    bytes: Vec<u8>,
    closed: bool,
    flusher_done: bool,
}

/// Read raw bytes from `reader`, emit the first chunk after idle immediately (0 ms delay),
/// and coalesce subsequent rapid chunks up to `window` or `max_bytes`. A separate flusher
/// thread handles the trailing timer so paused output flushes even while `reader.read()` blocks,
/// and all buffered bytes plus any incomplete UTF-8 tail are delivered before `drained_tx` fires.
fn pump_pty_output<R, F>(
    mut reader: R,
    window: Duration,
    max_bytes: usize,
    emit: F,
    drained_tx: mpsc::Sender<()>,
) where
    R: Read + Send + 'static,
    F: FnMut(String) + Send + 'static,
{
    let max_bytes = max_bytes.max(1);
    let max_buffered = max_bytes.saturating_mul(4);
    let shared = Arc::new((
        Mutex::new(OutputBuffer {
            bytes: Vec::new(),
            closed: false,
            flusher_done: false,
        }),
        Condvar::new(),
        Condvar::new(),
    ));

    let flusher_shared = Arc::clone(&shared);
    std::thread::spawn(move || {
        struct DoneGuard(Arc<(Mutex<OutputBuffer>, Condvar, Condvar)>);
        impl Drop for DoneGuard {
            fn drop(&mut self) {
                let mut state = self.0 .0.lock().unwrap_or_else(|p| p.into_inner());
                state.flusher_done = true;
                self.0 .2.notify_all();
            }
        }
        let _guard = DoneGuard(Arc::clone(&flusher_shared));
        let (lock, has_data, not_full) = &*flusher_shared;
        let mut emit = emit;
        let mut chunker = Utf8Chunker::default();
        let mut scratch = Vec::new();
        let mut last_emit: Option<Instant> = None;

        loop {
            let closed_after_take = {
                let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
                while state.bytes.is_empty() && !state.closed {
                    state = has_data.wait(state).unwrap_or_else(|p| p.into_inner());
                }
                if state.bytes.is_empty() && state.closed {
                    break;
                }
                if !state.closed && state.bytes.len() < max_bytes {
                    if let Some(prev) = last_emit {
                        let deadline = prev + window;
                        loop {
                            let now = Instant::now();
                            if now >= deadline || state.bytes.len() >= max_bytes || state.closed {
                                break;
                            }
                            let wait_for = deadline.saturating_duration_since(now);
                            let (next_state, timeout) = has_data
                                .wait_timeout(state, wait_for)
                                .unwrap_or_else(|p| p.into_inner());
                            state = next_state;
                            if timeout.timed_out() {
                                break;
                            }
                        }
                    }
                }
                std::mem::swap(&mut state.bytes, &mut scratch);
                let closed = state.closed;
                not_full.notify_one();
                closed
            };

            if !scratch.is_empty() {
                let data = chunker.push(&scratch);
                scratch.clear();
                if !data.is_empty() {
                    last_emit = Some(Instant::now());
                    emit(data);
                }
            }

            if closed_after_take {
                break;
            }
        }

        let rest = chunker.finish();
        if !rest.is_empty() {
            emit(rest);
        }
        let _ = drained_tx.send(());
    });

    std::thread::spawn(move || {
        let (lock, has_data, not_full) = &*shared;
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
                    while state.bytes.len() >= max_buffered && !state.flusher_done {
                        state = not_full.wait(state).unwrap_or_else(|p| p.into_inner());
                    }
                    if state.flusher_done {
                        break;
                    }
                    let was_empty = state.bytes.is_empty();
                    let crossed_cap =
                        state.bytes.len() < max_bytes && state.bytes.len() + n >= max_bytes;
                    state.bytes.extend_from_slice(&buffer[..n]);
                    if was_empty || crossed_cap {
                        has_data.notify_one();
                    }
                }
            }
        }
        let mut state = lock.lock().unwrap_or_else(|p| p.into_inner());
        state.closed = true;
        has_data.notify_one();
    });
}

impl Utf8Chunker {
    fn push(&mut self, bytes: &[u8]) -> String {
        if self.pending.is_empty() {
            let cut = complete_prefix_len(bytes);
            self.pending.extend_from_slice(&bytes[cut..]);
            return String::from_utf8_lossy(&bytes[..cut]).into_owned();
        }
        self.pending.extend_from_slice(bytes);
        let cut = complete_prefix_len(&self.pending);
        let text = String::from_utf8_lossy(&self.pending[..cut]).into_owned();
        self.pending.drain(..cut);
        text
    }

    fn finish(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        text
    }
}

/// Length of `bytes` without a character that is cut off at its end.
fn complete_prefix_len(bytes: &[u8]) -> usize {
    let len = bytes.len();
    for back in 1..=len.min(3) {
        let byte = bytes[len - back];
        if byte & 0b1100_0000 == 0b1000_0000 {
            continue; // a continuation byte: its lead byte is further back
        }
        let needed = match byte {
            0xF0..=0xFF => 4,
            0xE0..=0xEF => 3,
            0xC0..=0xDF => 2,
            _ => 1,
        };
        return if needed > back { len - back } else { len };
    }
    len
}

// --- Tauri commands -----------------------------------------------------------------------

/// Start a shell. Its output arrives as `iris://terminal-data` events and its end as one
/// `iris://terminal-exit` event, both carrying the returned id.
#[tauri::command]
pub async fn terminal_spawn(
    app: tauri::AppHandle,
    manager: tauri::State<'_, TerminalManager>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    shell: Option<String>,
) -> Result<SpawnedTerminal, String> {
    use tauri::Emitter;
    // Straight to the webview: terminal output is never put on the event stream that
    // `iris-web` serves to browser clients.
    let sink: TerminalSink = Arc::new(move |event| match event {
        TerminalEvent::Data(data) => {
            let _ = app.emit(TERMINAL_DATA_EVENT, data);
        }
        TerminalEvent::Exit(exit) => {
            let _ = app.emit(TERMINAL_EXIT_EVENT, exit);
        }
    });
    manager.spawn(SpawnRequest { cwd, cols, rows, shell }, sink)
}

#[tauri::command]
pub async fn terminal_write(
    manager: tauri::State<'_, TerminalManager>,
    id: String,
    data: String,
) -> Result<(), String> {
    manager.write(&id, &data)
}

#[tauri::command]
pub async fn terminal_resize(
    manager: tauri::State<'_, TerminalManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    manager.resize(&id, cols, rows)
}

#[tauri::command]
pub async fn terminal_kill(
    manager: tauri::State<'_, TerminalManager>,
    id: String,
) -> Result<(), String> {
    manager.kill(&id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{Receiver, RecvTimeoutError};

    const WAIT: Duration = Duration::from_secs(20);

    /// A plain shell that is present on every machine that runs the tests.
    fn test_shell() -> String {
        if cfg!(windows) { "cmd.exe" } else { "/bin/sh" }.to_string()
    }

    /// A command that prints `42`, written so that the typed text does not contain it.
    fn print_42() -> &'static str {
        if cfg!(windows) { "set /a 40+2\r" } else { "echo $((40+2))\r" }
    }

    struct Harness {
        manager: TerminalManager,
        events: Receiver<TerminalEvent>,
        sink: TerminalSink,
        output: HashMap<String, String>,
        exits: HashMap<String, Option<u32>>,
    }

    impl Harness {
        fn new() -> Self {
            let (tx, events) = mpsc::channel();
            let tx = Mutex::new(tx);
            let sink: TerminalSink = Arc::new(move |event| {
                let _ = tx.lock().unwrap().send(event);
            });
            Self {
                manager: TerminalManager::new(),
                events,
                sink,
                output: HashMap::new(),
                exits: HashMap::new(),
            }
        }

        fn spawn(&self) -> SpawnedTerminal {
            self.spawn_in(None).expect("the test shell starts")
        }

        fn spawn_in(&self, cwd: Option<String>) -> Result<SpawnedTerminal, String> {
            self.manager.spawn(
                SpawnRequest { cwd, cols: 80, rows: 24, shell: Some(test_shell()) },
                Arc::clone(&self.sink),
            )
        }

        /// Take in events until `done` holds, answering the cursor-position question a
        /// pseudo-terminal may ask before it lets output through, as a terminal would.
        fn pump_until(&mut self, what: &str, mut done: impl FnMut(&Self) -> bool) {
            let deadline = Instant::now() + WAIT;
            while !done(self) {
                let left = deadline.saturating_duration_since(Instant::now());
                match self.events.recv_timeout(left) {
                    Ok(TerminalEvent::Data(data)) => {
                        if data.data.contains("\u{1b}[6n") {
                            let _ = self.manager.write(&data.id, "\u{1b}[1;1R");
                        }
                        self.output.entry(data.id).or_default().push_str(&data.data);
                    }
                    Ok(TerminalEvent::Exit(exit)) => {
                        self.exits.insert(exit.id, exit.exit_code);
                    }
                    Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => {
                        panic!("timed out waiting for {what}; output so far: {:?}", self.output)
                    }
                }
            }
        }

        fn wait_for_output(&mut self, id: &str, needle: &str) {
            let id = id.to_string();
            self.pump_until(&format!("{needle:?} in the output"), |h| {
                h.output.get(&id).is_some_and(|text| text.contains(needle))
            });
        }

        fn wait_for_exit(&mut self, id: &str) -> Option<u32> {
            let id = id.to_string();
            self.pump_until("the exit notice", |h| h.exits.contains_key(&id));
            self.exits[&id]
        }
    }

    #[test]
    fn spawn_starts_a_shell_in_the_folder_asked_for() {
        let folder = tempfile::tempdir().unwrap();
        let marker = "iris-terminal-marker.txt";
        std::fs::write(folder.path().join(marker), "x").unwrap();

        let mut h = Harness::new();
        let terminal = h
            .spawn_in(Some(folder.path().to_string_lossy().into_owned()))
            .unwrap();
        assert_eq!(terminal.shell, test_shell());
        assert_eq!(PathBuf::from(&terminal.cwd), folder.path());
        assert_eq!(terminal.conpty, cfg!(windows));
        assert_eq!(h.manager.count(), 1);

        // Listing the folder shows the file only if the shell really started there. The
        // typed command uses a wildcard, so the echo of the typing cannot match.
        let list = if cfg!(windows) { "dir /b iris-terminal-*\r" } else { "ls iris-terminal-*\r" };
        h.manager.write(&terminal.id, list).unwrap();
        h.wait_for_output(&terminal.id, marker);

        // End the shell before the folder is removed.
        h.manager.kill(&terminal.id);
        h.wait_for_exit(&terminal.id);
    }

    #[test]
    fn write_reaches_the_shell_and_its_output_comes_back() {
        let mut h = Harness::new();
        let terminal = h.spawn();
        h.manager.write(&terminal.id, print_42()).unwrap();
        h.wait_for_output(&terminal.id, "42");
        h.manager.kill(&terminal.id);
    }

    #[test]
    fn resize_changes_the_size_the_shell_sees() {
        let h = Harness::new();
        let terminal = h.spawn();
        assert_eq!(h.manager.size(&terminal.id).unwrap(), (80, 24));
        h.manager.resize(&terminal.id, 132, 43).unwrap();
        assert_eq!(h.manager.size(&terminal.id).unwrap(), (132, 43));
        // A size no terminal can have is brought into range instead of being passed on.
        h.manager.resize(&terminal.id, 0, 0).unwrap();
        assert_eq!(h.manager.size(&terminal.id).unwrap(), (MIN_CELLS, MIN_CELLS));
        h.manager.kill(&terminal.id);
    }

    #[test]
    fn kill_ends_the_process_and_forgets_the_terminal() {
        let mut h = Harness::new();
        let terminal = h.spawn();
        h.manager.kill(&terminal.id);
        assert_eq!(h.manager.count(), 0);
        // The exit notice is sent only after the process has ended.
        h.wait_for_exit(&terminal.id);

        assert!(h.manager.write(&terminal.id, "x").is_err());
        assert!(h.manager.resize(&terminal.id, 80, 24).is_err());
        // Ending it again is harmless.
        h.manager.kill(&terminal.id);
    }

    #[test]
    fn a_shell_that_exits_on_its_own_reports_its_code_and_is_cleaned_up() {
        let mut h = Harness::new();
        let terminal = h.spawn();
        h.manager.write(&terminal.id, "exit 3\r").unwrap();
        assert_eq!(h.wait_for_exit(&terminal.id), Some(3));
        assert_eq!(h.manager.count(), 0);
        assert!(h.manager.write(&terminal.id, "x").is_err());
    }

    #[test]
    fn kill_all_ends_every_shell() {
        let mut h = Harness::new();
        let first = h.spawn();
        let second = h.spawn();
        assert_eq!(h.manager.count(), 2);
        h.manager.kill_all();
        assert_eq!(h.manager.count(), 0);
        h.wait_for_exit(&first.id);
        h.wait_for_exit(&second.id);
    }

    #[test]
    fn dropping_the_manager_ends_its_shells() {
        let mut h = Harness::new();
        let terminal = h.spawn();
        h.manager = TerminalManager::new();
        h.wait_for_exit(&terminal.id);
    }

    #[test]
    fn spawn_refuses_a_folder_that_does_not_exist() {
        let h = Harness::new();
        let folder = tempfile::tempdir().unwrap();
        let missing = folder.path().join("not-here");
        let err = h
            .spawn_in(Some(missing.to_string_lossy().into_owned()))
            .unwrap_err();
        assert!(err.contains("does not exist on this computer"), "{err}");
        assert_eq!(h.manager.count(), 0);
    }

    #[test]
    fn spawn_reports_a_shell_that_cannot_be_started() {
        let h = Harness::new();
        let result = h.manager.spawn(
            SpawnRequest {
                cwd: None,
                cols: 80,
                rows: 24,
                shell: Some("iris-no-such-shell-program".to_string()),
            },
            Arc::clone(&h.sink),
        );
        // Some systems only notice inside the new process; either way no terminal may be
        // left running a program that does not exist.
        if let Ok(terminal) = result {
            let mut h = h;
            h.wait_for_exit(&terminal.id);
        }
    }

    #[test]
    fn spawn_stops_at_the_limit() {
        let h = Harness::new();
        let terminals: Vec<_> = (0..MAX_TERMINALS).map(|_| h.spawn()).collect();
        let err = h.spawn_in(None).unwrap_err();
        assert!(err.contains("already open"), "{err}");
        assert_eq!(terminals.len(), h.manager.count());
        h.manager.kill_all();
    }

    #[test]
    fn a_blank_folder_means_the_home_folder() {
        assert!(resolve_cwd(None).unwrap().is_dir());
        assert_eq!(resolve_cwd(Some("  ")).unwrap(), resolve_cwd(None).unwrap());
    }

    #[test]
    fn default_shell_is_never_empty() {
        assert!(!default_shell().trim().is_empty());
    }

    #[test]
    fn find_in_dirs_returns_the_first_folder_that_holds_the_program() {
        let empty = tempfile::tempdir().unwrap();
        let holds = tempfile::tempdir().unwrap();
        std::fs::write(holds.path().join("demo-shell"), "").unwrap();
        let dirs = vec![PathBuf::new(), empty.path().to_path_buf(), holds.path().to_path_buf()];
        assert_eq!(
            find_in_dirs("demo-shell", dirs.clone()),
            Some(holds.path().join("demo-shell"))
        );
        assert_eq!(find_in_dirs("other-shell", dirs), None);
    }

    #[test]
    fn chunker_keeps_a_split_character_for_the_next_read() {
        let text = "a€😀é";
        let bytes = text.as_bytes();
        // Every possible split point gives back exactly the original text.
        for split in 0..=bytes.len() {
            let mut chunker = Utf8Chunker::default();
            let mut out = chunker.push(&bytes[..split]);
            out.push_str(&chunker.push(&bytes[split..]));
            out.push_str(&chunker.finish());
            assert_eq!(out, text, "split at {split}");
        }
        // One byte at a time as well.
        let mut chunker = Utf8Chunker::default();
        let mut out = String::new();
        for byte in bytes {
            out.push_str(&chunker.push(std::slice::from_ref(byte)));
        }
        assert_eq!(out, text);
    }

    #[test]
    fn chunker_passes_bytes_that_are_not_text_through_as_replacements() {
        let mut chunker = Utf8Chunker::default();
        assert_eq!(chunker.push(&[b'a', 0xFF, b'b']), "a\u{FFFD}b");
        // A character still unfinished when the output ends is not dropped silently.
        assert_eq!(chunker.push(&[0xE2, 0x82]), "");
        assert_eq!(chunker.finish(), "\u{FFFD}");
    }

    #[test]
    fn events_serialize_in_camel_case() {
        let exit = serde_json::to_value(TerminalExit { id: "term-1".into(), exit_code: Some(0) }).unwrap();
        assert_eq!(exit, serde_json::json!({ "id": "term-1", "exitCode": 0 }));
        let data = serde_json::to_value(TerminalData { id: "term-1".into(), data: "hi".into() }).unwrap();
        assert_eq!(data, serde_json::json!({ "id": "term-1", "data": "hi" }));
    }

    /// A blocking `Read` fed by a channel so tests can control exact read boundaries,
    /// pauses where `read()` stays blocked, and EOF.
    struct ChannelReader {
        rx: Receiver<Vec<u8>>,
        cur: Vec<u8>,
        pos: usize,
    }

    impl ChannelReader {
        fn new(rx: Receiver<Vec<u8>>) -> Self {
            Self { rx, cur: Vec::new(), pos: 0 }
        }
    }

    impl Read for ChannelReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.pos >= self.cur.len() {
                match self.rx.recv() {
                    Ok(chunk) if chunk.is_empty() => return Ok(0),
                    Ok(chunk) => {
                        self.cur = chunk;
                        self.pos = 0;
                    }
                    Err(_) => return Ok(0),
                }
            }
            let n = buf.len().min(self.cur.len() - self.pos);
            buf[..n].copy_from_slice(&self.cur[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    #[test]
    fn coalescer_emits_leading_edge_immediately_while_idle() {
        let (in_tx, in_rx) = mpsc::channel();
        let (out_tx, out_rx) = mpsc::channel();
        let (drained_tx, drained_rx) = mpsc::channel();
        // Use a multi-second coalescing window so waiting for it would fail our timeout.
        pump_pty_output(
            ChannelReader::new(in_rx),
            Duration::from_secs(5),
            OUTPUT_COALESCE_MAX_BYTES,
            move |s| {
                let _ = out_tx.send(s);
            },
            drained_tx,
        );

        in_tx.send(b"k".to_vec()).unwrap();
        let first = out_rx
            .recv_timeout(Duration::from_millis(500))
            .expect("leading-edge chunk must flush immediately without waiting for window");
        assert_eq!(first, "k");
        drop(in_tx);
        drained_rx.recv_timeout(Duration::from_secs(2)).unwrap();

        // Also verify repeated idle keystrokes spaced past the window each emit immediately.
        let (in_tx, in_rx) = mpsc::channel();
        let (out_tx, out_rx) = mpsc::channel();
        let (drained_tx, drained_rx) = mpsc::channel();
        pump_pty_output(
            ChannelReader::new(in_rx),
            Duration::from_millis(20),
            OUTPUT_COALESCE_MAX_BYTES,
            move |s| {
                let _ = out_tx.send(s);
            },
            drained_tx,
        );
        for ch in ["a", "b", "c", "d"] {
            in_tx.send(ch.as_bytes().to_vec()).unwrap();
            assert_eq!(out_rx.recv_timeout(Duration::from_millis(500)).unwrap(), ch);
            std::thread::sleep(Duration::from_millis(35));
        }
        drop(in_tx);
        drained_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn coalescer_batches_rapid_burst_into_bounded_events_with_exact_parity() {
        let (in_tx, in_rx) = mpsc::channel();
        let (out_tx, out_rx) = mpsc::channel();
        let (drained_tx, drained_rx) = mpsc::channel();
        let line = "\u{1b}[32m[INFO]\u{1b}[0m compiled src/lib/components/Module_00123.svelte in 14.2ms (38.4 KB)\r\n";
        let total_lines = 2_000usize;
        for _ in 0..total_lines {
            in_tx.send(line.as_bytes().to_vec()).unwrap();
        }
        drop(in_tx);

        pump_pty_output(
            ChannelReader::new(in_rx),
            Duration::from_millis(50),
            OUTPUT_COALESCE_MAX_BYTES,
            move |s| {
                let _ = out_tx.send(s);
            },
            drained_tx,
        );
        drained_rx.recv_timeout(Duration::from_secs(5)).unwrap();

        let chunks: Vec<String> = out_rx.try_iter().collect();
        // 2,000 tiny 87-byte reads (~174 KB) must collapse from 2,000 events down to a handful.
        assert!(
            chunks.len() <= 20,
            "expected rapid 2,000-chunk burst to coalesce to <= 20 events, got {}",
            chunks.len()
        );
        let combined: String = chunks.concat();
        assert_eq!(combined.len(), line.len() * total_lines);
        assert_eq!(combined, line.repeat(total_lines));
    }

    #[test]
    fn coalescer_flushes_on_timer_while_reader_stays_blocked() {
        let (in_tx, in_rx) = mpsc::channel();
        let (out_tx, out_rx) = mpsc::channel();
        let (drained_tx, drained_rx) = mpsc::channel();
        pump_pty_output(
            ChannelReader::new(in_rx),
            Duration::from_millis(25),
            OUTPUT_COALESCE_MAX_BYTES,
            move |s| {
                let _ = out_tx.send(s);
            },
            drained_tx,
        );

        // First chunk triggers leading-edge emit; second chunk arrives inside the 25 ms window,
        // and then the reader stays blocked forever until `in_tx` is dropped.
        in_tx.send(b"first".to_vec()).unwrap();
        assert_eq!(out_rx.recv_timeout(Duration::from_secs(1)).unwrap(), "first");

        in_tx.send(b"second".to_vec()).unwrap();
        in_tx.send(b"-third".to_vec()).unwrap();
        let flushed = out_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("buffered burst must flush on timer while reader is still blocked");
        // Depending on scheduling, second and -third arrive together or as two chunks; collect any tail.
        let mut combined = flushed;
        while combined.len() < "second-third".len() {
            combined.push_str(&out_rx.recv_timeout(Duration::from_secs(1)).unwrap());
        }
        assert_eq!(combined, "second-third");

        drop(in_tx);
        drained_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn coalescer_flushes_early_at_max_bytes_cap() {
        let (in_tx, in_rx) = mpsc::channel();
        let (out_tx, out_rx) = mpsc::channel();
        let (drained_tx, drained_rx) = mpsc::channel();
        // Huge 10 s window so only hitting `max_bytes` (1024) can trigger an early flush.
        pump_pty_output(
            ChannelReader::new(in_rx),
            Duration::from_secs(10),
            1024,
            move |s| {
                let _ = out_tx.send(s);
            },
            drained_tx,
        );

        in_tx.send(b"L".to_vec()).unwrap();
        assert_eq!(out_rx.recv_timeout(Duration::from_secs(1)).unwrap(), "L");

        for _ in 0..20 {
            in_tx.send(vec![b'x'; 64]).unwrap();
        }
        let mut received = String::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        while received.len() < 1024 {
            let left = deadline.saturating_duration_since(Instant::now());
            received.push_str(&out_rx.recv_timeout(left).expect("max_bytes cap must flush before window"));
        }
        assert!(received.len() >= 1024);

        drop(in_tx);
        drained_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        for rest in out_rx.try_iter() {
            received.push_str(&rest);
        }
        assert_eq!(received.len(), 20 * 64);
        assert!(received.bytes().all(|b| b == b'x'));
    }

    #[test]
    fn coalescer_preserves_split_utf8_across_reads_and_eof() {
        let text = "a€😀é日本語";
        let mut bytes = text.as_bytes().to_vec();
        // Trailing incomplete 3-byte UTF-8 sequence at EOF must become U+FFFD.
        bytes.extend_from_slice(&[0xE2, 0x82]);

        let (in_tx, in_rx) = mpsc::channel();
        let (out_tx, out_rx) = mpsc::channel();
        let (drained_tx, drained_rx) = mpsc::channel();
        pump_pty_output(
            ChannelReader::new(in_rx),
            Duration::from_millis(12),
            OUTPUT_COALESCE_MAX_BYTES,
            move |s| {
                let _ = out_tx.send(s);
            },
            drained_tx,
        );

        // Feed one byte per read to split every multi-byte character across read boundaries.
        for b in bytes {
            in_tx.send(vec![b]).unwrap();
        }
        drop(in_tx);
        drained_rx.recv_timeout(Duration::from_secs(5)).unwrap();

        let combined: String = out_rx.try_iter().collect();
        assert_eq!(combined, format!("{text}\u{FFFD}"));

        // Also verify an incomplete leading-edge UTF-8 prefix does not stall completion.
        let (in_tx, in_rx) = mpsc::channel();
        let (out_tx, out_rx) = mpsc::channel();
        let (drained_tx, drained_rx) = mpsc::channel();
        pump_pty_output(
            ChannelReader::new(in_rx),
            Duration::from_secs(5),
            OUTPUT_COALESCE_MAX_BYTES,
            move |s| {
                let _ = out_tx.send(s);
            },
            drained_tx,
        );
        let emoji = "😀".as_bytes();
        in_tx.send(emoji[..2].to_vec()).unwrap();
        std::thread::sleep(Duration::from_millis(10));
        in_tx.send(emoji[2..].to_vec()).unwrap();
        assert_eq!(
            out_rx
                .recv_timeout(Duration::from_millis(500))
                .expect("completing a split leading-edge character must flush immediately"),
            "😀"
        );
        drop(in_tx);
        drained_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn coalescer_flushes_trailing_bytes_before_drain_signal_on_eof() {
        let (in_tx, in_rx) = mpsc::channel();
        let (out_tx, out_rx) = mpsc::channel();
        let (drained_tx, drained_rx) = mpsc::channel();
        // 10 s window ensures EOF must wake the flusher immediately instead of waiting.
        pump_pty_output(
            ChannelReader::new(in_rx),
            Duration::from_secs(10),
            1024 * 1024,
            move |s| {
                let _ = out_tx.send(s);
            },
            drained_tx,
        );

        in_tx.send(b"head".to_vec()).unwrap();
        assert_eq!(out_rx.recv_timeout(Duration::from_secs(1)).unwrap(), "head");

        in_tx.send(b"-tail-payload".to_vec()).unwrap();
        drop(in_tx);

        // Drain signal must arrive promptly and ONLY after `-tail-payload` was already emitted.
        drained_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("EOF must flush immediately without waiting for the coalescing window");
        let remaining: String = out_rx.try_iter().collect();
        assert_eq!(remaining, "-tail-payload");
    }

    #[test]
    fn real_shell_burst_delivers_all_output_before_exit() {
        let mut h = Harness::new();
        let terminal = h.spawn();
        let cmd = if cfg!(windows) {
            "for /L %i in (1,1,50) do @echo burst-line-%i\r"
        } else {
            "for i in $(seq 1 50); do echo burst-line-$i; done\r"
        };
        h.manager.write(&terminal.id, cmd).unwrap();
        h.manager.write(&terminal.id, "exit 0\r").unwrap();
        assert_eq!(h.wait_for_exit(&terminal.id), Some(0));
        let out = h.output.get(&terminal.id).map(String::as_str).unwrap_or("");
        assert!(out.contains("burst-line-1"), "missing first line in {out:?}");
        assert!(out.contains("burst-line-50"), "missing last line in {out:?}");
        // No Data event may follow Exit.
        while let Ok(ev) = h.events.recv_timeout(Duration::from_millis(50)) {
            assert!(!matches!(ev, TerminalEvent::Data(_)), "unexpected data after exit: {ev:?}");
        }
    }
}
