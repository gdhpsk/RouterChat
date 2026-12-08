//! Cached per-workspace path list for @-mention suggestions (`list_files_json`).
//!
//! The index is built on the blocking pool on first use (one walk that respects .gitignore and skips
//! heavy folders), kept for `TTL`, and dropped whenever a write tool or `run_command` may have changed
//! the tree. Queries then score the cached paths in memory (about 1-3 ms for 50k paths).

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// How long an index is trusted without an explicit invalidation.
pub const TTL: Duration = Duration::from_secs(30);
/// Entries kept per workspace (the walk stops after this many).
pub const MAX_ENTRIES: usize = 100_000;
/// Workspaces kept in memory at once (least recently used are dropped).
const MAX_ROOTS: usize = 8;

pub struct Entry {
    /// workspace-relative path with forward slashes, no trailing slash
    pub path: Box<str>,
    /// lowercase copy of `path`
    lower: Box<str>,
    /// byte offset of the file name inside `lower`
    name_at: u32,
    depth: u16,
    pub is_dir: bool,
    /// which of a-z / 0-9 / a few separators occur in `lower` (quick reject before any string search)
    mask: u64,
}

pub struct FileIndex {
    pub entries: Vec<Entry>,
    pub built: Instant,
    /// invalidation generation the index was built for
    gen: u64,
}

impl FileIndex {
    /// Build an index from workspace-relative paths (forward or back slashes).
    #[allow(dead_code)] // tests and future callers
    pub fn from_paths<I, S>(paths: I) -> FileIndex
    where
        I: IntoIterator<Item = (S, bool)>,
        S: AsRef<str>,
    {
        let entries = paths.into_iter().filter_map(|(p, is_dir)| make_entry(p.as_ref(), is_dir)).collect();
        FileIndex { entries, built: Instant::now(), gen: 0 }
    }
}

fn make_entry(path: &str, is_dir: bool) -> Option<Entry> {
    let path = path.replace('\\', "/");
    let path = path.trim_matches('/');
    if path.is_empty() || path == "." {
        return None;
    }
    let lower = path.to_lowercase();
    let name_at = lower.rfind('/').map(|i| i + 1).unwrap_or(0) as u32;
    let depth = (path.matches('/').count() + 1).min(u16::MAX as usize) as u16;
    let mask = char_mask(&lower);
    Some(Entry { path: path.into(), lower: lower.into(), name_at, depth, is_dir, mask })
}

fn char_bit(b: u8) -> u64 {
    match b {
        b'a'..=b'z' => 1 << (b - b'a'),
        b'0'..=b'9' => 1 << (26 + b - b'0'),
        b'.' => 1 << 36,
        b'_' => 1 << 37,
        b'-' => 1 << 38,
        b'/' => 1 << 39,
        b' ' => 1 << 40,
        _ => 0,
    }
}

fn char_mask(s: &str) -> u64 {
    s.bytes().fold(0, |m, b| m | char_bit(b))
}

/// Is `q` a subsequence of `hay`, byte-wise? Exact for ASCII; for other text it can rarely accept a
/// match that isn't a character subsequence, which only makes fuzzy suggestions slightly more lenient.
fn is_subsequence(hay: &[u8], q: &[u8]) -> bool {
    let mut qi = 0;
    for &b in hay {
        if b == q[qi] {
            qi += 1;
            if qi == q.len() {
                return true;
            }
        }
    }
    false
}

#[derive(Default)]
struct Slot {
    /// bumped by every invalidation
    gen: u64,
    index: Option<Arc<FileIndex>>,
    /// serializes builds of the same workspace
    build_lock: Arc<Mutex<()>>,
    used: Option<Instant>,
}

fn slots() -> &'static Mutex<HashMap<String, Slot>> {
    static S: OnceLock<Mutex<HashMap<String, Slot>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Map key of a canonical root: compared case-insensitively (Windows).
