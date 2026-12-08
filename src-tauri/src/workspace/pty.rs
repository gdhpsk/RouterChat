//! Terminals for the Terminal pane: portable-pty (ConPTY on Windows). One reader thread per terminal
//! decodes UTF-8 incrementally (a character split across reads is never mangled) and sends
//! `PtyEvent::Data`; when the shell exits, the pseudo console is closed so the reader drains the last
//! output, then `PtyEvent::Exit` is sent (always last).

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};

use super::{blocking, resolve_in, root_path};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum PtyEvent {
    Data { data: String },
    Exit { code: Option<i32> },
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PtyInfo {
    pub id: u32,
    pub cwd: String,
    pub shell: String,
    pub alive: bool,
    /// unix milliseconds
    pub started_at: u64,
}

/// Where events go (a Tauri `Channel` in the app, a closure in tests).
pub type Sink = Arc<dyn Fn(PtyEvent) + Send + Sync>;

struct Pty {
    info: PtyInfo,
    alive: Arc<AtomicBool>,
    /// dropped (closing the pseudo console) when the shell exits or the terminal is killed
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Option<Arc<Mutex<Box<dyn Write + Send>>>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Drop for Pty {
    fn drop(&mut self) {
        if self.alive.load(Ordering::SeqCst) {
            let _ = self.killer.kill();
        }
    }
}

fn registry() -> &'static Mutex<HashMap<u32, Pty>> {
    static R: OnceLock<Mutex<HashMap<u32, Pty>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock() -> std::sync::MutexGuard<'static, HashMap<u32, Pty>> {
    registry().lock().unwrap_or_else(|e| e.into_inner())
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

/// Incremental UTF-8 decoder: keeps an incomplete trailing sequence for the next chunk and replaces
/// invalid bytes with U+FFFD.
#[derive(Default)]
pub struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        let mut start = 0;
        loop {
            match std::str::from_utf8(&self.pending[start..]) {
                Ok(s) => {
                    out.push_str(s);
                    start = self.pending.len();
                    break;
                }
                Err(e) => {
                    let valid = start + e.valid_up_to();
                    // the prefix was just validated
                    out.push_str(std::str::from_utf8(&self.pending[start..valid]).unwrap_or_default());
                    match e.error_len() {
                        Some(n) => {
                            out.push('\u{fffd}');
                            start = valid + n;
                        }
                        None => {
                            // incomplete sequence at the end: keep it
                            start = valid;
                            break;
                        }
                    }
                }
            }
        }
        self.pending.drain(..start);
        out
    }

    /// Whatever is left at end of stream.
    pub fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let s = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        s
    }
}

/// If the first output of a terminal contains the cursor-position request (`ESC [ 6 n`), return the output
/// without it (the caller answers it); None when there is no request.
pub fn answer_startup_dsr(s: &str) -> Option<String> {
    let i = s.find("\x1b[6n")?;
    Some(format!("{}{}", &s[..i], &s[i + 4..]))
}

/// Split a shell command line into program + arguments (double quotes group, as on Windows).
pub fn split_command_line(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut any = false;
    for c in s.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                any = true;
            }
            c if c.is_whitespace() && !quoted => {
                if any {
                    out.push(std::mem::take(&mut cur));
                    any = false;
                }
            }
            c => {
                cur.push(c);
                any = true;
            }
        }
    }
    if any {
        out.push(cur);
    }
    out
}

fn default_shell() -> Vec<String> {
    if cfg!(windows) {
        vec!["powershell.exe".into(), "-NoLogo".into()]
    } else {
        vec![std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())]
    }
}

#[cfg(windows)]
fn find_on_path(exe: &str) -> Option<String> {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join(exe);
            if candidate.is_file() {
                return Some(candidate.to_string_lossy().to_string());
            }
        }
    }
    None
}

#[cfg(windows)]
fn first_existing(candidates: &[PathBuf]) -> Option<String> {
    candidates.iter().find(|p| p.is_file()).map(|p| p.to_string_lossy().to_string())
}

