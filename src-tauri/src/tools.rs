//! Local file-system tools exposed to the agent. Every path is resolved against the
//! workspace root; paths outside it are refused unless the caller passes `allow_outside`
//! (the UI only does that after the user approves).
//!
//! Every command is `async` and does its file-system work on the blocking pool
//! (`spawn_blocking`), so neither the main thread nor a tokio worker ever waits on the disk
//! (OneDrive folders can take seconds to answer).

pub mod file_index;

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use globset::{GlobBuilder, GlobMatcher};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::{WalkBuilder, WalkState};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

use crate::docs::{self, DocKind};

pub const MAX_OUTPUT: usize = 60_000;
const HEAVY_DIRS: &[&str] = &[".git", "node_modules", "target", "dist", "build", "__pycache__", ".venv", "venv", ".next", ".cache", ".idea", ".vs"];

/// Run blocking work on the blocking pool and wait for it without blocking the caller's thread.
pub(crate) async fn blocking<T, F>(f: F) -> Result<T, String>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f).await.map_err(|e| format!("Background task failed: {e}"))
}

#[derive(Serialize, Default)]
pub struct ToolOutput {
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<serde_json::Value>,
}

impl ToolOutput {
    pub fn text(t: impl Into<String>) -> Self {
        ToolOutput { text: truncate(t.into(), MAX_OUTPUT), ..Default::default() }
    }
}

pub fn truncate(s: String, max: usize) -> String {
    if s.len() <= max {
        return s;
    }
    let mut cut = max;
    while !s.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}\n\n[... output truncated: {} of {} bytes shown]", &s[..cut], cut, s.len())
}

/// Keep the beginning and end of very long output (useful for command logs).
pub fn truncate_middle(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let half = max / 2;
    let mut a = half;
    while !s.is_char_boundary(a) {
        a -= 1;
    }
    let mut b = s.len() - half;
    while !s.is_char_boundary(b) {
        b += 1;
    }
    format!("{}\n\n[... {} bytes omitted ...]\n\n{}", &s[..a], b - a, &s[b..])
}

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

pub fn root_path(root: &str) -> PathBuf {
    dunce::canonicalize(root).unwrap_or_else(|_| PathBuf::from(root))
}

/// Component-wise prefix test that ignores ASCII/Unicode case (Windows paths are case-insensitive).
pub fn path_starts_with(p: &Path, prefix: &Path) -> bool {
    if p.starts_with(prefix) {
        return true;
    }
    let lp = PathBuf::from(p.to_string_lossy().to_lowercase());
    let lr = PathBuf::from(prefix.to_string_lossy().to_lowercase());
    lp.starts_with(&lr)
}

/// Resolve `path` against an already canonical root. Returns (absolute path, inside workspace?).
pub fn resolve_in(rootp: &Path, path: &str) -> (PathBuf, bool) {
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

/// Resolve `path` (absolute or relative to root). Returns (absolute path, inside workspace?).
pub fn resolve(root: &str, path: &str) -> (PathBuf, bool) {
    resolve_in(&root_path(root), path)
}

pub fn checked(root: &str, path: &str, allow_outside: bool) -> Result<PathBuf, String> {
    let (p, inside) = resolve(root, path);
    if !inside && !allow_outside {
        return Err(format!("Path is outside the workspace: {}", p.display()));
    }
    Ok(p)
}

/// Workspace-relative display path ("." for the root, forward slashes), or the absolute path when outside.
pub fn rel_to(rootp: &Path, p: &Path) -> String {
    match p.strip_prefix(rootp) {
        Ok(r) if r.as_os_str().is_empty() => ".".into(),
        Ok(r) => r.to_string_lossy().replace('\\', "/"),
        Err(_) => {
            // same path with different letter case (Windows)
            let (ls, lr) = (p.to_string_lossy().to_string(), rootp.to_string_lossy().to_string());
            if path_starts_with(p, rootp) && ls.len() >= lr.len() && ls.is_char_boundary(lr.len()) {
                let rest = ls[lr.len()..].trim_start_matches(['\\', '/']);
                if rest.is_empty() {
                    return ".".into();
                }
                return rest.replace('\\', "/");
            }
            ls
        }
    }
}

pub fn rel(root: &str, p: &Path) -> String {
    rel_to(&root_path(root), p)
}

fn human_size(n: u64) -> String {
    const U: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < U.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{n} B")
    } else {
        format!("{v:.1} {}", U[i])
    }
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|b| *b == 0)
}

fn read_text_lossy(p: &Path) -> Result<String, String> {
    let bytes = fs::read(p).map_err(|e| format!("Cannot read {}: {e}", p.display()))?;
    if is_binary(&bytes) {
        return Err(format!("{} looks like a binary file ({}). Use file_info to inspect it.", p.display(), human_size(bytes.len() as u64)));
    }
    let s = String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).to_string());
    Ok(s.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(s))
}

fn modified_secs(m: &fs::Metadata) -> Option<u64> {
    m.modified().ok()?.duration_since(UNIX_EPOCH).ok().map(|d| d.as_secs())
}

fn is_heavy(name: &std::ffi::OsStr) -> bool {
    HEAVY_DIRS.contains(&name.to_string_lossy().as_ref())
}

fn walk_builder(start: &Path, max_depth: Option<usize>) -> WalkBuilder {
    let mut b = WalkBuilder::new(start);
    b.hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(false)
        .require_git(false)
        .ignore(true)
        .parents(true)
        .max_depth(max_depth)
        .filter_entry(|e| {
            // show heavy dirs themselves, but never walk into them
            let parent_heavy = e.path().parent().and_then(|p| p.file_name()).map(is_heavy).unwrap_or(false);
            !(parent_heavy && e.depth() > 0) && e.file_name() != ".git"
        });
    b
}