fn key_of(rootp: &Path) -> String {
    rootp.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn fresh(s: &Slot) -> Option<Arc<FileIndex>> {
    s.index.as_ref().filter(|ix| ix.gen == s.gen && ix.built.elapsed() < TTL).cloned()
}

/// Walk the workspace and collect its paths (blocking).
pub fn build(rootp: &Path) -> FileIndex {
    let mut entries = Vec::new();
    for e in super::walker(rootp, None).filter_map(|e| e.ok()) {
        if e.depth() == 0 {
            continue;
        }
        if entries.len() >= MAX_ENTRIES {
            break;
        }
        let rel = super::rel_to(rootp, e.path());
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if let Some(entry) = make_entry(&rel, is_dir) {
            entries.push(entry);
        }
    }
    FileIndex { entries, built: Instant::now(), gen: 0 }
}

/// The index of `root`, built (blocking) if missing, stale or invalidated. Call from the blocking pool.
pub fn get(root: &str) -> Arc<FileIndex> {
    let rootp = super::root_path(root);
    let key = key_of(&rootp);
    let lock = {
        let mut m = slots().lock().unwrap();
        let s = m.entry(key.clone()).or_default();
        s.used = Some(Instant::now());
        if let Some(ix) = fresh(s) {
            return ix;
        }
        s.build_lock.clone()
    };
    let _building = lock.lock().unwrap_or_else(|e| e.into_inner());
    // another caller may have finished a build while we waited
    let gen = {
        let m = slots().lock().unwrap();
        match m.get(&key) {
            Some(s) => {
                if let Some(ix) = fresh(s) {
                    return ix;
                }
                s.gen
            }
            None => 0,
        }
    };
    let mut ix = build(&rootp);
    ix.gen = gen;
    let ix = Arc::new(ix);
    let mut m = slots().lock().unwrap();
    let s = m.entry(key.clone()).or_default();
    // an invalidation during the build makes this result stale: hand it out once, don't cache it
    if s.gen == gen {
        s.index = Some(ix.clone());
    }
    if m.len() > MAX_ROOTS {
        evict_lru(&mut m, &key);
    }
    ix
}

fn evict_lru(m: &mut HashMap<String, Slot>, keep: &str) {
    while m.len() > MAX_ROOTS {
        let oldest = m.iter().filter(|(k, _)| k.as_str() != keep).min_by_key(|(_, s)| s.used).map(|(k, _)| k.clone());
        match oldest {
            Some(k) => {
                m.remove(&k);
            }
            None => break,
        }
    }
}

fn invalidate_key(key: &str) {
    let mut m = slots().lock().unwrap();
    if let Some(s) = m.get_mut(key) {
        s.gen += 1;
        s.index = None;
    }
}

/// Drop the index of one workspace (the next query rebuilds it).
pub fn invalidate(root: &str) {
    invalidate_key(&key_of(&super::root_path(root)));
}

/// Drop the index of every cached workspace that contains `path` (absolute). Cheap, no file-system access.
pub fn invalidate_path(path: &Path) {
    let p = key_of(path);
    let mut m = slots().lock().unwrap();
    for (k, s) in m.iter_mut() {
        if p == *k || (p.starts_with(k.as_str()) && p.as_bytes().get(k.len()) == Some(&b'\\')) {
            s.gen += 1;
            s.index = None;
        }
    }
}

/// Drop every cached index (used when a command ran in a folder that may belong to any workspace).
pub fn invalidate_all() {
    let mut m = slots().lock().unwrap();
    for s in m.values_mut() {
        s.gen += 1;
        s.index = None;
    }
}

/// Is a fresh index cached for `root`? (diagnostics and tests)
#[allow(dead_code)]
pub fn is_cached(root: &str) -> bool {
    let key = key_of(&super::root_path(root));
    slots().lock().unwrap().get(&key).and_then(fresh).is_some()
}

/// Lower is better; None = no match. `qmask` = `char_mask(q)`.
fn score(e: &Entry, q: &str, qmask: u64) -> Option<usize> {
    let len = e.path.len();
    if q.is_empty() {
        return Some(e.depth as usize * 10 + len / 10);
    }
    // every kind of match below implies a subsequence match, so reject cheaply first
    if e.mask & qmask != qmask || !is_subsequence(e.lower.as_bytes(), q.as_bytes()) {
        return None;
    }
    let name = &e.lower[e.name_at as usize..];
    Some(if name.starts_with(q) {
        len
    } else if name.contains(q) {
        100 + len
    } else if e.lower.contains(q) {
        200 + len
    } else {
        // subsequence match ("srcapp" -> src/app.py)
        400 + len
    })
}

/// Best `limit` matches for `query` (directories end with "/"), best first.
pub fn query(ix: &FileIndex, query: &str, limit: usize) -> Vec<String> {
    let q = query.trim().to_lowercase().replace('\\', "/");
    let q = q.trim_start_matches("./");
    let limit = limit.clamp(1, 1000);
    let qmask = char_mask(q);
    let mut scored: Vec<(usize, u32)> = ix.entries.iter().enumerate().filter_map(|(i, e)| score(e, q, qmask).map(|s| (s, i as u32))).collect();
    let cmp = |a: &(usize, u32), b: &(usize, u32)| a.0.cmp(&b.0).then_with(|| ix.entries[a.1 as usize].path.cmp(&ix.entries[b.1 as usize].path));
    if scored.len() > limit {
        scored.select_nth_unstable_by(limit - 1, cmp);
        scored.truncate(limit);
    }
    scored.sort_unstable_by(cmp);
    scored
        .into_iter()
        .map(|(_, i)| {
            let e = &ix.entries[i as usize];
            if e.is_dir {
                format!("{}/", e.path)
            } else {
                e.path.to_string()
            }
        })
        .collect()
}