#[cfg(windows)]
fn find_git_bash() -> Option<String> {
    let mut candidates = vec![
        PathBuf::from(r"C:\Program Files\Git\bin\bash.exe"),
        PathBuf::from(r"C:\Program Files\Git\usr\bin\bash.exe"),
        PathBuf::from(r"C:\Program Files (x86)\Git\bin\bash.exe"),
        PathBuf::from(r"C:\Program Files (x86)\Git\usr\bin\bash.exe"),
    ];
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(PathBuf::from(&pf).join("Git").join("bin").join("bash.exe"));
        candidates.push(PathBuf::from(&pf).join("Git").join("usr").join("bin").join("bash.exe"));
    }
    if let Ok(la) = std::env::var("LOCALAPPDATA") {
        candidates.push(PathBuf::from(&la).join("Programs").join("Git").join("bin").join("bash.exe"));
        candidates.push(PathBuf::from(&la).join("Programs").join("Git").join("usr").join("bin").join("bash.exe"));
    }
    if let Some(found) = first_existing(&candidates) {
        return Some(found);
    }
    if let Some(git_exe) = find_on_path("git.exe") {
        if let Some(git_root) = Path::new(&git_exe).parent().and_then(|p| p.parent()) {
            let derived = [
                git_root.join("bin").join("bash.exe"),
                git_root.join("usr").join("bin").join("bash.exe"),
            ];
            if let Some(found) = first_existing(&derived) {
                return Some(found);
            }
        }
    }
    None
}

/// Resolve a configured shell ID ("powershell", "pwsh", "git-bash", "cmd", "wsl") or raw command line
/// into `(argv, is_git_bash)`.
pub fn resolve_shell_argv(shell: Option<&str>) -> Result<(Vec<String>, bool), String> {
    let Some(raw) = shell.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok((default_shell(), false));
    };
    #[cfg(windows)]
    {
        match raw.to_ascii_lowercase().as_str() {
            "powershell" => {
                let prog = find_on_path("powershell.exe").unwrap_or_else(|| "powershell.exe".into());
                return Ok((vec![prog, "-NoLogo".into()], false));
            }
            "pwsh" => {
                let prog = find_on_path("pwsh.exe")
                    .or_else(|| {
                        let mut c = vec![
                            PathBuf::from(r"C:\Program Files\PowerShell\7\pwsh.exe"),
                            PathBuf::from(r"C:\Program Files\PowerShell\7-preview\pwsh.exe"),
                        ];
                        if let Ok(pf) = std::env::var("ProgramFiles") {
                            c.push(PathBuf::from(pf).join("PowerShell").join("7").join("pwsh.exe"));
                        }
                        first_existing(&c)
                    })
                    .ok_or_else(|| "Shell 'pwsh' is not available on this system.".to_string())?;
                return Ok((vec![prog, "-NoLogo".into()], false));
            }
            "git-bash" => {
                let prog = find_git_bash()
                    .ok_or_else(|| "Shell 'git-bash' is not available on this system.".to_string())?;
                return Ok((vec![prog, "--login".into(), "-i".into()], true));
            }
            "cmd" => {
                let prog = std::env::var("COMSPEC")
                    .ok()
                    .filter(|p| Path::new(p).is_file())
                    .or_else(|| find_on_path("cmd.exe"))
                    .unwrap_or_else(|| "cmd.exe".into());
                return Ok((vec![prog], false));
            }
            "wsl" => {
                let prog = find_on_path("wsl.exe")
                    .or_else(|| {
                        let p = Path::new(r"C:\Windows\System32\wsl.exe");
                        p.is_file().then(|| p.to_string_lossy().to_string())
                    })
                    .ok_or_else(|| "Shell 'wsl' is not available on this system.".to_string())?;
                return Ok((vec![prog], false));
            }
            _ => {}
        }
    }
    #[cfg(not(windows))]
    {
        match raw.to_ascii_lowercase().as_str() {
            "pwsh" => return Ok((vec!["pwsh".into(), "-NoLogo".into()], false)),
            "bash" => return Ok((vec!["bash".into(), "-l".into()], false)),
            "sh" => return Ok((vec!["sh".into()], false)),
            _ => {}
        }
    }
    let argv = split_command_line(raw);
    if argv.is_empty() {
        return Err("No shell given".into());
    }
    Ok((argv, false))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Open a terminal (blocking). `shell` is either a configured shell ID ("powershell", "pwsh", "git-bash", "cmd", "wsl")
