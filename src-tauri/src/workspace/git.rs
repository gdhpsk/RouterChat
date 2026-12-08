//! Git through the `git` CLI (no libgit2): `-c core.quotepath=false`, porcelain v2 `-z` parsing,
//! `CREATE_NO_WINDOW`, a timeout and an output cap on every call. All commands run on the blocking pool.
//!
//! Paths: `GitFile.path` and every `paths`/`path` argument are relative to the **repository top**
//! (`GitStatus.root`), with forward slashes, exactly as git prints them. Absolute paths inside the
//! repository are accepted too.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};

use super::{backup_root, blocking, path_starts_with, root_path, stamp};

/// Unified diffs are capped at 2 MiB.
pub const DIFF_CAP: usize = 2 * 1024 * 1024;
const SHOW_CAP: usize = 16 * 1024 * 1024;
const STATUS_CAP: usize = 64 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);
const COMMIT_TIMEOUT: Duration = Duration::from_secs(300);
/// Name of the manifest written into each discard backup folder.
pub const MANIFEST: &str = ".routerchat-discard.json";

// ───────────────────────── types (§4.8)

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitFile {
    pub path: String,
    pub orig_path: Option<String>,
    pub index: String,
    pub worktree: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
    pub conflicted: bool,
    pub added: Option<u32>,
    pub removed: Option<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub git_available: bool,
    pub is_repo: bool,
    pub root: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub files: Vec<GitFile>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitDiff {
    pub text: String,
    pub truncated: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub short: String,
    pub subject: String,
    pub author: String,
    /// unix seconds
    pub date: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitCommitResult {
    pub hash: String,
    pub summary: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiscardResult {
    /// tracked paths restored from git
    pub reverted: Vec<String>,
    /// untracked (or newly added) paths moved into the backup folder
    pub moved: Vec<String>,
    /// absolute backup folder; pass to `git_restore_discarded`
    pub backup_dir: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktree {
    pub path: String,
    pub head: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub bare: bool,
    pub locked: bool,
    pub prunable: bool,
}

// ───────────────────────── running git

pub struct GitOut {
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
    /// stdout was cut at the cap (the process was stopped)
    pub truncated: bool,
}

impl GitOut {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
    /// git's own message for a failure (stderr, else stdout), never empty.
    pub fn error(&self) -> String {
        let e = self.stderr.trim();
        let msg = if e.is_empty() { self.text().trim().to_string() } else { e.to_string() };
        let msg = msg.lines().map(|l| l.strip_prefix("fatal: ").or_else(|| l.strip_prefix("error: ")).unwrap_or(l)).collect::<Vec<_>>().join("\n");
        if msg.is_empty() {
            format!("git failed (exit code {})", self.code.map(|c| c.to_string()).unwrap_or("?".into()))
        } else {
            msg
        }
    }
}

fn base_command(dir: &Path) -> Command {
    let mut c = Command::new("git");
    c.current_dir(dir)
        .args(["-c", "core.quotepath=false", "-c", "color.ui=false", "-c", "core.pager=cat"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GCM_INTERACTIVE", "never")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

/// Run `git <args>` in `dir`, feeding `stdin`, keeping at most `cap` bytes of stdout and stopping the
/// process when it runs longer than `timeout`. Blocking.
pub fn run_git(dir: &Path, args: &[&str], stdin: Option<&[u8]>, cap: usize, timeout: Duration) -> Result<GitOut, String> {
    let mut cmd = base_command(dir);
    cmd.args(args).stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "Git is not installed or not on PATH.".to_string()
        } else {
            format!("Could not start git: {e}")
        }
    })?;
    if let (Some(input), Some(mut si)) = (stdin, child.stdin.take()) {
        let data = input.to_vec();
        std::thread::spawn(move || {
            let _ = si.write_all(&data);
        });
    }
    let over = Arc::new(AtomicBool::new(false));
    let mut so = child.stdout.take().ok_or("no stdout")?;
    let over2 = over.clone();
    let out_t = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            match so.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if buf.len() + n > cap {
                        let take = cap - buf.len();
                        buf.extend_from_slice(&chunk[..take]);
                        over2.store(true, Ordering::SeqCst);
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                }
            }
        }
        buf
    });
    let mut se = child.stderr.take().ok_or("no stderr")?;
    let err_t = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match se.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if buf.len() < 64 * 1024 {
                        buf.extend_from_slice(&chunk[..n]);
                    }
                }
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    });
    let deadline = Instant::now() + timeout;
    let mut nap = Duration::from_millis(1);
    let mut timed_out = false;
    let code = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.code(),
            Ok(None) => {}
            Err(e) => return Err(format!("git failed: {e}")),
        }
        if over.load(Ordering::SeqCst) {
            let _ = child.kill();
            break child.wait().ok().and_then(|s| s.code());
        }
        if Instant::now() >= deadline {
            timed_out = true;
            let _ = child.kill();
            break child.wait().ok().and_then(|s| s.code());
        }
        std::thread::sleep(nap);
        nap = (nap * 2).min(Duration::from_millis(20));
    };
    let stdout = out_t.join().unwrap_or_default();
    let stderr = err_t.join().unwrap_or_default();
    if timed_out {
        return Err(format!("git {} timed out after {}s", args.first().copied().unwrap_or(""), timeout.as_secs()));
    }
    Ok(GitOut { code, stdout, stderr, truncated: over.load(Ordering::SeqCst) })
}