pub(crate) fn walker(start: &Path, max_depth: Option<usize>) -> ignore::Walk {
    walk_builder(start, max_depth).sort_by_file_name(|a, b| a.cmp(b)).build()
}

// ───────────────────────── gitignore matchers for the file explorer (cached per directory)

const IGNORE_TTL: Duration = Duration::from_secs(30);

type MatcherCache = Mutex<HashMap<PathBuf, (Instant, Option<Arc<Gitignore>>)>>;

fn matcher_cache() -> &'static MatcherCache {
    static C: OnceLock<MatcherCache> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The `.gitignore` / `.ignore` (and `.git/info/exclude` at a repo root) rules of one directory.
fn dir_matcher(dir: &Path) -> Option<Arc<Gitignore>> {
    if let Some((at, m)) = matcher_cache().lock().unwrap().get(dir) {
        if at.elapsed() < IGNORE_TTL {
            return m.clone();
        }
    }
    let mut b = GitignoreBuilder::new(dir);
    let mut any = false;
    for f in [dir.join(".gitignore"), dir.join(".ignore"), dir.join(".git").join("info").join("exclude")] {
        if f.is_file() && b.add(&f).is_none() {
            any = true;
        }
    }
    let m = if any { b.build().ok().map(Arc::new) } else { None };
    let mut c = matcher_cache().lock().unwrap();
    if c.len() > 2000 {
        c.retain(|_, (at, _)| at.elapsed() < IGNORE_TTL);
    }
    c.insert(dir.to_path_buf(), (Instant::now(), m.clone()));
    m
}

/// Repository top above (or at) the workspace root, cached with the same TTL. Gitignore files between
/// the repo top and the workspace root still apply to the workspace (like `parents(true)` in the walker).
fn repo_top(rootp: &Path) -> Option<PathBuf> {
    type TopCache = Mutex<HashMap<PathBuf, (Instant, Option<PathBuf>)>>;
    static C: OnceLock<TopCache> = OnceLock::new();
    let c = C.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((at, t)) = c.lock().unwrap().get(rootp) {
        if at.elapsed() < IGNORE_TTL {
            return t.clone();
        }
    }
    let top = rootp.ancestors().take(40).find(|a| a.join(".git").exists()).map(Path::to_path_buf);
    c.lock().unwrap().insert(rootp.to_path_buf(), (Instant::now(), top.clone()));
    top
}

/// Directories whose ignore files apply to entries of `dir`, deepest first.
fn ignore_chain(rootp: &Path, dir: &Path) -> Vec<Arc<Gitignore>> {
    let stop = repo_top(rootp).filter(|t| rootp.starts_with(t)).unwrap_or_else(|| rootp.to_path_buf());
    let mut out = Vec::new();
    for a in dir.ancestors() {
        if let Some(m) = dir_matcher(a) {
            out.push(m);
        }
        if a == stop || !a.starts_with(&stop) {
            break;
        }
    }
    out
}

fn is_ignored(chain: &[Arc<Gitignore>], p: &Path, is_dir: bool) -> bool {
    for m in chain {
        if !p.starts_with(m.path()) {
            continue;
        }
        let r = m.matched_path_or_any_parents(p, is_dir);
        if r.is_ignore() {
            return true;
        }
        if r.is_whitelist() {
            return false;
        }
    }
    false
}

/// A tool changed `p`: drop the file indexes that contain it, and the cached ignore rules when it is an
/// ignore file.
fn note_changed(p: &Path) {
    file_index::invalidate_path(p);
    let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if name == ".gitignore" || name == ".ignore" {
        if let Some(dir) = p.parent() {
            matcher_cache().lock().unwrap().remove(dir);
        }
    }
}

fn clear_ignore_cache_under(rootp: &Path) {
    matcher_cache().lock().unwrap().retain(|k, _| !path_starts_with(k, rootp));
}

// ───────────────────────── commands

#[derive(Serialize, Clone, Debug)]
pub struct Resolved {
    pub path: String,
    pub rel: String,
    pub inside: bool,
    pub exists: bool,
    pub is_dir: bool,
}

pub fn resolved(rootp: &Path, path: &str) -> Resolved {
    let (p, inside) = resolve_in(rootp, path);
    Resolved { rel: rel_to(rootp, &p), path: p.to_string_lossy().to_string(), inside, exists: p.exists(), is_dir: p.is_dir() }
}

#[tauri::command]
pub async fn resolve_path(root: String, path: String) -> Result<Resolved, String> {
    blocking(move || resolved(&root_path(&root), &path)).await
}

#[derive(Serialize, Clone)]
pub struct EnvInfo {
    os: String,
    arch: String,
    shell: String,
    path_sep: String,
}

fn env_info_cached() -> &'static EnvInfo {
    static E: OnceLock<EnvInfo> = OnceLock::new();
    E.get_or_init(|| EnvInfo {
        os: match std::env::consts::OS {
            "windows" => "Windows".into(),
            "macos" => "macOS".into(),
            o => o.to_string(),
        },
        arch: std::env::consts::ARCH.into(),
        shell: if cfg!(windows) { "PowerShell".into() } else { "sh".into() },
        path_sep: std::path::MAIN_SEPARATOR.to_string(),
    })
}

#[tauri::command]
pub async fn env_info() -> EnvInfo {
    env_info_cached().clone()
}

#[derive(Serialize)]
pub struct DirEntryInfo {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
    ignored: bool,
}

