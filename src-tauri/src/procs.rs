//! Shell commands (foreground with timeout, or background with polled output) and URL fetching.
//!
//! Windows: every spawned shell is put in its own Job Object created with `JOB_OBJECT_LIMIT_BREAKAWAY_OK`
//! and **without** `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Stop terminates the whole job (the shell and
//! everything it started) instantly with `TerminateJobObject`; a command that finishes on its own just
//! closes its job handle, so processes it deliberately detached (`Start-Process`, `start http://…`,
//! `code .`) keep running, as in v0.3.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::Command;

use crate::docs;
use crate::tools::{blocking, checked, file_index, rel, truncate, truncate_middle, ToolOutput, MAX_OUTPUT};

const BUFFER_CAP: usize = 400_000;

static NEXT_CALL_ID: AtomicU64 = AtomicU64::new(1);

fn next_call_id() -> String {
    format!("cmd-{}", NEXT_CALL_ID.fetch_add(1, Ordering::Relaxed))
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    pub id: String,
    pub label: String,
    pub program: String,
    pub available: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum CommandStreamEvent {
    Chunk { text: String },
}

pub(crate) type StreamSink = Arc<dyn Fn(CommandStreamEvent) -> bool + Send + Sync>;

struct Proc {
    pid: Option<u32>,
    command: String,
    output: Arc<Mutex<String>>,
    exit: Arc<Mutex<Option<Option<i32>>>>,
    started: Instant,
    background: bool,
    read_upto: usize,
    /// the process tree's job; dropped (handle closed, processes untouched) when the command ends
    job: Option<Arc<job::Job>>,
}

fn registry() -> &'static Mutex<HashMap<String, Proc>> {
    static R: OnceLock<Mutex<HashMap<String, Proc>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_registry() -> std::sync::MutexGuard<'static, HashMap<String, Proc>> {
    registry().lock().unwrap_or_else(|e| e.into_inner())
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
    let out = std::process::Command::new("where.exe")
        .arg(exe)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags_compat()
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && Path::new(l).is_file())
        .map(str::to_string)
}

#[cfg(windows)]
fn first_existing(candidates: &[PathBuf]) -> Option<String> {
    candidates.iter().find(|p| p.is_file()).map(|p| p.to_string_lossy().to_string())
}

#[cfg(windows)]
fn find_powershell() -> String {
    find_on_path("powershell.exe").unwrap_or_else(|| "powershell.exe".to_string())
}

#[cfg(windows)]
fn find_pwsh() -> Option<String> {
    if let Some(p) = find_on_path("pwsh.exe") {
        return Some(p);
    }
    let mut candidates = vec![
        PathBuf::from(r"C:\Program Files\PowerShell\7\pwsh.exe"),
        PathBuf::from(r"C:\Program Files\PowerShell\7-preview\pwsh.exe"),
    ];
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(PathBuf::from(pf).join("PowerShell").join("7").join("pwsh.exe"));
    }
    first_existing(&candidates)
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

#[cfg(windows)]
fn find_cmd() -> Option<String> {
    if let Ok(comspec) = std::env::var("COMSPEC") {
        if Path::new(&comspec).is_file() {
            return Some(comspec);
        }
    }
    find_on_path("cmd.exe").or_else(|| {
        let p = Path::new(r"C:\Windows\System32\cmd.exe");
        p.is_file().then(|| p.to_string_lossy().to_string())
    })
}

#[cfg(windows)]
fn find_wsl() -> Option<String> {
    find_on_path("wsl.exe").or_else(|| {
        let p = Path::new(r"C:\Windows\System32\wsl.exe");
        p.is_file().then(|| p.to_string_lossy().to_string())
    })
}

#[cfg(not(windows))]
fn find_on_path_unix(exe: &str) -> Option<String> {
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        let candidate = dir.join(exe);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }
    None
}