fn git(dir: &Path, args: &[&str]) -> Result<GitOut, String> {
    run_git(dir, args, None, STATUS_CAP, TIMEOUT)
}

/// `git` on PATH? Cached: `true` forever, `false` for a minute (the user may install it).
pub fn git_available() -> bool {
    static AVAIL: Mutex<Option<(bool, Instant)>> = Mutex::new(None);
    let mut a = AVAIL.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((ok, at)) = *a {
        if ok || at.elapsed() < Duration::from_secs(60) {
            return ok;
        }
    }
    let ok = run_git(&std::env::temp_dir(), &["--version"], None, 4096, Duration::from_secs(10)).map(|o| o.ok()).unwrap_or(false);
    *a = Some((ok, Instant::now()));
    ok
}

fn not_a_repo(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("not a git repository") || m.contains("must be run in a work tree") || m.contains("this operation must be run in a work tree")
}

/// Repository top of `root` (cached for a few seconds), or None when `root` is not inside a work tree.
/// Errors other than "not a repository" (e.g. git's "dubious ownership" refusal) are returned.
pub fn toplevel(root: &str) -> Result<Option<PathBuf>, String> {
    type Cache = Mutex<HashMap<PathBuf, (Instant, Option<PathBuf>)>>;
    static C: OnceLock<Cache> = OnceLock::new();
    let rootp = root_path(root);
    if !rootp.is_dir() {
        return Err(format!("Folder not found: {}", rootp.display()));
    }
    let cache = C.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((at, t)) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&rootp) {
        if at.elapsed() < Duration::from_secs(5) {
            return Ok(t.clone());
        }
    }
    let o = git(&rootp, &["rev-parse", "--show-toplevel"])?;
    let top = if o.ok() {
        let t = o.text().trim().to_string();
        if t.is_empty() {
            None
        } else {
            let p = PathBuf::from(if cfg!(windows) { t.replace('/', "\\") } else { t });
            Some(dunce::canonicalize(&p).unwrap_or(p))
        }
    } else if not_a_repo(&o.error()) {
        None
    } else {
        return Err(o.error());
    };
    // only positive answers are cached: a folder can become a repository (git init) at any time
    if top.is_some() {
        cache.lock().unwrap_or_else(|e| e.into_inner()).insert(rootp, (Instant::now(), top.clone()));
    }
    Ok(top)
}

fn require_top(root: &str) -> Result<PathBuf, String> {
    toplevel(root)?.ok_or_else(|| "This folder is not a git repository.".to_string())
}

/// Repository-relative path with forward slashes, validated (no escaping the repo, no empty paths).
pub fn repo_rel(top: &Path, path: &str) -> Result<String, String> {
    let raw = path.trim().trim_matches('"');
    if raw.is_empty() {
        return Err("Empty path".into());
    }
    let p = Path::new(raw);
    let rel = if p.is_absolute() {
        let n = dunce::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        if !path_starts_with(&n, top) {
            return Err(format!("{} is outside the repository", n.display()));
        }
        super::rel_to(top, &n)
    } else {
        raw.replace('\\', "/")
    };
    let mut parts: Vec<&str> = Vec::new();
    for c in rel.split('/') {
        match c {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return Err(format!("{path} is outside the repository"));
                }
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return Ok(".".into());
    }
    Ok(parts.join("/"))
}

fn repo_rels(top: &Path, paths: &[String]) -> Result<Vec<String>, String> {
    paths.iter().map(|p| repo_rel(top, p)).collect()
}

fn with_paths<'a>(args: &[&'a str], paths: &'a [String]) -> Vec<&'a str> {
    let mut v: Vec<&str> = args.to_vec();
    v.push("--");
    v.extend(paths.iter().map(String::as_str));
    v
}

fn has_head(top: &Path) -> bool {
    git(top, &["rev-parse", "--verify", "-q", "HEAD"]).map(|o| o.ok()).unwrap_or(false)
}

// ───────────────────────── parsing (pure)

#[derive(Debug, Default, PartialEq, Clone)]
pub struct BranchInfo {
    /// commit id, None on an unborn branch ("(initial)")
    pub oid: Option<String>,
    /// branch name, None when detached
    pub head: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
}

fn xy_file(path: String, orig: Option<String>, xy: &str) -> GitFile {
    let mut c = xy.chars();
    let x = c.next().unwrap_or('.');
    let y = c.next().unwrap_or('.');
    GitFile { path, orig_path: orig, index: x.to_string(), worktree: y.to_string(), staged: x != '.', unstaged: y != '.', ..Default::default() }
}