fn list_dir_entries_sync(root: &str, path: &str) -> Result<Vec<DirEntryInfo>, String> {
    let rootp = root_path(root);
    let (dir, inside) = resolve_in(&rootp, path);
    if !inside {
        return Err(format!("Path is outside the workspace: {}", dir.display()));
    }
    let chain = ignore_chain(&rootp, &dir);
    let all_ignored = dir.file_name().map(is_heavy).unwrap_or(false) && dir != rootp;
    let mut out = vec![];
    for e in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let Ok(e) = e else { continue };
        let name = e.file_name().to_string_lossy().to_string();
        if name == ".git" {
            continue;
        }
        // file_type() comes from the directory listing itself; only files need a metadata call (size)
        let ft = e.file_type().ok();
        let p = e.path();
        let is_dir = match ft {
            Some(t) if t.is_symlink() => p.is_dir(),
            Some(t) => t.is_dir(),
            None => false,
        };
        let size = if is_dir { 0 } else { e.metadata().map(|m| m.len()).unwrap_or(0) };
        out.push(DirEntryInfo { ignored: all_ignored || is_ignored(&chain, &p, is_dir), path: rel_to(&rootp, &p), is_dir, size, name });
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

/// One directory level for the file explorer UI.
#[tauri::command]
pub async fn list_dir_entries(root: String, path: String) -> Result<Vec<DirEntryInfo>, String> {
    blocking(move || list_dir_entries_sync(&root, &path)).await?
}

/// Workspace-relative file paths matching a fuzzy query (for @-mention autocomplete). Index-backed.
#[tauri::command]
pub async fn list_files_json(root: String, query: String, limit: Option<usize>) -> Result<Vec<String>, String> {
    blocking(move || {
        let ix = file_index::get(&root);
        file_index::query(&ix, &query, limit.unwrap_or(30))
    })
    .await
}

/// Drop the cached file index (and explorer ignore rules) of a workspace.
#[allow(dead_code)] // registered in lib.rs by P99
#[tauri::command]
pub async fn file_index_invalidate(root: String) -> Result<(), String> {
    blocking(move || {
        file_index::invalidate(&root);
        clear_ignore_cache_under(&root_path(&root));
    })
    .await
}

/// Does each absolute path exist (file or directory)? Never errors; relative paths, errors and paths that
/// take longer than 2 s to answer (offline network / OneDrive drives) are `false`.
pub async fn paths_exist_impl(paths: Vec<String>, per_path: Duration) -> Vec<bool> {
    let handles: Vec<_> = paths
        .into_iter()
        .map(|p| {
            tokio::spawn(async move {
                let path = PathBuf::from(p.trim().trim_matches('"'));
                if p.trim().is_empty() || !path.is_absolute() {
                    return false;
                }
                let check = tokio::task::spawn_blocking(move || fs::metadata(&path).is_ok());
                matches!(tokio::time::timeout(per_path, check).await, Ok(Ok(true)))
            })
        })
        .collect();
    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        out.push(h.await.unwrap_or(false));
    }
    out
}

#[allow(dead_code)] // registered in lib.rs by P99
#[tauri::command]
pub async fn paths_exist(paths: Vec<String>) -> Vec<bool> {
    paths_exist_impl(paths, Duration::from_secs(2)).await
}

fn list_directory_sync(root: &str, path: Option<&str>, depth: Option<usize>, allow_outside: bool) -> Result<ToolOutput, String> {
    let rootp = root_path(root);
    let dir = checked(root, path.unwrap_or("."), allow_outside)?;
    if !dir.is_dir() {
        return Err(format!("Not a directory: {}", dir.display()));
    }
    let depth = depth.unwrap_or(2).clamp(1, 8);
    let mut lines = vec![format!("{}/", rel_to(&rootp, &dir))];
    let mut count = 0usize;
    let mut more = 0usize;
    for e in walker(&dir, Some(depth)).filter_map(|e| e.ok()) {
        if e.depth() == 0 {
            continue;
        }
        if count >= 500 {
            more += 1;
            continue;
        }
        count += 1;
        let indent = "  ".repeat(e.depth());
        let name = e.file_name().to_string_lossy();
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if is_dir {
            let heavy = HEAVY_DIRS.contains(&name.as_ref());
            lines.push(format!("{indent}{name}/{}", if heavy { "  (contents not listed)" } else { "" }));
        } else {
            let size = e.metadata().map(|m| m.len()).unwrap_or(0);
            lines.push(format!("{indent}{name}  ({})", human_size(size)));
        }
    }
    if more > 0 {
        lines.push(format!("[... {more} more entries; list a subdirectory or reduce depth]"));
    }
    if count == 0 {
        lines.push("  (empty)".into());
    }
    Ok(ToolOutput::text(lines.join("\n")))
}

#[tauri::command]
pub async fn list_directory(root: String, path: Option<String>, depth: Option<usize>, allow_outside: Option<bool>) -> Result<ToolOutput, String> {
    blocking(move || list_directory_sync(&root, path.as_deref(), depth, allow_outside.unwrap_or(false))).await?
}

pub const DEFAULT_READ_CHARS: usize = 40_000;
const MAX_LINE_CHARS: usize = 2000;

fn numbered(n: usize, line: &str) -> String {
    let line = line.strip_suffix('\r').unwrap_or(line);
    if line.len() > MAX_LINE_CHARS {
        let mut c = MAX_LINE_CHARS;
        while !line.is_char_boundary(c) {
            c -= 1;
        }
        format!("{n:>6}\t{}… [line truncated, {} chars total]\n", &line[..c], line.chars().count())
    } else {
        format!("{n:>6}\t{line}\n")
    }
}

/// Footer telling the model exactly where to continue.
fn continue_hint(shown_end: usize, total: usize) -> String {
    if shown_end < total {
        format!("[... {} more lines; call read_file again with offset={}]\n", total - shown_end, shown_end + 1)
    } else {
        String::new()
    }
}

/// Line-numbered window of already-extracted text, bounded by line count and characters.
fn page_lines(r: &str, label: &str, content: &str, start: usize, limit: usize, budget: usize) -> Result<String, String> {
    let lines: Vec<&str> = content.lines().collect();
    let total = lines.len();
    if start > total.max(1) {
        return Err(format!("offset {start} is past the end ({total} lines)"));
    }
    let mut body = String::new();
    let mut end = start - 1;
    for (i, line) in lines.iter().enumerate().skip(start - 1).take(limit) {
        let entry = numbered(i + 1, line);
        if end >= start && body.len() + entry.len() > budget {
            break;
        }
        body.push_str(&entry);
        end = i + 1;
    }
    Ok(format!("{r} ({total} lines, extracted from {label}; showing {start}-{end})\n{body}{}", continue_hint(end, total)))
}

