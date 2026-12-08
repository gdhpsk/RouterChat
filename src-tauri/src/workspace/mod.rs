//! Workspace backend for the inspector panes: git (CLI), terminals (ConPTY), file preview, and
//! discarded-file backups.
//!
//! Self-contained module tree: no `crate::` paths, so it compiles both inside the app crate (wired by
//! `lib.rs`) and inside `tests/workspace_harness.rs` (`#[path]` include). Everything that touches the
//! disk or spawns a process runs on the blocking pool.

pub mod git;
pub mod preview;
pub mod pty;

#[allow(unused_imports)] // re-exported for lib.rs; unused in tests/workspace_harness.rs
pub use git::{git_worktree_add, git_worktree_list, git_worktree_remove, GitWorktree};
#[doc(hidden)]
#[allow(unused_imports)]
pub use git::{
    __cmd__git_worktree_add, __cmd__git_worktree_list, __cmd__git_worktree_remove,
    __tauri_command_name_git_worktree_add, __tauri_command_name_git_worktree_list,
    __tauri_command_name_git_worktree_remove,
};

#[cfg(test)]
mod tests;

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// Backups in `<root>\<yyyyMMdd-HHmmss>` older than this are pruned by `init`.
pub const BACKUP_MAX_AGE: Duration = Duration::from_secs(14 * 24 * 3600);

fn backup_root_slot() -> &'static Mutex<Option<PathBuf>> {
    static R: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(None))
}

/// Set the backup root to `<app data>\discarded` and prune backups older than 14 days (in the background,
/// so app start never waits on the disk). Called by P99 in `setup`.
pub fn init(app_data_dir: PathBuf) {
    let root = app_data_dir.join("discarded");
    set_backup_root(root.clone());
    let _ = std::thread::Builder::new().name("rc-prune-discarded".into()).spawn(move || {
        prune_backups(&root, BACKUP_MAX_AGE, SystemTime::now());
    });
}

/// Override the backup root (init and tests).
pub fn set_backup_root(root: PathBuf) {
    *backup_root_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some(root);
}

/// Where discarded untracked files go: `<app data>\discarded`, or `%TEMP%\RouterChat\discarded` before init.
pub fn backup_root() -> PathBuf {
    backup_root_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_else(|| std::env::temp_dir().join("RouterChat").join("discarded"))
}

/// Kill every terminal (app exit). Optional for P99: ConPTY children also end when the app's handles close.
pub fn shutdown() {
    pty::kill_all();
}

// ───────────────────────── time stamps (UTC; no date crate needed)

/// Days since 1970-01-01 → (year, month, day). Howard Hinnant's civil_from_days.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// (year, month, day) → days since 1970-01-01.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

/// `yyyyMMdd-HHmmss` (UTC) for a point in time.
pub fn stamp(t: SystemTime) -> String {
    let secs = t.duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let (y, mo, d) = civil_from_days(days);
    format!("{y:04}{mo:02}{d:02}-{:02}{:02}{:02}", rem / 3600, (rem % 3600) / 60, rem % 60)
}

/// Parse the `yyyyMMdd-HHmmss` prefix of a backup folder name (a `-N` suffix is allowed).
pub fn parse_stamp(name: &str) -> Option<SystemTime> {
    let b = name.as_bytes();
    if b.len() < 15 || b[8] != b'-' || !b[..8].iter().chain(&b[9..15]).all(u8::is_ascii_digit) {
        return None;
    }
    let num = |r: std::ops::Range<usize>| name[r].parse::<u32>().ok();
    let (y, mo, d) = (num(0..4)?, num(4..6)?, num(6..8)?);
    let (h, mi, s) = (num(9..11)?, num(11..13)?, num(13..15)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || s > 60 {
        return None;
    }
    let secs = days_from_civil(y as i64, mo, d) * 86_400 + (h * 3600 + mi * 60 + s) as i64;
    if secs < 0 {
        return None;
    }
    Some(UNIX_EPOCH + Duration::from_secs(secs as u64))
}

/// Remove backup folders whose time stamp is older than `max_age` (relative to `now`). Returns how many
/// were removed. Folders with other names are left alone.
pub fn prune_backups(root: &Path, max_age: Duration, now: SystemTime) -> usize {
    let Ok(rd) = fs::read_dir(root) else { return 0 };
    let mut n = 0;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(t) = parse_stamp(&name) else { continue };
        let old = now.duration_since(t).map(|age| age > max_age).unwrap_or(false);
        if old && e.file_type().map(|t| t.is_dir()).unwrap_or(false) && fs::remove_dir_all(e.path()).is_ok() {
            n += 1;
        }
    }
    n
}