/// Parse `git status --porcelain=v2 -z --branch` output.
pub fn parse_status_v2(out: &[u8]) -> (BranchInfo, Vec<GitFile>) {
    let mut b = BranchInfo::default();
    let mut files = Vec::new();
    let tokens: Vec<String> = out.split(|c| *c == 0).map(|t| String::from_utf8_lossy(t).into_owned()).collect();
    let mut i = 0;
    while i < tokens.len() {
        let t = &tokens[i];
        i += 1;
        if t.is_empty() {
            continue;
        }
        if let Some(h) = t.strip_prefix("# ") {
            let (k, v) = h.split_once(' ').unwrap_or((h, ""));
            match k {
                "branch.oid" => b.oid = (v != "(initial)").then(|| v.to_string()),
                "branch.head" => b.head = (v != "(detached)").then(|| v.to_string()),
                "branch.upstream" => b.upstream = Some(v.to_string()),
                "branch.ab" => {
                    for part in v.split_whitespace() {
                        if let Some(n) = part.strip_prefix('+') {
                            b.ahead = n.parse().unwrap_or(0);
                        } else if let Some(n) = part.strip_prefix('-') {
                            b.behind = n.parse().unwrap_or(0);
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        match t.as_bytes()[0] {
            b'1' => {
                // 1 XY sub mH mI mW hH hI path
                let f: Vec<&str> = t.splitn(9, ' ').collect();
                if f.len() == 9 {
                    files.push(xy_file(f[8].to_string(), None, f[1]));
                }
            }
            b'2' => {
                // 2 XY sub mH mI mW hH hI Xscore path NUL origPath
                let f: Vec<&str> = t.splitn(10, ' ').collect();
                let orig = tokens.get(i).cloned();
                i += 1;
                if f.len() == 10 {
                    files.push(xy_file(f[9].to_string(), orig, f[1]));
                }
            }
            b'u' => {
                // u XY sub m1 m2 m3 mW h1 h2 h3 path
                let f: Vec<&str> = t.splitn(11, ' ').collect();
                if f.len() == 11 {
                    let mut g = xy_file(f[10].to_string(), None, f[1]);
                    g.conflicted = true;
                    g.staged = false;
                    g.unstaged = true;
                    files.push(g);
                }
            }
            b'?' => {
                if let Some(p) = t.strip_prefix("? ") {
                    files.push(GitFile { path: p.to_string(), index: "?".into(), worktree: "?".into(), unstaged: true, untracked: true, ..Default::default() });
                }
            }
            _ => {} // "! ignored" and anything newer
        }
    }
    (b, files)
}

fn num(s: &str) -> Option<u32> {
    s.parse().ok() // "-" for binary files → None
}

/// Parse `git diff --numstat -z`: path → (added, removed). Renames are keyed by their new path.
pub fn parse_numstat_z(out: &[u8]) -> HashMap<String, (Option<u32>, Option<u32>)> {
    let mut m = HashMap::new();
    let tokens: Vec<String> = out.split(|c| *c == 0).map(|t| String::from_utf8_lossy(t).into_owned()).collect();
    let mut i = 0;
    while i < tokens.len() {
        let t = tokens[i].trim_start_matches('\n');
        i += 1;
        if t.is_empty() {
            continue;
        }
        let mut f = t.splitn(3, '\t');
        let (a, r, p) = (f.next().unwrap_or(""), f.next().unwrap_or(""), f.next().unwrap_or(""));
        let path = if p.is_empty() {
            // rename: "a\tr\t" NUL old NUL new
            i += 2;
            tokens.get(i - 1).cloned().unwrap_or_default()
        } else {
            p.to_string()
        };
        if !path.is_empty() {
            m.insert(path, (num(a), num(r)));
        }
    }
    m
}

/// Parse `git log --format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1e`.
pub fn parse_log(out: &str) -> Vec<GitCommit> {
    out.split('\u{1e}')
        .filter_map(|rec| {
            let rec = rec.trim_matches(['\n', '\r']);
            if rec.is_empty() {
                return None;
            }
            let f: Vec<&str> = rec.split('\u{1f}').collect();
            if f.len() < 5 {
                return None;
            }
            Some(GitCommit { hash: f[0].into(), short: f[1].into(), subject: f[2].into(), author: f[3].into(), date: f[4].trim().parse().unwrap_or(0) })
        })
        .collect()
}

/// Cut text at the last line break at or before `cap` bytes.
fn cap_text(mut s: String, cap: usize) -> (String, bool) {
    if s.len() <= cap {
        return (s, false);
    }
    let mut cut = cap;
    while !s.is_char_boundary(cut) {
        cut -= 1;
    }
    if let Some(nl) = s[..cut].rfind('\n') {
        cut = nl + 1;
    }
    s.truncate(cut);
    (s, true)
}

// ───────────────────────── status

fn count_lines(p: &Path) -> Option<u32> {
    let md = fs::metadata(p).ok()?;
    if !md.is_file() || md.len() > 1024 * 1024 {
        return None;
    }
    let bytes = fs::read(p).ok()?;
    if bytes.iter().take(8192).any(|b| *b == 0) {
        return None;
    }
    let n = bytes.iter().filter(|b| **b == b'\n').count() + usize::from(!bytes.is_empty() && !bytes.ends_with(b"\n"));
    Some(n as u32)
}

pub fn status_sync(root: &str) -> Result<GitStatus, String> {
    if !root_path(root).is_dir() {
        return Err(format!("Folder not found: {root}"));
    }
    if !git_available() {
        return Ok(GitStatus::default());
    }
    let Some(top) = toplevel(root)? else {
        return Ok(GitStatus { git_available: true, ..Default::default() });
    };
    let o = git(&top, &["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"])?;
    if !o.ok() {
        return Err(o.error());
    }
    let (b, mut files) = parse_status_v2(&o.stdout);

    // +/− per file: against HEAD (staged and unstaged together); unborn branch: index + worktree
    let mut stats: HashMap<String, (Option<u32>, Option<u32>)> = HashMap::new();
    if !files.is_empty() {
        let runs: Vec<Vec<&str>> = if b.oid.is_some() {
            vec![vec!["diff", "HEAD", "--numstat", "-z", "-M", "--no-ext-diff", "--no-color"]]
        } else {
            vec![vec!["diff", "--cached", "--numstat", "-z", "--no-ext-diff", "--no-color"], vec!["diff", "--numstat", "-z", "--no-ext-diff", "--no-color"]]
        };
        for args in runs {
            if let Ok(o) = git(&top, &args) {
                if o.ok() {
                    for (k, (a, r)) in parse_numstat_z(&o.stdout) {
                        let e = stats.entry(k).or_insert((Some(0), Some(0)));
                        e.0 = e.0.zip(a).map(|(x, y)| x + y);
                        e.1 = e.1.zip(r).map(|(x, y)| x + y);
                    }
                }
            }
        }
    }
    let mut untracked_counted = 0;
    for f in files.iter_mut() {
        if f.untracked {
            if untracked_counted < 500 {
                untracked_counted += 1;
                f.added = count_lines(&top.join(&f.path));
                f.removed = f.added.map(|_| 0);
            }
        } else if let Some((a, r)) = stats.get(&f.path) {
            f.added = *a;
            f.removed = *r;
        }
    }
    Ok(GitStatus {
        git_available: true,
        is_repo: true,
        root: Some(top.to_string_lossy().to_string()),
        branch: b.head,
        upstream: b.upstream,
        ahead: b.ahead,
        behind: b.behind,
        files,
    })
}

#[tauri::command]
pub async fn git_status(root: String) -> Result<GitStatus, String> {
    blocking(move || status_sync(&root)).await?
}

// ───────────────────────── diff

fn is_tracked(top: &Path, rel: &str) -> bool {
    git(top, &["--literal-pathspecs", "ls-files", "--error-unmatch", "--", rel]).map(|o| o.ok()).unwrap_or(false)
}

pub fn diff_sync(root: &str, path: Option<&str>, staged: bool, context: Option<u32>) -> Result<GitDiff, String> {
    let top = require_top(root)?;
    let ctx = format!("-U{}", context.unwrap_or(3).min(100_000));
    let rel = match path {
        Some(p) if !p.trim().is_empty() => Some(repo_rel(&top, p)?),
        _ => None,
    };
    let o = match &rel {
        // untracked file: diff against nothing so it shows as all-added
        Some(r) if !staged && r != "." && top.join(r).is_file() && !is_tracked(&top, r) => {
            let o = run_git(&top, &["diff", "--no-color", "--no-ext-diff", "--no-index", &ctx, "--", "/dev/null", r], None, DIFF_CAP + 1, TIMEOUT)?;
            if !(o.code == Some(0) || o.code == Some(1) || o.truncated) {
                return Err(o.error());
            }
            o
        }
        _ => {
            let mut args = vec!["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", ctx.as_str()];
            if staged {
                args.push("--cached");
            }
            if let Some(r) = &rel {
                args.push("--");
                args.push(r);
            }
            let o = run_git(&top, &args, None, DIFF_CAP + 1, TIMEOUT)?;
            if !o.ok() && !o.truncated {
                return Err(o.error());
            }
            o
        }
    };
    let (text, cut) = cap_text(o.text(), DIFF_CAP);
    Ok(GitDiff { text, truncated: cut || o.truncated })
}

#[tauri::command]
pub async fn git_diff(root: String, path: Option<String>, staged: bool, context: Option<u32>) -> Result<GitDiff, String> {
    blocking(move || diff_sync(&root, path.as_deref(), staged, context)).await?
}

// ───────────────────────── stage / unstage

pub fn stage_sync(root: &str, paths: &[String]) -> Result<(), String> {
    let top = require_top(root)?;
    if paths.is_empty() {
        return Ok(());
    }
    let rels = repo_rels(&top, paths)?;
    let o = git(&top, &with_paths(&["--literal-pathspecs", "add", "-A"], &rels))?;
    if o.ok() {
        Ok(())
    } else {
        Err(o.error())
    }
}

#[tauri::command]
pub async fn git_stage(root: String, paths: Vec<String>) -> Result<(), String> {
    blocking(move || stage_sync(&root, &paths)).await?
}

fn unstage_rels(top: &Path, rels: &[String]) -> Result<(), String> {
    if rels.is_empty() {
        return Ok(());
    }
    let o = if has_head(top) {
        let o = git(top, &with_paths(&["--literal-pathspecs", "restore", "--staged"], rels))?;
        if !o.ok() && o.error().contains("is not a git command") {
            git(top, &with_paths(&["--literal-pathspecs", "reset", "-q", "HEAD"], rels))?
        } else {
            o
        }
    } else {
        // unborn branch: there is no HEAD to restore from; drop the paths from the index
        git(top, &with_paths(&["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--ignore-unmatch"], rels))?
    };
    if o.ok() {
        Ok(())
    } else {
        Err(o.error())
    }
}

pub fn unstage_sync(root: &str, paths: &[String]) -> Result<(), String> {
    let top = require_top(root)?;
    let rels = repo_rels(&top, paths)?;
    unstage_rels(&top, &rels)
}

#[tauri::command]
pub async fn git_unstage(root: String, paths: Vec<String>) -> Result<(), String> {
    blocking(move || unstage_sync(&root, &paths)).await?
}

// ───────────────────────── discard (with backups) and restore

#[derive(Serialize, Deserialize, Default)]
struct Manifest {
    /// absolute folder the relative paths belong to (the repository top)
    base: String,
    files: Vec<String>,
    created: String,
}

/// Move a file, falling back to copy + delete across volumes.
pub fn move_any(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(p) = to.parent() {
        fs::create_dir_all(p)?;
    }
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) => {
            if from.is_dir() {
                return Err(e);
            }
            fs::copy(from, to)?;
            fs::remove_file(from)
        }
    }
}

/// A new, empty `<backup root>\<yyyyMMdd-HHmmss>[-N]` folder.
fn new_backup_dir() -> Result<PathBuf, String> {
    let root = backup_root();
    fs::create_dir_all(&root).map_err(|e| format!("Cannot create the backup folder {}: {e}", root.display()))?;
    let base = stamp(SystemTime::now());
    for n in 1..1000 {
        let name = if n == 1 { base.clone() } else { format!("{base}-{n}") };
        let d = root.join(&name);
        match fs::create_dir(&d) {
            Ok(()) => return Ok(d),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Cannot create the backup folder {}: {e}", d.display())),
        }
    }
    Err("Cannot create a backup folder".into())
}

fn rel_to_native(rel: &str) -> PathBuf {
    rel.split('/').filter(|s| !s.is_empty()).collect()
}

pub fn discard_sync(root: &str, paths: &[String]) -> Result<DiscardResult, String> {
    let top = require_top(root)?;
    if paths.is_empty() {
        return Ok(DiscardResult::default());
    }
    let rels = repo_rels(&top, paths)?;
    let o = git(&top, &with_paths(&["--literal-pathspecs", "status", "--porcelain=v2", "-z", "--untracked-files=all"], &rels))?;
    if !o.ok() {
        return Err(o.error());
    }
    let (_, files) = parse_status_v2(&o.stdout);
    let conflicted: Vec<&str> = files.iter().filter(|f| f.conflicted).map(|f| f.path.as_str()).collect();
    if !conflicted.is_empty() {
        return Err(format!("Resolve the merge conflict first: {}", conflicted.join(", ")));
    }

    let mut restore: Vec<String> = Vec::new(); // tracked: back to HEAD
    let mut unstage: Vec<String> = Vec::new(); // added to the index but not in HEAD
    let mut moves: Vec<String> = Vec::new(); // files to move into the backup
    for f in &files {
        if f.untracked {
            moves.push(f.path.clone());
        } else if f.index == "A" {
            unstage.push(f.path.clone());
            moves.push(f.path.clone());
        } else if f.index == "R" || f.index == "C" {
            // the new path isn't in HEAD: keep it in the backup; a rename's old path comes back from HEAD
            unstage.push(f.path.clone());
            moves.push(f.path.clone());
            if f.index == "R" {
                if let Some(o) = &f.orig_path {
                    restore.push(o.clone());
                }
            }
        } else {
            restore.push(f.path.clone());
        }
    }

    let mut result = DiscardResult::default();
    // 1. unstage new files (keeps them on disk)
    unstage_rels(&top, &unstage)?;
    // 2. move untracked / new files into the backup
    let existing: Vec<String> = moves.into_iter().filter(|r| top.join(rel_to_native(r)).exists()).collect();
    if !existing.is_empty() {
        let dir = new_backup_dir()?;
        let mut moved = Vec::new();
        let mut failed = Vec::new();
        for r in &existing {
            match move_any(&top.join(rel_to_native(r)), &dir.join(rel_to_native(r))) {
                Ok(()) => moved.push(r.clone()),
                Err(e) => failed.push(format!("{r}: {e}")),
            }
        }
        let manifest = Manifest { base: top.to_string_lossy().to_string(), files: moved.clone(), created: stamp(SystemTime::now()) };
        let _ = fs::write(dir.join(MANIFEST), serde_json::to_vec_pretty(&manifest).unwrap_or_default());
        if moved.is_empty() {
            let _ = fs::remove_dir_all(&dir);
        } else {
            result.backup_dir = Some(dir.to_string_lossy().to_string());
        }
        result.moved = moved;
        if !failed.is_empty() {
            return Err(format!(
                "Some files could not be moved to the backup folder{}:\n{}",
                result.backup_dir.as_ref().map(|d| format!(" ({d})")).unwrap_or_default(),
                failed.join("\n")
            ));
        }
    }
    // 3. tracked files back to HEAD (index and working tree)
    if !restore.is_empty() {
        let o = git(&top, &with_paths(&["--literal-pathspecs", "restore", "--staged", "--worktree"], &restore))?;
        let o = if !o.ok() && o.error().contains("is not a git command") { git(&top, &with_paths(&["--literal-pathspecs", "checkout", "HEAD"], &restore))? } else { o };
        if !o.ok() {
            return Err(o.error());
        }
        result.reverted = restore;
    }
    Ok(result)
}

#[tauri::command]
pub async fn git_discard(root: String, paths: Vec<String>) -> Result<DiscardResult, String> {
    blocking(move || discard_sync(&root, &paths)).await?
}

fn collect_files(dir: &Path, base: &Path, out: &mut Vec<String>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            collect_files(&p, base, out);
        } else if let Ok(r) = p.strip_prefix(base) {
            let r = r.to_string_lossy().replace('\\', "/");
            if r != MANIFEST {
                out.push(r);
            }
        }
    }
}

pub fn restore_discarded_sync(root: &str, backup_dir: &str) -> Result<Vec<String>, String> {
    let broot = dunce::canonicalize(backup_root()).map_err(|_| "There are no discarded files to restore.".to_string())?;
    let bd = dunce::canonicalize(backup_dir).map_err(|_| format!("Backup folder not found: {backup_dir}"))?;
    if !path_starts_with(&bd, &broot) || bd == broot {
        return Err(format!("Not a discard backup folder: {}", bd.display()));
    }
    let manifest: Option<Manifest> = fs::read(bd.join(MANIFEST)).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let base = match manifest.as_ref().map(|m| PathBuf::from(&m.base)).filter(|b| b.is_dir()) {
        Some(b) => b,
        None => match toplevel(root) {
            Ok(Some(t)) => t,
            _ => root_path(root),
        },
    };
    let mut files = Vec::new();
    collect_files(&bd, &bd, &mut files);
    files.sort();
    let conflicts: Vec<&String> = files.iter().filter(|r| base.join(rel_to_native(r)).exists()).collect();
    if !conflicts.is_empty() {
        return Err(format!(
            "Not restored: these files exist again and would be overwritten: {}",
            conflicts.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ")
        ));
    }
    let mut restored = Vec::new();
    let mut failed = Vec::new();
    for r in &files {
        match move_any(&bd.join(rel_to_native(r)), &base.join(rel_to_native(r))) {
            Ok(()) => restored.push(r.clone()),
            Err(e) => failed.push(format!("{r}: {e}")),
        }
    }
    if failed.is_empty() {
        let _ = fs::remove_dir_all(&bd);
        Ok(restored)
    } else {
        Err(format!("Restored {} file(s); these could not be moved back:\n{}", restored.len(), failed.join("\n")))
    }
}

#[tauri::command]
pub async fn git_restore_discarded(root: String, backup_dir: String) -> Result<Vec<String>, String> {
    blocking(move || restore_discarded_sync(&root, &backup_dir)).await?
}

// ───────────────────────── commit / log / show

pub fn commit_sync(root: &str, message: &str) -> Result<GitCommitResult, String> {
    let top = require_top(root)?;
    let msg = message.trim();
    if msg.is_empty() {
        return Err("Write a commit message first.".into());
    }
    let o = run_git(&top, &["commit", "-F", "-"], Some(msg.as_bytes()), 1024 * 1024, COMMIT_TIMEOUT)?;
    if !o.ok() {
        return Err(o.error());
    }
    let l = git(&top, &["log", "-1", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1e"])?;
    let c = parse_log(&l.text()).into_iter().next().ok_or_else(|| "Committed, but the new commit could not be read.".to_string())?;
    let out = o.text();
    let stat = out.lines().map(str::trim).find(|l| l.contains("changed")).unwrap_or("");
    let summary = if stat.is_empty() { format!("{} {}", c.short, c.subject) } else { format!("{} {} — {stat}", c.short, c.subject) };
    Ok(GitCommitResult { hash: c.hash, summary })
}

#[tauri::command]
pub async fn git_commit(root: String, message: String) -> Result<GitCommitResult, String> {
    blocking(move || commit_sync(&root, &message)).await?
}

pub fn log_sync(root: &str, limit: Option<u32>) -> Result<Vec<GitCommit>, String> {
    let top = require_top(root)?;
    if !has_head(&top) {
        return Ok(Vec::new());
    }
    let n = format!("-n{}", limit.unwrap_or(50).clamp(1, 1000));
    let o = git(&top, &["log", &n, "--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1e"])?;
    if !o.ok() {
        return Err(o.error());
    }
    Ok(parse_log(&o.text()))
}

#[tauri::command]
pub async fn git_log(root: String, limit: Option<u32>) -> Result<Vec<GitCommit>, String> {
    blocking(move || log_sync(&root, limit)).await?
}

/// Content of `path` at `rev` ("" or ":" = the index), or None when it doesn't exist there.
pub fn show_sync(root: &str, path: &str, rev: &str) -> Result<Option<String>, String> {
    let top = require_top(root)?;
    let rel = repo_rel(&top, path)?;
    let rev = rev.trim();
    if rev.starts_with('-') || rev.contains(':') && rev != ":" || rev.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("Invalid revision: {rev}"));
    }
    let object = if rev.is_empty() || rev == ":" { format!(":{rel}") } else { format!("{rev}:{rel}") };
    let o = run_git(&top, &["cat-file", "--filters", &object], None, SHOW_CAP + 1, TIMEOUT)?;
    if o.truncated {
        return Err(format!("{rel} is too large to show (over {} MB)", SHOW_CAP / (1024 * 1024)));
    }
    if !o.ok() {
        let e = o.error();
        let l = e.to_lowercase();
        if l.contains("does not exist") || l.contains("not a valid object") || l.contains("invalid object name") || l.contains("exists on disk, but not in") || l.contains("bad revision") || l.contains("unknown revision") {
            return Ok(None);
        }
        return Err(e);
    }
    if o.stdout.iter().take(8192).any(|b| *b == 0) {
        return Err(format!("{rel} is a binary file"));
    }
    let s = String::from_utf8(o.stdout).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    Ok(Some(s.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(s)))
}

#[tauri::command]
pub async fn git_show(root: String, path: String, rev: String) -> Result<Option<String>, String> {
    blocking(move || show_sync(&root, &path, &rev)).await?
}

// ───────────────────────── worktrees

/// Parse `git worktree list --porcelain` output. First entry is always the main worktree.
pub fn parse_worktree_list(out: &str) -> Vec<GitWorktree> {
    let mut list = Vec::new();
    let mut cur: Option<GitWorktree> = None;

    let finish = |cur: &mut Option<GitWorktree>, list: &mut Vec<GitWorktree>| {
        if let Some(mut wt) = cur.take() {
            if !wt.path.is_empty() {
                wt.is_main = list.is_empty();
                list.push(wt);
            }
        }
    };

    for raw_line in out.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            finish(&mut cur, &mut list);
            continue;
        }
        if let Some(p) = line.strip_prefix("worktree ") {
            finish(&mut cur, &mut list);
            cur = Some(GitWorktree {
                path: p.to_string(),
                ..Default::default()
            });
            continue;
        }
        let Some(wt) = cur.as_mut() else {
            continue;
        };
        if let Some(h) = line.strip_prefix("HEAD ") {
            wt.head = h.trim().to_string();
        } else if let Some(b) = line.strip_prefix("branch ") {
            let b = b.trim();
            wt.branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b).to_string());
        } else if line == "detached" {
            wt.branch = None;
        } else if line == "bare" {
            wt.bare = true;
        } else if line == "locked" || line.starts_with("locked ") {
            wt.locked = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            wt.prunable = true;
        }
    }
    finish(&mut cur, &mut list);
    list
}