/// or a command line ("pwsh", "cmd /k", "\"C:\\Program Files\\Git\\bin\\bash.exe\" -l");
/// None = PowerShell. `cwd` is relative to `root` (or absolute). Returns the terminal id.
pub fn open(root: &str, cwd: Option<&str>, shell: Option<&str>, cols: u16, rows: u16, sink: Sink) -> Result<u32, String> {
    let rootp = root_path(root);
    let dir = match cwd.map(str::trim).filter(|c| !c.is_empty()) {
        Some(c) => resolve_in(&rootp, c).0,
        None => rootp.clone(),
    };
    if !dir.is_dir() {
        return Err(format!("Folder not found: {}", dir.display()));
    }
    let (argv, is_git_bash) = resolve_shell_argv(shell)?;
    let size = PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 };
    let pair = native_pty_system().openpty(size).map_err(|e| format!("Could not open a terminal: {e}"))?;
    let mut cmd = CommandBuilder::from_argv(argv.iter().map(Into::into).collect());
    cmd.cwd(&dir);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "RouterChat");
    if is_git_bash {
        cmd.env("CHERE_INVOKING", "1");
    }
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| format!("Could not start {}: {e}", argv[0]))?;
    drop(pair.slave);
    let killer = child.clone_killer();
    let reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let alive = Arc::new(AtomicBool::new(true));
    let exit_code: Arc<Mutex<Option<Option<i32>>>> = Arc::new(Mutex::new(None));
    let info = PtyInfo { id, cwd: dir.to_string_lossy().to_string(), shell: argv.join(" "), alive: true, started_at: now_ms() };
    let writer = Arc::new(Mutex::new(writer));
    lock().insert(id, Pty { info, alive: alive.clone(), master: Some(pair.master), writer: Some(writer.clone()), killer });

    // reader: bytes → UTF-8 → Data events; at EOF, Exit (after the waiter has recorded the code)
    let (sink_r, code_r) = (sink.clone(), exit_code.clone());
    std::thread::Builder::new()
        .name(format!("rc-pty-read-{id}"))
        .spawn(move || {
            let mut reader = reader;
            let mut dec = Utf8Decoder::default();
            let mut buf = vec![0u8; 16 * 1024];
            // ConPTY (PSEUDOCONSOLE_INHERIT_CURSOR) asks for the cursor position once at start and the
            // shell waits for the answer: reply here, so the terminal works before (or without) a view
            let mut startup = Some(writer);
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let mut s = dec.push(&buf[..n]);
                        if let Some(w) = startup.take() {
                            match answer_startup_dsr(&s) {
                                Some(rest) => {
                                    let mut w = w.lock().unwrap_or_else(|e| e.into_inner());
                                    let _ = w.write_all(b"\x1b[1;1R").and_then(|_| w.flush());
                                    s = rest;
                                }
                                // nothing printed yet: keep watching
                                None if s.is_empty() => startup = Some(w),
                                None => {}
                            }
                        }
                        if !s.is_empty() {
                            sink_r(PtyEvent::Data { data: s });
                        }
                    }
                }
            }
            let rest = dec.finish();
            if !rest.is_empty() {
                sink_r(PtyEvent::Data { data: rest });
            }
            // the reader can also end because the terminal was killed: wait briefly for the exit code
            let mut code = None;
            for _ in 0..200 {
                if let Some(c) = *code_r.lock().unwrap_or_else(|e| e.into_inner()) {
                    code = c;
                    break;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            sink_r(PtyEvent::Exit { code });
        })
        .map_err(|e| e.to_string())?;

    // waiter: shell exit → record the code → close the pseudo console so the reader reaches EOF
    std::thread::Builder::new()
        .name(format!("rc-pty-wait-{id}"))
        .spawn(move || {
            let code = child.wait().ok().map(|s| s.exit_code() as i32);
            *exit_code.lock().unwrap_or_else(|e| e.into_inner()) = Some(code);
            alive.store(false, Ordering::SeqCst);
            // give ConPTY a moment to flush the last output to the pipe
            std::thread::sleep(Duration::from_millis(50));
            let (master, writer) = match lock().get_mut(&id) {
                Some(p) => {
                    p.info.alive = false;
                    (p.master.take(), p.writer.take())
                }
                None => (None, None),
            };
            // dropped outside the registry lock (closing a pseudo console can take a moment)
            drop(writer);
            drop(master);
        })
        .map_err(|e| e.to_string())?;
    Ok(id)
}