/// Stream a text file line by line so huge files are never loaded whole.
fn read_text_window(r: &str, p: &Path, start: usize, limit: usize, budget: usize) -> Result<String, String> {
    use std::io::BufRead;
    let f = fs::File::open(p).map_err(|e| format!("Cannot read {}: {e}", p.display()))?;
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut rd = std::io::BufReader::with_capacity(1 << 16, f);
    if is_binary(rd.fill_buf().map_err(|e| e.to_string())?) {
        return Err(format!("{r} looks like a binary file ({}). Use file_info to inspect it.", human_size(size)));
    }
    let mut raw = Vec::new();
    let mut n = 0usize;
    let mut end = start - 1;
    let mut full = false;
    let mut body = String::new();
    loop {
        raw.clear();
        if rd.read_until(b'\n', &mut raw).map_err(|e| e.to_string())? == 0 {
            break;
        }
        n += 1;
        if full || n < start || n >= start + limit {
            continue; // keep counting lines for the total
        }
        let s = String::from_utf8_lossy(&raw);
        let s = s.strip_suffix('\n').unwrap_or(&s);
        let s = if n == 1 { s.strip_prefix('\u{feff}').unwrap_or(s) } else { s };
        let entry = numbered(n, s);
        if end >= start && body.len() + entry.len() > budget {
            full = true;
            continue;
        }
        body.push_str(&entry);
        end = n;
    }
    if start > n.max(1) {
        return Err(format!("offset {start} is past the end ({n} lines)"));
    }
    Ok(format!("{r} ({n} lines, {}; showing {start}-{end})\n{body}{}", human_size(size), continue_hint(end, n)))
}

fn read_pdf(r: &str, p: &Path, pages: Option<&str>, budget: usize) -> Result<String, String> {
    let pdf = docs::open_pdf(p)?;
    if pdf.pages == 0 {
        return Err(format!("{r}: the PDF has no pages"));
    }
    let explicit = pages.map(str::trim).filter(|s| !s.is_empty());
    let selection = match explicit {
        Some(s) => docs::parse_pages(s, pdf.pages)?,
        None => (1..=pdf.pages).collect(),
    };
    let mut out = String::new();
    // first look at a document: include its outline so the model can jump to the right pages
    if explicit.is_none() && !pdf.outline.is_empty() {
        let mut toc = String::from("Outline (title … page):\n");
        for (i, (level, title, page)) in pdf.outline.iter().enumerate() {
            if toc.len() > 6000 {
                toc.push_str(&format!("  [... {} more outline entries]\n", pdf.outline.len() - i));
                break;
            }
            toc.push_str(&format!("{}{} … {}\n", "  ".repeat(level.saturating_sub(1) + 1), title.trim(), page));
        }
        out.push_str(&toc);
        out.push('\n');
    }
    let read = docs::pdf_read(&pdf, &selection, budget.saturating_sub(out.len()).max(2000));
    let header = format!("{r} (PDF, {} pages; showing pages {})\n", pdf.pages, docs::page_ranges(&read.shown));
    out.insert_str(0, &header);
    out.push_str(&read.text);
    if !read.remaining.is_empty() {
        let next = &read.remaining[..read.remaining.len().min(read.shown.len().max(1))];
        out.push_str(&format!(
            "[... {} more selected page(s) not shown ({}); call read_file again with pages=\"{}\" to continue]\n",
            read.remaining.len(),
            docs::page_ranges(&read.remaining),
            docs::page_ranges(next)
        ));
    }
    Ok(out)
}

#[tauri::command]
pub async fn read_file(
    root: String,
    path: String,
    offset: Option<usize>,
    limit: Option<usize>,
    allow_outside: Option<bool>,
    pages: Option<String>,
    max_chars: Option<usize>,
) -> Result<ToolOutput, String> {
    blocking(move || {
        let p = checked(&root, &path, allow_outside.unwrap_or(false))?;
        if p.is_dir() {
            return Err(format!("{} is a directory; use list_directory", rel(&root, &p)));
        }
        if !p.exists() {
            return Err(format!("File not found: {}", rel(&root, &p)));
        }
        let r = rel(&root, &p);
        let budget = max_chars.unwrap_or(DEFAULT_READ_CHARS).clamp(1000, MAX_OUTPUT - 2000);
        let start = offset.unwrap_or(1).max(1);
        let limit = limit.unwrap_or(2000).clamp(1, 10_000);
        let text = match docs::kind_of(&p) {
            DocKind::Pdf => read_pdf(&r, &p, pages.as_deref(), budget)?,
            DocKind::Docx => page_lines(&r, "Word document", &docs::docx_text(&p)?, start, limit, budget)?,
            DocKind::Pptx => page_lines(&r, "PowerPoint", &docs::pptx_text(&p)?, start, limit, budget)?,
            DocKind::Sheet => page_lines(&r, "spreadsheet, CSV per sheet", &docs::sheet_text(&p, 200_000)?, start, limit, budget)?,
            DocKind::Notebook => page_lines(&r, "Jupyter notebook", &docs::notebook_text(&p)?, start, limit, budget)?,
            DocKind::Image => return Err(format!("{r} is an image. Use view_image to look at it.")),
            DocKind::Other => read_text_window(&r, &p, start, limit, budget)?,
        };
        Ok(ToolOutput::text(text))
    })
    .await?
}