pub fn list_shells_sync() -> Vec<ShellInfo> {
    #[cfg(windows)]
    {
        let ps = find_powershell();
        let pwsh = find_pwsh();
        let git_bash = find_git_bash();
        let cmd = find_cmd();
        let wsl = find_wsl();
        vec![
            ShellInfo {
                id: "powershell".into(),
                label: "Windows PowerShell".into(),
                program: ps,
                available: true,
            },
            ShellInfo {
                id: "pwsh".into(),
                label: "PowerShell 7 (pwsh)".into(),
                available: pwsh.is_some(),
                program: pwsh.unwrap_or_else(|| "pwsh.exe".into()),
            },
            ShellInfo {
                id: "git-bash".into(),
                label: "Git Bash".into(),
                available: git_bash.is_some(),
                program: git_bash.unwrap_or_else(|| r"C:\Program Files\Git\bin\bash.exe".into()),
            },
            ShellInfo {
                id: "cmd".into(),
                label: "Command Prompt".into(),
                available: cmd.is_some(),
                program: cmd.unwrap_or_else(|| "cmd.exe".into()),
            },
            ShellInfo {
                id: "wsl".into(),
                label: "WSL".into(),
                available: wsl.is_some(),
                program: wsl.unwrap_or_else(|| "wsl.exe".into()),
            },
        ]
    }
    #[cfg(not(windows))]
    {
        let sh = find_on_path_unix("sh");
        let bash = find_on_path_unix("bash");
        let pwsh = find_on_path_unix("pwsh");
        vec![
            ShellInfo {
                id: "sh".into(),
                label: "POSIX Shell (sh)".into(),
                available: sh.is_some(),
                program: sh.unwrap_or_else(|| "/bin/sh".into()),
            },
            ShellInfo {
                id: "bash".into(),
                label: "Bash".into(),
                available: bash.is_some(),
                program: bash.unwrap_or_else(|| "bash".into()),
            },
            ShellInfo {
                id: "pwsh".into(),
                label: "PowerShell 7 (pwsh)".into(),
                available: pwsh.is_some(),
                program: pwsh.unwrap_or_else(|| "pwsh".into()),
            },
        ]
    }
}

#[tauri::command]
pub async fn list_shells() -> Vec<ShellInfo> {
    blocking(list_shells_sync).await.unwrap_or_else(|_| list_shells_sync())
}

fn build_shell_command(command: &str, shell_id: Option<&str>) -> Result<Command, String> {
    #[cfg(windows)]
    {
        let id = shell_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("powershell")
            .to_ascii_lowercase();
        match id.as_str() {
            "powershell" => {
                let mut c = Command::new(find_powershell());
                let script = format!(
                    "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; {command}"
                );
                c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script]);
                c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
                Ok(c)
            }
            "pwsh" => {
                let prog = find_pwsh().ok_or_else(|| "Shell 'pwsh' is not available on this system.".to_string())?;
                let mut c = Command::new(prog);
                let script = format!(
                    "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; {command}"
                );
                c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script]);
                c.creation_flags(0x0800_0000);
                Ok(c)
            }
            "git-bash" => {
                let prog = find_git_bash().ok_or_else(|| "Shell 'git-bash' is not available on this system.".to_string())?;
                let mut c = Command::new(prog);
                c.args(["-c", command]);
                c.env("CHERE_INVOKING", "1");
                c.creation_flags(0x0800_0000);
                Ok(c)
            }
            "cmd" => {
                let prog = find_cmd().unwrap_or_else(|| "cmd.exe".to_string());
                let mut c = Command::new(prog);
                c.args(["/D", "/S", "/C"]);
                c.raw_arg(format!("\"{command}\""));
                c.creation_flags(0x0800_0000);
                Ok(c)
            }
            "wsl" => {
                let prog = find_wsl().ok_or_else(|| "Shell 'wsl' is not available on this system.".to_string())?;
                let mut c = Command::new(prog);
                c.args(["--", "sh", "-c", command]);
                c.creation_flags(0x0800_0000);
                Ok(c)
            }
            other => Err(format!("Unsupported shell: {other}")),
        }
    }
    #[cfg(not(windows))]
    {
        let id = shell_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("sh")
            .to_ascii_lowercase();
        match id.as_str() {
            "sh" => {
                let mut c = Command::new("sh");
                c.args(["-lc", command]);
                Ok(c)
            }
            "bash" => {
                let mut c = Command::new("bash");
                c.args(["-lc", command]);
                Ok(c)
            }
            "pwsh" => {
                let prog = find_on_path_unix("pwsh").ok_or_else(|| "Shell 'pwsh' is not available on this system.".to_string())?;
                let mut c = Command::new(prog);
                c.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]);
                Ok(c)
            }
            other => Err(format!("Unsupported shell: {other}")),
        }
    }
}