// ───────────────────────── path helpers (duplicated from tools.rs on purpose: no `crate::` here)

fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub(crate) fn root_path(root: &str) -> PathBuf {
    dunce::canonicalize(root).unwrap_or_else(|_| PathBuf::from(root))
}

/// Component-wise, case-insensitive prefix test (Windows paths).
pub(crate) fn path_starts_with(p: &Path, prefix: &Path) -> bool {
    if p.starts_with(prefix) {
        return true;
    }
    PathBuf::from(p.to_string_lossy().to_lowercase()).starts_with(PathBuf::from(prefix.to_string_lossy().to_lowercase()))
}

/// Resolve `path` (absolute, or relative to the canonical root). Returns (absolute path, inside root?).
pub(crate) fn resolve_in(rootp: &Path, path: &str) -> (PathBuf, bool) {
    let raw = path.trim().trim_matches('"');
    let raw = if raw.is_empty() { "." } else { raw };
    let p = Path::new(raw);
    let joined = if p.is_absolute() { p.to_path_buf() } else { rootp.join(p) };
    let mut n = normalize(&joined);
    if let Ok(c) = dunce::canonicalize(&n) {
        n = c;
    }
    let inside = path_starts_with(&n, rootp);
    (n, inside)
}

/// Root-relative display path with forward slashes ("." for the root), absolute when outside.
pub(crate) fn rel_to(rootp: &Path, p: &Path) -> String {
    match p.strip_prefix(rootp) {
        Ok(r) if r.as_os_str().is_empty() => ".".into(),
        Ok(r) => r.to_string_lossy().replace('\\', "/"),
        Err(_) => {
            let (ls, lr) = (p.to_string_lossy().to_string(), rootp.to_string_lossy().to_string());
            if path_starts_with(p, rootp) && ls.len() >= lr.len() && ls.is_char_boundary(lr.len()) {
                let rest = ls[lr.len()..].trim_start_matches(['\\', '/']);
                return if rest.is_empty() { ".".into() } else { rest.replace('\\', "/") };
            }
            ls
        }
    }
}

/// Same shape as `resolve_path` (snake_case fields).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Resolved {
    pub path: String,
    pub rel: String,
    pub inside: bool,
    pub exists: bool,
    pub is_dir: bool,
}

/// Batch `resolve_path`: one IPC round trip for every path argument of a tool call.
pub fn preflight_paths_sync(root: &str, paths: &[String]) -> Vec<Resolved> {
    let rootp = root_path(root);
    paths
        .iter()
        .map(|path| {
            let (p, inside) = resolve_in(&rootp, path);
            let md = fs::metadata(&p).ok();
            Resolved {
                rel: rel_to(&rootp, &p),
                path: p.to_string_lossy().to_string(),
                inside,
                exists: md.is_some(),
                is_dir: md.map(|m| m.is_dir()).unwrap_or(false),
            }
        })
        .collect()
}

pub(crate) async fn blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f).await.map_err(|e| format!("Background task failed: {e}"))
}

#[tauri::command]
pub async fn preflight_paths(root: String, paths: Vec<String>) -> Result<Vec<Resolved>, String> {
    blocking(move || preflight_paths_sync(&root, &paths)).await
}