fn view_image_sync(root: &str, path: &str, allow_outside: bool) -> Result<ToolOutput, String> {
    let p = checked(root, path, allow_outside)?;
    let md = fs::metadata(&p).map_err(|e| format!("Cannot read {}: {e}", p.display()))?;
    if md.len() > 15 * 1024 * 1024 {
        return Err(format!("Image is too large to send ({})", human_size(md.len())));
    }
    let mime = docs::image_mime(&p);
    if mime == "application/octet-stream" {
        return Err("Not a supported image type (png, jpg, gif, webp, bmp).".into());
    }
    let bytes = fs::read(&p).map_err(|e| e.to_string())?;
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(ToolOutput {
        text: format!("Image {} ({}, {}) is attached below for you to look at.", rel(root, &p), mime, human_size(md.len())),
        images: vec![format!("data:{mime};base64,{data}")],
        meta: None,
    })
}

#[tauri::command]
pub async fn view_image(root: String, path: String, allow_outside: Option<bool>) -> Result<ToolOutput, String> {
    blocking(move || view_image_sync(&root, &path, allow_outside.unwrap_or(false))).await?
}

fn file_info_sync(root: &str, path: &str, allow_outside: bool) -> Result<ToolOutput, String> {
    let p = checked(root, path, allow_outside)?;
    let md = fs::metadata(&p).map_err(|e| format!("Not found: {} ({e})", p.display()))?;
    let mut lines = vec![format!("Path: {}", p.display())];
    lines.push(format!("Type: {}", if md.is_dir() { "directory" } else if md.file_type().is_symlink() { "symlink" } else { "file" }));
    if md.is_file() {
        lines.push(format!("Size: {} ({} bytes)", human_size(md.len()), md.len()));
    }
    if let Some(m) = modified_secs(&md) {
        lines.push(format!("Modified (unix seconds): {m}"));
    }
    lines.push(format!("Read-only: {}", md.permissions().readonly()));
    if md.is_dir() {
        let n = fs::read_dir(&p).map(|d| d.count()).unwrap_or(0);
        lines.push(format!("Entries: {n}"));
    } else {
        match docs::kind_of(&p) {
            DocKind::Pdf => match docs::open_pdf(&p) {
                Ok(pdf) => {
                    let has_text = (1..=pdf.pages.min(3)).any(|n| pdf.page_text(n).map(|t| !t.trim().is_empty()).unwrap_or(false));
                    lines.push(format!(
                        "Kind: PDF, {} pages{}{}. Read it in parts with read_file pages=\"1-20\" etc.",
                        pdf.pages,
                        if pdf.outline.is_empty() { String::new() } else { format!(", outline with {} entries", pdf.outline.len()) },
                        if has_text { "" } else { ", no text layer on the first pages (probably scanned)" }
                    ));
                }
                Err(e) => lines.push(format!("Kind: PDF ({e})")),
            },
            DocKind::Sheet => lines.push(format!("Kind: spreadsheet; sheets: {}", docs::sheet_summary(&p).unwrap_or_default())),
            DocKind::Docx => lines.push("Kind: Word document (read_file extracts its text)".into()),
            DocKind::Pptx => lines.push("Kind: PowerPoint (read_file extracts slide text)".into()),
            DocKind::Notebook => lines.push("Kind: Jupyter notebook".into()),
            DocKind::Image => lines.push(format!("Kind: image ({}); use view_image", docs::image_mime(&p))),
            DocKind::Other => {
                let mut f = fs::File::open(&p).map_err(|e| e.to_string())?;
                let mut buf = vec![0u8; 8192];
                let n = f.read(&mut buf).unwrap_or(0);
                if is_binary(&buf[..n]) {
                    let hex: Vec<String> = buf[..n.min(16)].iter().map(|b| format!("{b:02x}")).collect();
                    lines.push(format!("Kind: binary; first bytes: {}", hex.join(" ")));
                } else if md.len() < 20 * 1024 * 1024 {
                    let t = read_text_lossy(&p).unwrap_or_default();
                    lines.push(format!("Kind: text, {} lines", t.lines().count()));
                } else {
                    lines.push("Kind: large text file".into());
                }
            }
        }
    }
    Ok(ToolOutput::text(lines.join("\n")))
}

#[tauri::command]
pub async fn file_info(root: String, path: String, allow_outside: Option<bool>) -> Result<ToolOutput, String> {
    blocking(move || file_info_sync(&root, &path, allow_outside.unwrap_or(false))).await?
}

fn glob(pattern: &str) -> Result<GlobMatcher, String> {
    GlobBuilder::new(pattern)
        .case_insensitive(true)
        .literal_separator(false)
        .build()
        .map(|g| g.compile_matcher())
        .map_err(|e| format!("Invalid glob '{pattern}': {e}"))
}

fn glob_matches(m: &GlobMatcher, rel_path: &str, name: &str, has_sep: bool) -> bool {
    if has_sep {
        m.is_match(rel_path)
    } else {
        m.is_match(name)
    }
}

fn find_files_sync(root: &str, pattern: &str, path: Option<&str>, allow_outside: bool) -> Result<ToolOutput, String> {
    let rootp = root_path(root);
    let dir = checked(root, path.unwrap_or("."), allow_outside)?;
    let m = glob(pattern)?;
    let has_sep = pattern.contains('/');
    let mut hits: Vec<(String, u64, u64)> = vec![];
    for e in walker(&dir, None).filter_map(|e| e.ok()) {
        if !e.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let r = rel_to(&rootp, e.path());
        let name = e.file_name().to_string_lossy();
        if glob_matches(&m, &r, &name, has_sep) {
            let md = e.metadata().ok();
            hits.push((r, md.as_ref().map(|m| m.len()).unwrap_or(0), md.as_ref().and_then(modified_secs).unwrap_or(0)));
        }
    }
    hits.sort_by(|a, b| b.2.cmp(&a.2));
    let total = hits.len();
    let mut out: Vec<String> = hits.iter().take(300).map(|(r, s, _)| format!("{r}  ({})", human_size(*s))).collect();
    if total > 300 {
        out.push(format!("[... {} more matches; narrow the pattern]", total - 300));
    }
    if total == 0 {
        return Ok(ToolOutput::text(format!("No files match '{pattern}'.")));
    }
    Ok(ToolOutput::text(format!("{total} file(s) matching '{pattern}' (newest first):\n{}", out.join("\n"))))
}