fn normalize_wt_path(p: &str) -> PathBuf {
    let native = if cfg!(windows) { p.replace('/', "\\") } else { p.to_string() };
    let pb = PathBuf::from(native);
    dunce::canonicalize(&pb).unwrap_or(pb)
}

fn same_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    #[cfg(windows)]
    {
        a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn validate_branch_name(branch: &str) -> Result<String, String> {
    let b = branch.trim();
    if b.is_empty() {
        return Err("Branch name cannot be empty.".into());
    }
    if b.starts_with('-')
        || b.starts_with('/')
        || b.ends_with('/')
        || b.ends_with('.')
        || b.ends_with(".lock")
        || b.contains("..")
        || b.contains("//")
        || b.contains("@{")
        || b.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '\\' | '~' | '^' | ':' | '?' | '*' | '['))
    {
        return Err(format!("Invalid branch name: {b}"));
    }
    Ok(b.to_string())
}

fn sanitize_branch_for_dir(branch: &str) -> Result<String, String> {
    let mut out = String::with_capacity(branch.len());
    let mut prev_dash = false;
    for c in branch.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '.' {
            out.push(c);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let clean = out.trim_matches(|c| c == '-' || c == '.').to_string();
    if clean.is_empty() || clean.contains("..") {
        return Err(format!("Branch name cannot be mapped to a safe folder name: {branch}"));
    }
    let upper = clean.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or("");
    if matches!(
        stem,
        "CON" | "PRN" | "AUX" | "NUL" | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    ) {
        return Err(format!("Branch name resolves to a reserved folder name: {branch}"));
    }
    Ok(clean)
}

fn validate_worktree_path(top: &Path, raw: &str) -> Result<PathBuf, String> {
    let raw = raw.trim().trim_matches('"');
    if raw.is_empty() {
        return Err("Worktree path cannot be empty.".into());
    }
    if raw.starts_with('-') || raw.chars().any(|c| c.is_control() || c == '\0') {
        return Err(format!("Unsafe worktree path: {raw}"));
    }
    let p = Path::new(raw);
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => {
                return Err(format!("Worktree path cannot contain '..': {raw}"));
            }
            std::path::Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.chars().any(|ch| matches!(ch, '<' | '>' | '|' | '?' | '*' | '"' | ':')) {
                    return Err(format!("Unsafe characters in worktree path: {raw}"));
                }
            }
            _ => {}
        }
    }
    let full = if p.is_absolute() { p.to_path_buf() } else { top.join(p) };
    Ok(full)
}