/// Kill a process tree by pid without waiting for the killer (fallback when there is no job).
pub(crate) fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags_compat()
            .spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill").args(["-9", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    }
}

#[cfg(windows)]
trait NoWindow {
    fn creation_flags_compat(&mut self) -> &mut Self;
}
#[cfg(windows)]
impl NoWindow for std::process::Command {
    fn creation_flags_compat(&mut self) -> &mut Self {
        use std::os::windows::process::CommandExt;
        self.creation_flags(0x0800_0000)
    }
}

/// Windows Job Objects (one per spawned command). Other platforms: no jobs, Stop falls back to `kill`.
pub(crate) mod job {
    #[cfg(windows)]
    pub struct Job(isize);

    #[cfg(windows)]
    impl Job {
        /// Create a job that allows breakaway and does not kill on close, and put `process` in it.
        pub fn assign(process: std::os::windows::io::RawHandle) -> Option<Job> {
            use std::mem::{size_of, zeroed};
            use windows_sys::Win32::Foundation::CloseHandle;
            use windows_sys::Win32::System::JobObjects::*;
            unsafe {
                let h = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if h.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
                let ok = SetInformationJobObject(
                    h,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const core::ffi::c_void,
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 || AssignProcessToJobObject(h, process as _) == 0 {
                    CloseHandle(h);
                    return None;
                }
                Some(Job(h as isize))
            }
        }

        /// Kill every process in the job. Returns immediately.
        pub fn terminate(&self) -> bool {
            unsafe { windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0 as _, 1) != 0 }
        }
    }

    #[cfg(windows)]
    impl Drop for Job {
        fn drop(&mut self) {
            // closing the last handle leaves the processes running (no KILL_ON_JOB_CLOSE)
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0 as _);
            }
        }
    }

    #[cfg(not(windows))]
    pub struct Job;

    #[cfg(not(windows))]
    impl Job {
        pub fn terminate(&self) -> bool {
            false
        }
    }
}

#[cfg(windows)]
fn job_for(child: &tokio::process::Child) -> Option<Arc<job::Job>> {
    child.raw_handle().and_then(job::Job::assign).map(Arc::new)
}

#[cfg(not(windows))]
fn job_for(_child: &tokio::process::Child) -> Option<Arc<job::Job>> {
    None
}

/// Stop a process tree: terminate its job, or fall back to `taskkill /T /F` (spawned, not awaited).
fn stop_tree(job: Option<&job::Job>, pid: Option<u32>) {
    if job.map(|j| j.terminate()).unwrap_or(false) {
        return;
    }
    if let Some(p) = pid {
        kill_tree(p);
    }
}