#[tauri::command]
pub async fn find_files(root: String, pattern: String, path: Option<String>, allow_outside: Option<bool>) -> Result<ToolOutput, String> {
    blocking(move || find_files_sync(&root, &pattern, path.as_deref(), allow_outside.unwrap_or(false))).await?
}

const SEARCH_MAX_FILE: u64 = 4 * 1024 * 1024;

/// Matches of one file, already rendered (`path:line: text` plus context lines).
struct FileHits {
    rel: String,
    /// (number of matches in this block, rendered lines)
    blocks: Vec<(usize, Vec<String>)>,
}

fn clip_line(l: &str) -> String {
    if l.len() > 300 {
        let mut c = 300;
        while !l.is_char_boundary(c) {
            c -= 1;
        }
        format!("{}…", &l[..c])
    } else {
        l.to_string()
    }
}

/// Search one file. `prefilter` (multi-line regex over the whole text) skips files without any match
/// before the text is split into lines. Returns None when there is no match.
fn search_file(p: &Path, r: String, re: &Regex, prefilter: Option<&Regex>, ctx: usize, budget: &AtomicUsize, max: usize) -> Option<FileHits> {
    let bytes = fs::read(p).ok()?;
    if is_binary(&bytes) {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    if let Some(pf) = prefilter {
        if !pf.is_match(&text) {
            return None;
        }
    }
    let lines: Vec<&str> = text.lines().collect();
    let mut blocks = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if !re.is_match(line) {
            continue;
        }
        // reserve one hit from the global budget; stop when the search is over its limit
        if budget.fetch_add(1, Ordering::Relaxed) > max {
            break;
        }
        let lo = i.saturating_sub(ctx);
        let hi = (i + ctx).min(lines.len().saturating_sub(1));
        let mut block = Vec::with_capacity(hi - lo + 2);
        for (j, l) in lines.iter().enumerate().take(hi + 1).skip(lo) {
            let sep = if j == i { ':' } else { '-' };
            block.push(format!("{r}{sep}{}{sep} {}", j + 1, clip_line(l).trim_end()));
        }
        if ctx > 0 {
            block.push("--".into());
        }
        blocks.push((1, block));
    }
    if blocks.is_empty() {
        None
    } else {
        Some(FileHits { rel: r, blocks })
    }
}