fn branch_exists(top: &Path, branch: &str) -> bool {
    git(top, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")])
        .map(|o| o.ok())
        .unwrap_or(false)
}

pub fn worktree_list_sync(root: &str) -> Result<Vec<GitWorktree>, String> {
    let top = require_top(root)?;
    let o = git(&top, &["worktree", "list", "--porcelain"])?;
    if !o.ok() {
        return Err(o.error());
    }
    let mut list = parse_worktree_list(&o.text());
    for wt in &mut list {
        wt.path = normalize_wt_path(&wt.path).to_string_lossy().to_string();
    }
    Ok(list)
}

pub fn worktree_add_sync(
    root: &str,
    branch: &str,
    path: Option<&str>,
    create_branch: Option<bool>,
) -> Result<GitWorktree, String> {
    let top = require_top(root)?;
    let branch = validate_branch_name(branch)?;
    let existing = worktree_list_sync(root)?;
    let base_repo = existing
        .iter()
        .find(|w| w.is_main)
        .map(|w| PathBuf::from(&w.path))
        .unwrap_or_else(|| top.clone());

    let target = match path.map(str::trim).filter(|p| !p.is_empty()) {
        Some(p) => validate_worktree_path(&top, p)?,
        None => {
            let sanitized = sanitize_branch_for_dir(&branch)?;
            let parent = base_repo
                .parent()
                .ok_or_else(|| "Repository has no parent directory for sibling worktree.".to_string())?;
            let repo_name = base_repo
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| "Invalid repository folder name.".to_string())?;
            parent.join(format!("{repo_name}-wt-{sanitized}"))
        }
    };

    let target_str = target.to_string_lossy().to_string();
    let should_create = match create_branch {
        Some(b) => b,
        None => !branch_exists(&top, &branch),
    };
    let o = if should_create {
        git(&top, &["worktree", "add", "-b", &branch, &target_str])?
    } else {
        git(&top, &["worktree", "add", &target_str, &branch])?
    };
    if !o.ok() {
        return Err(o.error());
    }

    let target_canon = dunce::canonicalize(&target).unwrap_or(target);
    let updated = worktree_list_sync(root)?;
    updated
        .into_iter()
        .find(|w| same_path(&normalize_wt_path(&w.path), &target_canon))
        .ok_or_else(|| format!("Worktree was created at {} but not found in git worktree list.", target_canon.display()))
}