fn pump<R: AsyncRead + Unpin + Send + 'static>(
    r: R,
    buf: Arc<Mutex<String>>,
    tag: &'static str,
    mut sink: Option<StreamSink>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = BufReader::new(r);
        let mut line = Vec::new();
        let mut pending = String::new();
        const FLUSH_BYTES: usize = 4096;
        const FLUSH_DELAY: Duration = Duration::from_millis(25);

        let flush = |pending: &mut String, sink: &mut Option<StreamSink>| {
            if pending.is_empty() {
                return;
            }
            let text = std::mem::take(pending);
            if let Some(s) = sink.as_ref() {
                if !s(CommandStreamEvent::Chunk { text }) {
                    *sink = None;
                }
            }
        };

        let push_line = |bytes: &[u8], buf: &Arc<Mutex<String>>, pending: &mut String, sink: &mut Option<StreamSink>| {
            let s = String::from_utf8_lossy(bytes);
            {
                let mut b = buf.lock().unwrap_or_else(|e| e.into_inner());
                b.push_str(tag);
                b.push_str(&s);
                if !s.ends_with('\n') {
                    b.push('\n');
                }
                if b.len() > BUFFER_CAP {
                    let cut = b.len() - BUFFER_CAP / 2;
                    let mut c = cut;
                    while !b.is_char_boundary(c) {
                        c += 1;
                    }
                    b.replace_range(..c, "[... earlier output dropped ...]\n");
                }
            }
            if sink.is_some() {
                pending.push_str(tag);
                pending.push_str(&s);
                if !s.ends_with('\n') {
                    pending.push('\n');
                }
                if pending.len() >= FLUSH_BYTES {
                    flush(pending, sink);
                }
            }
        };

        loop {
            let read_res = if !pending.is_empty() && sink.is_some() {
                match tokio::time::timeout(FLUSH_DELAY, reader.read_until(b'\n', &mut line)).await {
                    Ok(res) => res,
                    Err(_) => {
                        flush(&mut pending, &mut sink);
                        continue;
                    }
                }
            } else {
                reader.read_until(b'\n', &mut line).await
            };
            match read_res {
                Ok(0) | Err(_) => {
                    if !line.is_empty() {
                        push_line(&line, &buf, &mut pending, &mut sink);
                        line.clear();
                    }
                    flush(&mut pending, &mut sink);
                    break;
                }
                Ok(_) => {
                    push_line(&line, &buf, &mut pending, &mut sink);
                    line.clear();
                }
            }
        }
    })
}