#[allow(clippy::too_many_arguments)]
fn search_text_sync(
    root: &str,
    pattern: &str,
    path: Option<&str>,
    glob_filter: Option<&str>,
    case_sensitive: bool,
    max_results: Option<usize>,
    context: Option<usize>,
    allow_outside: bool,
) -> Result<ToolOutput, String> {
    let rootp = root_path(root);
    let dir = checked(root, path.unwrap_or("."), allow_outside)?;
    let re = RegexBuilder::new(pattern).case_insensitive(!case_sensitive).build().map_err(|e| format!("Invalid regex: {e}"))?;
    // whole-text prefilter: same pattern in multi-line mode (a line match is always a text match),
    // except for absolute anchors, which mean something else on the whole text
    let prefilter = if pattern.contains("\\A") || pattern.contains("\\z") {
        None
    } else {
        RegexBuilder::new(pattern).case_insensitive(!case_sensitive).multi_line(true).crlf(true).build().ok()
    };
    let gm = match glob_filter.filter(|g| !g.trim().is_empty()) {
        Some(g) => Some((glob(g)?, g.contains('/'))),
        None => None,
    };
    let max = max_results.unwrap_or(100).clamp(1, 1000);
    let ctx = context.unwrap_or(0).min(5);
    let budget = AtomicUsize::new(1); // hits reserved so far + 1 (so `> max` means over the limit)
    let mut results: Vec<FileHits> = Vec::new();

    if dir.is_file() {
        let r = rel_to(&rootp, &dir);
        let small = fs::metadata(&dir).map(|m| m.len() <= SEARCH_MAX_FILE).unwrap_or(false);
        if small {
            if let Some(h) = search_file(&dir, r, &re, prefilter.as_ref(), ctx, &budget, max) {
                results.push(h);
            }
        }
    } else {
        let found: Mutex<Vec<FileHits>> = Mutex::new(Vec::new());
        let stop = AtomicBool::new(false);
        let threads = std::thread::available_parallelism().map(|n| n.get().min(8)).unwrap_or(4);
        walk_builder(&dir, None).threads(threads).build_parallel().run(|| {
            let (re, prefilter, gm, found, stop, budget, rootp) = (&re, &prefilter, &gm, &found, &stop, &budget, &rootp);
            Box::new(move |entry| {
                if stop.load(Ordering::Relaxed) {
                    return WalkState::Quit;
                }
                let Ok(e) = entry else { return WalkState::Continue };
                if !e.file_type().map(|t| t.is_file()).unwrap_or(false) {
                    return WalkState::Continue;
                }
                let r = rel_to(rootp, e.path());
                if let Some((m, sep)) = gm {
                    if !glob_matches(m, &r, &e.file_name().to_string_lossy(), *sep) {
                        return WalkState::Continue;
                    }
                }
                if e.metadata().map(|m| m.len() > SEARCH_MAX_FILE).unwrap_or(true) {
                    return WalkState::Continue;
                }
                if let Some(h) = search_file(e.path(), r, re, prefilter.as_ref(), ctx, budget, max) {
                    found.lock().unwrap().push(h);
                }
                if budget.load(Ordering::Relaxed) > max + 1 {
                    stop.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                WalkState::Continue
            })
        });
        results = found.into_inner().unwrap_or_default();
    }

    results.sort_by(|a, b| a.rel.cmp(&b.rel));
    let more = budget.load(Ordering::Relaxed) > max + 1;
    let mut out = vec![];
    let mut hits = 0usize;
    let mut files = 0usize;
    'outer: for f in &results {
        let mut counted = false;
        for (n, block) in &f.blocks {
            if hits + n > max {
                break 'outer;
            }
            if !counted {
                files += 1;
                counted = true;
            }
            hits += n;
            out.extend(block.iter().cloned());
        }
    }
    if hits == 0 {
        return Ok(ToolOutput::text(format!("No matches for /{pattern}/.")));
    }
    let head = if more {
        format!("First {max} matches (more exist; narrow the search) in {files} file(s):")
    } else {
        format!("{hits} match(es) in {files} file(s):")
    };
    Ok(ToolOutput::text(format!("{head}\n{}", out.join("\n"))))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn search_text(
    root: String,
    pattern: String,
    path: Option<String>,
    glob_filter: Option<String>,
    case_sensitive: Option<bool>,
    max_results: Option<usize>,
    context: Option<usize>,
    allow_outside: Option<bool>,
) -> Result<ToolOutput, String> {
    blocking(move || {
        search_text_sync(
            &root,
            &pattern,
            path.as_deref(),
            glob_filter.as_deref(),
            case_sensitive.unwrap_or(false),
            max_results,
            context,
            allow_outside.unwrap_or(false),
        )
    })
    .await?
}

fn previous_text(p: &Path) -> Option<String> {
    let md = fs::metadata(p).ok()?;
    if !md.is_file() || md.len() > 5 * 1024 * 1024 {
        return None;
    }
    let bytes = fs::read(p).ok()?;
    if is_binary(&bytes) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

fn write_file_sync(root: &str, path: &str, content: &str, allow_outside: bool) -> Result<ToolOutput, String> {
    let p = checked(root, path, allow_outside)?;
    if p.is_dir() {
        return Err(format!("{} is a directory", p.display()));
    }
    let existed = p.exists();
    let previous = if existed { previous_text(&p) } else { None };
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Cannot create folder {}: {e}", parent.display()))?;
    }
    fs::write(&p, content.as_bytes()).map_err(|e| format!("Cannot write {}: {e}", p.display()))?;
    note_changed(&p);
    let n = content.lines().count();
    Ok(ToolOutput {
        text: format!("{} {} ({} lines, {}).", if existed { "Overwrote" } else { "Created" }, rel(root, &p), n, human_size(content.len() as u64)),
        images: vec![],
        meta: Some(serde_json::json!({ "path": p.to_string_lossy(), "created": !existed, "previous": previous, "after": content })),
    })
}

#[tauri::command]
pub async fn write_file(root: String, path: String, content: String, allow_outside: Option<bool>) -> Result<ToolOutput, String> {
    blocking(move || write_file_sync(&root, &path, &content, allow_outside.unwrap_or(false))).await?
}

#[derive(Deserialize)]
pub struct Edit {
    old_string: String,
    new_string: String,
    #[serde(default)]
    replace_all: bool,
}

fn edit_file_sync(root: &str, path: &str, edits: &[Edit], allow_outside: bool) -> Result<ToolOutput, String> {
    let p = checked(root, path, allow_outside)?;
    let original = read_text_lossy(&p)?;
    // keep the file's line endings: match on \n, write back with the original style
    let crlf = original.contains("\r\n");
    let mut text = original.replace("\r\n", "\n");
    let mut applied = 0usize;
    for (i, e) in edits.iter().enumerate() {
        let old = e.old_string.replace("\r\n", "\n");
        let new = e.new_string.replace("\r\n", "\n");
        if old.is_empty() {
            return Err(format!("Edit {}: old_string is empty. Use write_file to create files.", i + 1));
        }
        if old == new {
            return Err(format!("Edit {}: old_string and new_string are identical.", i + 1));
        }
        let count = text.matches(&old).count();
        if count == 0 {
            // help the model: show the closest line
            let first = old.lines().next().unwrap_or("").trim();
            let near = text.lines().enumerate().find(|(_, l)| !first.is_empty() && l.contains(first)).map(|(n, l)| format!(" A line containing its first line exists at {}: {}", n + 1, l.trim()));
            return Err(format!("Edit {}: old_string not found in {}. Read the file again and copy the text exactly (including whitespace).{}", i + 1, rel(root, &p), near.unwrap_or_default()));
        }
        if count > 1 && !e.replace_all {
            return Err(format!("Edit {}: old_string occurs {count} times in {}. Add more surrounding context to make it unique, or set replace_all.", i + 1, rel(root, &p)));
        }
        text = if e.replace_all { text.replace(&old, &new) } else { text.replacen(&old, &new, 1) };
        applied += 1;
    }
    let final_text = if crlf { text.replace('\n', "\r\n") } else { text };
    fs::write(&p, final_text.as_bytes()).map_err(|e| format!("Cannot write {}: {e}", p.display()))?;
    note_changed(&p);
    Ok(ToolOutput {
        text: format!("Applied {applied} edit(s) to {}.", rel(root, &p)),
        images: vec![],
        meta: Some(serde_json::json!({ "path": p.to_string_lossy(), "created": false, "previous": original, "after": final_text })),
    })
}

#[tauri::command]
pub async fn edit_file(root: String, path: String, edits: Vec<Edit>, allow_outside: Option<bool>) -> Result<ToolOutput, String> {
    blocking(move || edit_file_sync(&root, &path, &edits, allow_outside.unwrap_or(false))).await?
}

fn backup_dir() -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    // the sequence number keeps two deletes in the same millisecond apart
    std::env::temp_dir().join("routerchat-trash").join(format!("{ts}-{}", SEQ.fetch_add(1, Ordering::Relaxed)))
}