/// Write keystrokes / pasted text.
pub fn write(id: u32, data: &str) -> Result<(), String> {
    let w = lock().get(&id).and_then(|p| p.writer.clone()).ok_or_else(|| format!("Terminal {id} is not running"))?;
    let mut w = w.lock().unwrap_or_else(|e| e.into_inner());
    w.write_all(data.as_bytes()).and_then(|_| w.flush()).map_err(|e| format!("Terminal {id}: {e}"))
}

pub fn resize(id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let reg = lock();
    let p = reg.get(&id).ok_or_else(|| format!("No terminal {id}"))?;
    match &p.master {
        Some(m) => m.resize(PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 }).map_err(|e| e.to_string()),
        None => Ok(()), // exited: nothing to resize
    }
}

/// Kill the shell (if running) and forget the terminal. Unknown ids are fine.
pub fn kill(id: u32) -> Result<(), String> {
    let p = lock().remove(&id);
    if let Some(mut p) = p {
        if p.alive.load(Ordering::SeqCst) {
            let _ = p.killer.kill();
        }
        // closes the pseudo console; the reader then sends Exit
        drop(p.writer.take());
        drop(p.master.take());
    }
    Ok(())
}

pub fn list() -> Vec<PtyInfo> {
    let mut v: Vec<PtyInfo> = lock()
        .values()
        .map(|p| PtyInfo { alive: p.alive.load(Ordering::SeqCst), ..p.info.clone() })
        .collect();
    v.sort_by_key(|p| p.id);
    v
}

/// Kill every terminal (app exit).
pub fn kill_all() {
    let all: Vec<Pty> = lock().drain().map(|(_, p)| p).collect();
    drop(all); // Drop kills running shells
}

// ───────────────────────── commands

#[tauri::command]
pub async fn pty_open(root: String, cwd: Option<String>, shell: Option<String>, cols: u16, rows: u16, on_event: tauri::ipc::Channel<PtyEvent>) -> Result<u32, String> {
    let sink: Sink = Arc::new(move |ev| {
        let _ = on_event.send(ev);
    });
    blocking(move || open(&root, cwd.as_deref(), shell.as_deref(), cols, rows, sink)).await?
}

/// Sync on purpose (keystrokes; O(1) in memory apart from the pipe write).
#[tauri::command]
pub fn pty_write(id: u32, data: String) -> Result<(), String> {
    write(id, &data)
}

#[tauri::command]
pub async fn pty_resize(id: u32, cols: u16, rows: u16) -> Result<(), String> {
    blocking(move || resize(id, cols, rows)).await?
}

#[tauri::command]
pub async fn pty_kill(id: u32) -> Result<(), String> {
    blocking(move || kill(id)).await?
}

#[tauri::command]
pub async fn pty_list() -> Vec<PtyInfo> {
    list()
}