pub(crate) async fn run_command_inner(
    root: String,
    command: String,
    cwd: Option<String>,
    timeout_seconds: Option<u64>,
    background: Option<bool>,
    id: String,
    allow_outside: Option<bool>,
    shell_id: Option<String>,
    sink: Option<StreamSink>,
) -> Result<ToolOutput, String> {
    let (dir, cwd_rel) = {
        let (root, cwd) = (root.clone(), cwd.clone());
        blocking(move || -> Result<_, String> {
            let dir = checked(&root, cwd.as_deref().unwrap_or("."), allow_outside.unwrap_or(false))?;
            if !dir.is_dir() {
                return Err(format!("Working directory does not exist: {}", dir.display()));
            }
            let r = rel(&root, &dir);
            Ok((dir, r))
        })
        .await??
    };
    let background = background.unwrap_or(false);
    let mut cmd = build_shell_command(&command, shell_id.as_deref())?;
    cmd.current_dir(&dir).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(!background);
    let mut child = cmd.spawn().map_err(|e| format!("Failed to start shell: {e}"))?;
    let pid = child.id();
    let job = job_for(&child);
    let output = Arc::new(Mutex::new(String::new()));
    let exit: Arc<Mutex<Option<Option<i32>>>> = Arc::new(Mutex::new(None));
    let out_pump = child.stdout.take().map(|o| pump(o, output.clone(), "", sink.clone()));
    let err_pump = child.stderr.take().map(|e| pump(e, output.clone(), "[stderr] ", sink));
    let started = Instant::now();
    lock_registry().insert(
        id.clone(),
        Proc { pid, command: command.clone(), output: output.clone(), exit: exit.clone(), started, background, read_upto: 0, job: job.clone() },
    );
    // commands may create, delete or rename files anywhere
    file_index::invalidate_all();

    if background {
        let (exit2, id2) = (exit.clone(), id.clone());
        tokio::spawn(async move {
            let status = child.wait().await.ok().and_then(|s| s.code());
            {
                let mut e = exit2.lock().unwrap_or_else(|e| e.into_inner());
                if e.is_none() {
                    *e = Some(status);
                }
            }
            // finished on its own: close the job handle, leaving anything it detached alive
            if let Some(p) = lock_registry().get_mut(&id2) {
                p.job = None;
            }
            file_index::invalidate_all();
        });
        // give it a moment so immediate errors / startup banners are visible
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let snapshot = output.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let done = *exit.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = lock_registry().get_mut(&id) {
            p.read_upto = snapshot.len();
        }
        let status = match done {
            Some(code) => format!("exited already with code {}", code.map(|c| c.to_string()).unwrap_or("?".into())),
            None => "running".into(),
        };
        return Ok(ToolOutput {
            text: format!(
                "Started background process id={id} (pid {}) in {cwd_rel}: {status}.\nUse command_output with this id to read new output, and kill_command to stop it.\n--- initial output ---\n{}",
                pid.map(|p| p.to_string()).unwrap_or("?".into()),
                if snapshot.trim().is_empty() { "(none yet)".to_string() } else { truncate_middle(&snapshot, 8000) }
            ),
            images: vec![],
            meta: Some(serde_json::json!({ "background": true, "id": id, "pid": pid })),
        });
    }

    let limit = Duration::from_secs(timeout_seconds.unwrap_or(120).clamp(1, 1800));
    let result = tokio::time::timeout(limit, child.wait()).await;
    let (code, timed_out) = match result {
        Ok(Ok(s)) => (s.code(), false),
        Ok(Err(e)) => {
            lock_registry().remove(&id);
            return Err(format!("Failed waiting for command: {e}"));
        }
        Err(_) => {
            stop_tree(job.as_deref(), pid);
            let _ = child.kill().await;
            (None, true)
        }
    };
    // let the output pumps drain (capped so detached grandchildren holding pipes never hang us)
    let _ = tokio::time::timeout(Duration::from_millis(150), async {
        if let Some(h) = out_pump {
            let _ = h.await;
        }
        if let Some(h) = err_pump {
            let _ = h.await;
        }
    })
    .await;
    // removing the entry drops the job handle (processes the command detached keep running)
    let killed = lock_registry().remove(&id).map(|p| p.exit.lock().unwrap_or_else(|e| e.into_inner()).is_some()).unwrap_or(false);
    drop(job);
    file_index::invalidate_all();
    let out = output.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let elapsed = started.elapsed().as_secs_f64();
    let status = if timed_out {
        format!("TIMED OUT after {}s and was killed", limit.as_secs())
    } else if killed {
        "stopped by user".into()
    } else {
        format!("exit code {}", code.map(|c| c.to_string()).unwrap_or("?".into()))
    };
    let body = if out.trim().is_empty() { "(no output)".to_string() } else { truncate_middle(&out, MAX_OUTPUT - 500) };
    Ok(ToolOutput {
        text: format!("$ {command}\n(cwd: {cwd_rel}; {status}; {elapsed:.1}s)\n{body}"),
        images: vec![],
        meta: Some(serde_json::json!({ "exit_code": code, "timed_out": timed_out, "seconds": elapsed })),
    })
}

#[tauri::command]
pub async fn run_command(
    root: String,
    command: String,
    cwd: Option<String>,
    timeout_seconds: Option<u64>,
    background: Option<bool>,
    id: String,
    allow_outside: Option<bool>,
    shell: Option<String>,
) -> Result<ToolOutput, String> {
    run_command_inner(root, command, cwd, timeout_seconds, background, id, allow_outside, shell, None).await
}

#[tauri::command]
pub async fn run_command_stream(
    root: String,
    command: String,
    cwd: Option<String>,
    timeout_seconds: Option<u64>,
    background: Option<bool>,
    call_id: Option<String>,
    allow_outside: Option<bool>,
    shell: Option<String>,
    on_event: tauri::ipc::Channel<CommandStreamEvent>,
) -> Result<ToolOutput, String> {
    let id = call_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(next_call_id);
    let sink: StreamSink = Arc::new(move |ev| on_event.send(ev).is_ok());
    run_command_inner(root, command, cwd, timeout_seconds, background, id, allow_outside, shell, Some(sink)).await
}