fn copy_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        fs::create_dir_all(to)?;
        for e in fs::read_dir(from)? {
            let e = e?;
            copy_recursive(&e.path(), &to.join(e.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(p) = to.parent() {
            fs::create_dir_all(p)?;
        }
        fs::copy(from, to).map(|_| ())
    }
}

fn delete_path_sync(root: &str, path: &str, allow_outside: bool) -> Result<ToolOutput, String> {
    let p = checked(root, path, allow_outside)?;
    if p == root_path(root) {
        return Err("Refusing to delete the workspace root.".into());
    }
    if !p.exists() {
        return Err(format!("Not found: {}", rel(root, &p)));
    }
    // keep a backup so the user can undo
    let bdir = backup_dir();
    let backup = bdir.join(p.file_name().unwrap_or_default());
    copy_recursive(&p, &backup).map_err(|e| format!("Could not back up before deleting: {e}"))?;
    if p.is_dir() {
        fs::remove_dir_all(&p).map_err(|e| e.to_string())?;
    } else {
        fs::remove_file(&p).map_err(|e| e.to_string())?;
    }
    note_changed(&p);
    Ok(ToolOutput {
        text: format!("Deleted {}.", rel(root, &p)),
        images: vec![],
        meta: Some(serde_json::json!({ "path": p.to_string_lossy(), "backup": backup.to_string_lossy() })),
    })
}

#[tauri::command]
pub async fn delete_path(root: String, path: String, allow_outside: Option<bool>) -> Result<ToolOutput, String> {
    blocking(move || delete_path_sync(&root, &path, allow_outside.unwrap_or(false))).await?
}

fn move_path_sync(root: &str, from: &str, to: &str, allow_outside: bool) -> Result<ToolOutput, String> {
    let a = checked(root, from, allow_outside)?;
    let b = checked(root, to, allow_outside)?;
    if !a.exists() {
        return Err(format!("Not found: {}", rel(root, &a)));
    }
    if b.exists() {
        return Err(format!("Destination already exists: {}", rel(root, &b)));
    }
    if let Some(parent) = b.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::rename(&a, &b).map_err(|e| format!("Move failed: {e}"))?;
    note_changed(&a);
    note_changed(&b);
    Ok(ToolOutput {
        text: format!("Moved {} -> {}.", rel(root, &a), rel(root, &b)),
        images: vec![],
        meta: Some(serde_json::json!({ "from": a.to_string_lossy(), "to": b.to_string_lossy() })),
    })
}

#[tauri::command]
pub async fn move_path(root: String, from: String, to: String, allow_outside: Option<bool>) -> Result<ToolOutput, String> {
    blocking(move || move_path_sync(&root, &from, &to, allow_outside.unwrap_or(false))).await?
}

fn make_directory_sync(root: &str, path: &str, allow_outside: bool) -> Result<ToolOutput, String> {
    let p = checked(root, path, allow_outside)?;
    let existed = p.exists();
    fs::create_dir_all(&p).map_err(|e| e.to_string())?;
    if !existed {
        note_changed(&p);
    }
    Ok(ToolOutput::text(if existed { format!("{} already exists.", rel(root, &p)) } else { format!("Created folder {}.", rel(root, &p)) }))
}

#[tauri::command]
pub async fn make_directory(root: String, path: String, allow_outside: Option<bool>) -> Result<ToolOutput, String> {
    blocking(move || make_directory_sync(&root, &path, allow_outside.unwrap_or(false))).await?
}

// ───────────────────────── undo helpers (user-initiated, absolute paths from tool metadata)

pub fn undo_write_sync(path: &str, previous: Option<&str>) -> Result<(), String> {
    let p = PathBuf::from(path);
    let r = match previous {
        Some(text) => fs::write(&p, text.as_bytes()).map_err(|e| e.to_string()),
        None => {
            if p.exists() {
                fs::remove_file(&p).map_err(|e| e.to_string())
            } else {
                Ok(())
            }
        }
    };
    note_changed(&p);
    r
}

#[tauri::command]
pub async fn undo_write(path: String, previous: Option<String>) -> Result<(), String> {
    blocking(move || undo_write_sync(&path, previous.as_deref())).await?
}

pub fn restore_backup_sync(backup: &str, path: &str) -> Result<(), String> {
    let (b, p) = (PathBuf::from(backup), PathBuf::from(path));
    if p.exists() {
        return Err(format!("{} exists again; not overwriting it.", p.display()));
    }
    let r = copy_recursive(&b, &p).map_err(|e| e.to_string());
    note_changed(&p);
    r
}

#[tauri::command]
pub async fn restore_backup(backup: String, path: String) -> Result<(), String> {
    blocking(move || restore_backup_sync(&backup, &path)).await?
}

pub fn undo_move_sync(from: &str, to: &str) -> Result<(), String> {
    let r = fs::rename(to, from).map_err(|e| e.to_string());
    note_changed(Path::new(from));
    note_changed(Path::new(to));
    r
}

#[tauri::command]
pub async fn undo_move(from: String, to: String) -> Result<(), String> {
    blocking(move || undo_move_sync(&from, &to)).await?
}

pub fn project_instructions_sync(root: &str) -> Option<String> {
    let r = root_path(root);
    let names = ["AGENTS.md", "CLAUDE.md", ".routerchat/instructions.md", ".github/copilot-instructions.md", ".cursorrules", "GEMINI.md"];
    let mut out = vec![];
    for n in names {
        let p = r.join(n);
        if let Ok(t) = fs::read_to_string(&p) {
            if !t.trim().is_empty() {
                out.push(format!("# From {n}\n{}", truncate(t, 20_000)));
            }
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out.join("\n\n"))
    }
}

/// AGENTS.md / CLAUDE.md style project instructions, if present.
#[tauri::command]
pub async fn project_instructions(root: String) -> Result<Option<String>, String> {
    blocking(move || project_instructions_sync(&root)).await
}