pub fn worktree_remove_sync(root: &str, path: &str, force: bool) -> Result<(), String> {
    let top = require_top(root)?;
    let raw = path.trim().trim_matches('"');
    if raw.is_empty() {
        return Err("Worktree path cannot be empty.".into());
    }
    let target = normalize_wt_path(raw);
    let list = worktree_list_sync(root)?;
    let wt = list
        .iter()
        .find(|w| same_path(&normalize_wt_path(&w.path), &target))
        .ok_or_else(|| format!("Worktree not found: {}", target.display()))?;
    if wt.is_main {
        return Err("Cannot remove the main worktree.".into());
    }
    let o = if force {
        git(&top, &["worktree", "remove", "--force", &wt.path])?
    } else {
        git(&top, &["worktree", "remove", &wt.path])?
    };
    if !o.ok() {
        return Err(o.error());
    }
    Ok(())
}

#[tauri::command]
pub async fn git_worktree_list(root: String) -> Result<Vec<GitWorktree>, String> {
    blocking(move || worktree_list_sync(&root)).await?
}

#[tauri::command]
pub async fn git_worktree_add(
    root: String,
    branch: String,
    path: Option<String>,
    create_branch: Option<bool>,
) -> Result<GitWorktree, String> {
    blocking(move || worktree_add_sync(&root, &branch, path.as_deref(), create_branch)).await?
}

#[tauri::command]
pub async fn git_worktree_remove(root: String, path: String, force: Option<bool>) -> Result<(), String> {
    blocking(move || worktree_remove_sync(&root, &path, force.unwrap_or(false))).await?
}