pub fn command_output_sync(id: &str, all: bool) -> Result<ToolOutput, String> {
    // copy what we need under the registry lock, format outside it
    let (out, from, command, status) = {
        let mut reg = lock_registry();
        let p = reg.get_mut(id).ok_or(format!("No process with id {id}. It may have finished and been cleaned up."))?;
        let out = p.output.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let mut from = if all { 0 } else { p.read_upto.min(out.len()) };
        while !out.is_char_boundary(from) {
            from -= 1;
        }
        p.read_upto = out.len();
        let status = match &*p.exit.lock().unwrap_or_else(|e| e.into_inner()) {
            Some(code) => format!("exited with code {}", code.map(|c| c.to_string()).unwrap_or("?".into())),
            None => format!("running for {:.0}s", p.started.elapsed().as_secs_f64()),
        };
        (out, from, p.command.clone(), status)
    };
    let new = &out[from..];
    Ok(ToolOutput::text(format!(
        "Process {id} ({command}) — {status}\n--- {} ---\n{}",
        if all { "full output" } else { "new output since last check" },
        if new.trim().is_empty() { "(nothing new)".into() } else { truncate_middle(new, MAX_OUTPUT - 500) }
    )))
}

#[tauri::command]
pub async fn command_output(id: String, all: Option<bool>) -> Result<ToolOutput, String> {
    command_output_sync(&id, all.unwrap_or(false))
}

/// Stop a command and its whole process tree. Never waits for the processes to die.
pub fn kill_command_sync(id: &str) -> Result<ToolOutput, String> {
    let (job, pid, command) = {
        let reg = lock_registry();
        let p = reg.get(id).ok_or(format!("No process with id {id}"))?;
        let mut exit = p.exit.lock().unwrap_or_else(|e| e.into_inner());
        if exit.is_some() {
            return Ok(ToolOutput::text(format!("Process {id} had already exited.")));
        }
        *exit = Some(None);
        (p.job.clone(), p.pid, p.command.clone())
    };
    // registry lock released before killing
    stop_tree(job.as_deref(), pid);
    Ok(ToolOutput::text(format!("Stopped process {id} ({command}).")))
}

#[tauri::command]
pub async fn kill_command(id: String) -> Result<ToolOutput, String> {
    blocking(move || kill_command_sync(&id)).await?
}

#[derive(serde::Serialize)]
pub struct ProcInfo {
    pub id: String,
    pub command: String,
    pub running: bool,
    pub background: bool,
    pub seconds: f64,
}

pub fn list_processes_sync() -> Vec<ProcInfo> {
    let reg = lock_registry();
    let mut v: Vec<ProcInfo> = reg
        .iter()
        .map(|(id, p)| ProcInfo {
            id: id.clone(),
            command: p.command.clone(),
            running: p.exit.lock().unwrap_or_else(|e| e.into_inner()).is_none(),
            background: p.background,
            seconds: p.started.elapsed().as_secs_f64(),
        })
        .collect();
    v.sort_by(|a, b| a.seconds.partial_cmp(&b.seconds).unwrap_or(std::cmp::Ordering::Equal));
    v
}

#[tauri::command]
pub async fn list_processes() -> Vec<ProcInfo> {
    list_processes_sync()
}

/// Terminate the process trees of background commands that are still running (called on app exit).
/// Foreground commands end with the app anyway (their shells are killed on drop).
/// P99 calls this on `RunEvent::Exit`.
#[allow(dead_code)] // wired by lib.rs (P99)
pub fn shutdown() {
    stop_background_where(|_| true);
}

/// Stop the running background commands whose id matches.
pub(crate) fn stop_background_where(matches: impl Fn(&str) -> bool) {
    let jobs: Vec<(Option<Arc<job::Job>>, Option<u32>)> = {
        let reg = lock_registry();
        reg.iter()
            .filter(|(id, p)| matches(id) && p.background && p.exit.lock().unwrap_or_else(|e| e.into_inner()).is_none())
            .map(|(_, p)| {
                *p.exit.lock().unwrap_or_else(|e| e.into_inner()) = Some(None);
                (p.job.clone(), p.pid)
            })
            .collect()
    };
    for (job, pid) in jobs {
        stop_tree(job.as_deref(), pid);
    }
}

const MAX_FETCH_BYTES: usize = 25 * 1024 * 1024;

fn fetch_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .redirect(reqwest::redirect::Policy::limited(5))
                .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) RouterChat/1.0")
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn is_blocked_fetch_host(host: &str) -> bool {
    let h = host.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if h.is_empty() || h == "localhost" || h.ends_with(".localhost") {
        return true;
    }
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() || v4.is_broadcast()
            }
            std::net::IpAddr::V6(v6) => {
                v6.is_loopback()
                    || v6.is_unspecified()
                    || (v6.segments()[0] & 0xffc0) == 0xfe80 // link-local
                    || (v6.segments()[0] & 0xfe00) == 0xfc00 // unique local
            }
        };
    }
    false
}

fn check_fetch_url(url: &reqwest::Url) -> Result<(), String> {
    match url.scheme() {
        "http" | "https" => {}
        _ => return Err("Only http(s) URLs are supported.".into()),
    }
    let host = url.host_str().unwrap_or("");
    if is_blocked_fetch_host(host) {
        return Err(format!("Fetching local or link-local address '{host}' is blocked for safety."));
    }
    Ok(())
}

async fn read_capped(mut res: reqwest::Response, limit: usize) -> Result<Vec<u8>, String> {
    if let Some(len) = res.content_length() {
        if len as usize > limit {
            return Err(format!("Response too large ({len} bytes, max {limit} bytes)."));
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
        if buf.len().saturating_add(chunk.len()) > limit {
            return Err(format!("Response exceeded the {} MB size limit.", limit / (1024 * 1024)));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

#[tauri::command]
pub async fn fetch_url(url: String, max_chars: Option<usize>, raw: Option<bool>) -> Result<ToolOutput, String> {
    let parsed = reqwest::Url::parse(&url).map_err(|e| format!("Invalid URL: {e}"))?;
    check_fetch_url(&parsed)?;
    let client = fetch_client()?;
    let res = client.get(parsed).send().await.map_err(|e| format!("Request failed: {e}"))?;
    check_fetch_url(res.url())?;
    let status = res.status();
    let ctype = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let final_url = res.url().to_string();
    let max = max_chars.unwrap_or(40_000).clamp(1000, MAX_OUTPUT);
    if ctype.starts_with("image/") {
        let bytes = read_capped(res, MAX_FETCH_BYTES).await?;
        let text = format!("Fetched image {final_url} ({ctype}, {} bytes), attached below.", bytes.len());
        let data_url = blocking(move || {
            use base64::Engine;
            format!("data:{ctype};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes))
        })
        .await?;
        return Ok(ToolOutput { text, images: vec![data_url], meta: None });
    }
    if ctype.contains("application/pdf") {
        let bytes = read_capped(res, MAX_FETCH_BYTES).await?;
        // PDF parsing is CPU-heavy: blocking pool
        return blocking(move || -> Result<ToolOutput, String> {
            static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
            let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let tmp = std::env::temp_dir().join(format!("routerchat-fetch-{}-{n}.pdf", std::process::id()));
            std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
            let text = docs::pdf_text(&tmp, max);
            let _ = std::fs::remove_file(&tmp);
            Ok(ToolOutput::text(truncate(format!("{final_url} (PDF, HTTP {status})\n{}", text?), max)))
        })
        .await?;
    }
    let bytes = read_capped(res, MAX_FETCH_BYTES).await?;
    let body = String::from_utf8_lossy(&bytes).into_owned();
    let html = ctype.contains("html") && !raw.unwrap_or(false);
    blocking(move || {
        let text = if html {
            let (title, t) = docs::html_to_text(&body);
            format!("{}\n{final_url} (HTTP {status})\n\n{t}", title.unwrap_or_default())
        } else {
            format!("{final_url} (HTTP {status}, {ctype})\n\n{body}")
        };
        ToolOutput::text(truncate(text, max))
    })
    .await
}
