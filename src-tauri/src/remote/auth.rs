//! Auth primitives: tokens, short codes, cookies, pairing tickets, pending devices,
//! the persistent device store, the audit log and the rate limiter.
//!
//! Only SHA-256 hashes of session tokens are ever stored. Token comparison is constant time.

use std::collections::{HashMap, VecDeque};
use std::io::{self, Write};
use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, HeaderValue};
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::{now_ms, AuditEntry};

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// Fills `N` bytes from the OS RNG.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).expect("OS random number generator unavailable");
    b
}

/// 32 random bytes as base64url without padding (43 characters).
pub fn random_token() -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<32>())
}

/// Shorter random id (12 bytes → 16 base64url characters) for pending ids and connection-independent ids.
pub fn random_id() -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<12>())
}

/// 8 Crockford base32 characters (40 bits), without the dash. Display with [`format_code`].
pub fn short_code() -> String {
    let b = random_bytes::<5>();
    let mut v: u64 = 0;
    for x in b {
        v = (v << 8) | x as u64;
    }
    let mut out = String::with_capacity(8);
    for i in (0..8).rev() {
        out.push(CROCKFORD[((v >> (i * 5)) & 31) as usize] as char);
    }
    out
}

/// "K7QM4XPD" → "K7QM-4XPD".
pub fn format_code(code: &str) -> String {
    if code.len() == 8 {
        format!("{}-{}", &code[..4], &code[4..])
    } else {
        code.to_string()
    }
}

/// Uppercase, strip dashes and whitespace, map O→0 and I/L→1 (Crockford decoding rules).
pub fn normalize_code(input: &str) -> String {
    input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '_')
        .map(|c| match c.to_ascii_uppercase() {
            'O' => '0',
            'I' | 'L' => '1',
            u => u,
        })
        .collect()
}

pub fn hash_token(t: &str) -> [u8; 32] {
    Sha256::digest(t.as_bytes()).into()
}

/// Constant-time equality (false when lengths differ).
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    a.ct_eq(b).into()
}

/// Cookies ignore ports, so the port is part of the name to avoid collisions between instances.
pub fn cookie_name(port: u16) -> String {
    format!("rc_sid_{port}")
}

pub fn session_cookie(name: &str, token: &str, secure: bool, max_age_days: u32) -> HeaderValue {
    let max_age = (max_age_days.max(1) as u64) * 86_400;
    let mut s = format!("{name}={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age}");
    if secure {
        s.push_str("; Secure");
    }
    HeaderValue::from_str(&s).unwrap_or_else(|_| HeaderValue::from_static("invalid=1; Max-Age=0"))
}

pub fn clear_cookie(name: &str, secure: bool) -> HeaderValue {
    let mut s = format!("{name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
    if secure {
        s.push_str("; Secure");
    }
    HeaderValue::from_str(&s).unwrap_or_else(|_| HeaderValue::from_static("invalid=1; Max-Age=0"))
}

/// Reads a cookie value from every `Cookie` header; surrounding quotes are removed.
pub fn read_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    for hv in headers.get_all(axum::http::header::COOKIE) {
        let Ok(s) = hv.to_str() else { continue };
        for part in s.split(';') {
            let Some((k, v)) = part.trim().split_once('=') else { continue };
            if k.trim() == name {
                let v = v.trim();
                let v = v.strip_prefix('"').and_then(|x| x.strip_suffix('"')).unwrap_or(v);
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

/// "iPhone · Safari" style name from a user agent.
pub fn name_from_ua(ua: &str) -> String {
    let device = if ua.contains("iPhone") {
        "iPhone"
    } else if ua.contains("iPad") {
        "iPad"
    } else if ua.contains("Android") {
        "Android"
    } else if ua.contains("Windows") {
        "Windows PC"
    } else if ua.contains("Macintosh") || ua.contains("Mac OS X") {
        "Mac"
    } else if ua.contains("CrOS") {
        "Chromebook"
    } else if ua.contains("Linux") {
        "Linux PC"
    } else {
        "Device"
    };
    let browser = if ua.contains("Edg/") || ua.contains("EdgA/") || ua.contains("EdgiOS/") {
        Some("Edge")
    } else if ua.contains("SamsungBrowser") {
        Some("Samsung Internet")
    } else if ua.contains("Firefox/") || ua.contains("FxiOS/") {
        Some("Firefox")
    } else if ua.contains("CriOS/") || ua.contains("Chrome/") {
        Some("Chrome")
    } else if ua.contains("Safari/") {
        Some("Safari")
    } else {
        None
    };
    match browser {
        Some(b) => format!("{device} · {b}"),
        None => device.to_string(),
    }
}

/// ≤ 40 characters, no control characters, whitespace collapsed; falls back to a name from the user agent.
pub fn sanitize_name(s: &str, ua: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let truncated: String = cleaned.chars().take(40).collect();
    let t = truncated.trim().to_string();
    if t.is_empty() {
        name_from_ua(ua).chars().take(40).collect()
    } else {
        t
    }
}

/// Canonical text form of an IP (IPv4-mapped IPv6 → IPv4).
pub fn ip_text(ip: IpAddr) -> String {
    ip.to_canonical().to_string()
}

pub fn to_hex(b: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push(H[(x >> 4) as usize] as char);
        s.push(H[(x & 15) as usize] as char);
    }
    s
}

pub fn from_hex32(s: &str) -> Option<[u8; 32]> {
    let s = s.as_bytes();
    if s.len() != 64 {
        return None;
    }
    let val = |c: u8| -> Option<u8> {
        match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            b'A'..=b'F' => Some(c - b'A' + 10),
            _ => None,
        }
    };
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = (val(s[2 * i])? << 4) | val(s[2 * i + 1])?;
    }
    Some(out)
}

mod hex32 {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(v: &[u8; 32], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&super::to_hex(v))
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<[u8; 32], D::Error> {
        let s = String::deserialize(d)?;
        super::from_hex32(&s).ok_or_else(|| serde::de::Error::custom("bad token hash"))
    }
}

// ---------------------------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------------------------

pub const PAIR_ATTEMPTS: u8 = 5;

pub struct PairingTicket {
    secret_hash: [u8; 32],
    code: String,
    pub expires_at: u64,
    pub read_only: bool,
    attempts_left: u8,
    pub url_base: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum TicketCheck {
    Ok,
    Wrong { attempts_left: u8 },
    Burned,
    Closed,
}

impl PairingTicket {
    /// Returns the ticket and the plaintext secret (only ever placed in the QR URL fragment).
    pub fn new(url_base: &str, ttl_ms: u64, read_only: bool, now: u64) -> (Self, String) {
        let secret = random_token();
        (
            Self {
                secret_hash: hash_token(&secret),
                code: short_code(),
                expires_at: now + ttl_ms,
                read_only,
                attempts_left: PAIR_ATTEMPTS,
                url_base: url_base.to_string(),
            },
            secret,
        )
    }
    pub fn code(&self) -> &str {
        &self.code
    }
    pub fn attempts_left(&self) -> u8 {
        self.attempts_left
    }
    pub fn is_open(&self, now: u64) -> bool {
        now < self.expires_at && self.attempts_left > 0
    }
    fn fail(&mut self) -> TicketCheck {
        self.attempts_left = self.attempts_left.saturating_sub(1);
        if self.attempts_left == 0 {
            TicketCheck::Burned
        } else {
            TicketCheck::Wrong { attempts_left: self.attempts_left }
        }
    }
    pub fn check_secret(&mut self, secret: &str, now: u64) -> TicketCheck {
        if !self.is_open(now) {
            return TicketCheck::Closed;
        }
        if ct_eq(&hash_token(secret), &self.secret_hash) {
            TicketCheck::Ok
        } else {
            self.fail()
        }
    }
    pub fn check_code(&mut self, code: &str, now: u64) -> TicketCheck {
        if !self.is_open(now) {
            return TicketCheck::Closed;
        }
        if ct_eq(normalize_code(code).as_bytes(), self.code.as_bytes()) {
            TicketCheck::Ok
        } else {
            self.fail()
        }
    }
}

pub struct PendingDevice {
    pub id: String,
    pub poll_hash: [u8; 32],
    pub name: String,
    pub ua: String,
    pub ip: IpAddr,
    pub read_only: bool,
    pub expires_at: u64,
    pub decision: Option<bool>,
    /// set when approved: the device record and the plaintext token for the Set-Cookie of the waiting poll
    pub issued: Option<(Device, String)>,
    pub waker: Arc<tokio::sync::Notify>,
}

// ---------------------------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub id: String,
    pub name: String,
    #[serde(with = "hex32")]
    pub token_hash: [u8; 32],
    pub created_at: u64,
    pub last_seen_at: u64,
    pub last_ip: String,
    pub user_agent: String,
    pub read_only: bool,
    #[serde(default)]
    pub trust_any_ip: bool,
}

impl Device {
    /// New device plus its plaintext session token.
    pub fn issue(name: &str, ua: &str, ip: IpAddr, read_only: bool, now: u64) -> (Device, String) {
        let token = random_token();
        (
            Device {
                id: random_id(),
                name: name.to_string(),
                token_hash: hash_token(&token),
                created_at: now,
                last_seen_at: now,
                last_ip: ip_text(ip),
                user_agent: ua.chars().take(300).collect(),
                read_only,
                trust_any_ip: false,
            },
            token,
        )
    }
}

#[derive(Serialize, Deserialize)]
struct StoreFile {
    version: u32,
    devices: Vec<Device>,
}

pub struct DeviceStore {
    path: Option<PathBuf>,
    devices: Vec<Device>,
    dirty: bool,
}

impl DeviceStore {
    /// `app_data_dir/remote/devices.json` (token hashes only, hex). A corrupt file is moved aside.
    pub fn load(path: PathBuf) -> Self {
        let devices = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<StoreFile>(&bytes) {
                Ok(f) => f.devices,
                Err(e) => {
                    eprintln!("[remote] devices file unreadable ({e}); starting with no devices");
                    let _ = std::fs::rename(&path, path.with_extension("json.bad"));
                    Vec::new()
                }
            },
            Err(_) => Vec::new(),
        };
        Self { path: Some(path), devices, dirty: false }
    }

    pub fn in_memory() -> Self {
        Self { path: None, devices: Vec::new(), dirty: false }
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    /// Serialized file contents (clears the dirty flag). `None` for in-memory stores.
    pub fn snapshot(&mut self) -> Option<(PathBuf, Vec<u8>)> {
        self.dirty = false;
        let path = self.path.clone()?;
        let bytes = serde_json::to_vec_pretty(&StoreFile { version: 1, devices: self.devices.clone() }).ok()?;
        Some((path, bytes))
    }

    /// Writes tmp + rename (atomic replace).
    pub fn write_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        {
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(bytes)?;
            f.sync_all()?;
        }
        std::fs::rename(&tmp, path)
    }

    pub fn save(&mut self) -> io::Result<()> {
        match self.snapshot() {
            Some((p, b)) => Self::write_file(&p, &b),
            None => Ok(()),
        }
    }

    pub fn authenticate(&mut self, token: &str, idle_days: u32) -> Option<Device> {
        self.authenticate_at(token, idle_days, now_ms())
    }

    /// Expires idle devices, then compares the token hash with every device in constant time.
    pub fn authenticate_at(&mut self, token: &str, idle_days: u32, now: u64) -> Option<Device> {
        self.expire_idle(idle_days, now);
        let h = hash_token(token);
        let mut found: Option<usize> = None;
        for (i, d) in self.devices.iter().enumerate() {
            if ct_eq(&h, &d.token_hash) && found.is_none() {
                found = Some(i);
            }
        }
        found.map(|i| self.devices[i].clone())
    }

    /// Removes devices not seen for more than `idle_days` (0 = never expire). Returns removed ids.
    pub fn expire_idle(&mut self, idle_days: u32, now: u64) -> Vec<String> {
        if idle_days == 0 {
            return Vec::new();
        }
        let limit = idle_days as u64 * 86_400_000;
        let mut removed = Vec::new();
        self.devices.retain(|d| {
            let keep = now.saturating_sub(d.last_seen_at) <= limit;
            if !keep {
                removed.push(d.id.clone());
            }
            keep
        });
        if !removed.is_empty() {
            self.dirty = true;
        }
        removed
    }

    pub fn add(&mut self, d: Device, max: usize) -> Result<(), &'static str> {
        if self.devices.len() >= max.max(1) {
            return Err("too_many_devices");
        }
        self.devices.push(d);
        self.dirty = true;
        Ok(())
    }

    pub fn revoke(&mut self, id: &str) -> bool {
        let before = self.devices.len();
        self.devices.retain(|d| d.id != id);
        let changed = self.devices.len() != before;
        if changed {
            self.dirty = true;
        }
        changed
    }

    pub fn revoke_all(&mut self) -> Vec<String> {
        let ids: Vec<String> = self.devices.iter().map(|d| d.id.clone()).collect();
        if !ids.is_empty() {
            self.devices.clear();
            self.dirty = true;
        }
        ids
    }

    pub fn set(&mut self, id: &str, name: Option<String>, read_only: Option<bool>, trust_any_ip: Option<bool>) -> bool {
        let Some(d) = self.devices.iter_mut().find(|d| d.id == id) else { return false };
        if let Some(n) = name {
            let ua = d.user_agent.clone();
            d.name = sanitize_name(&n, &ua);
        }
        if let Some(r) = read_only {
            d.read_only = r;
        }
        if let Some(t) = trust_any_ip {
            d.trust_any_ip = t;
        }
        self.dirty = true;
        true
    }

    /// Slides the idle expiry. Returns true when the record changed.
    pub fn touch(&mut self, id: &str, now: u64) -> bool {
        let Some(d) = self.devices.iter_mut().find(|d| d.id == id) else { return false };
        d.last_seen_at = now;
        self.dirty = true;
        true
    }

    pub fn set_last_ip(&mut self, id: &str, ip: &str) -> bool {
        let Some(d) = self.devices.iter_mut().find(|d| d.id == id) else { return false };
        d.last_ip = ip.to_string();
        self.dirty = true;
        true
    }

    pub fn get(&self, id: &str) -> Option<Device> {
        self.devices.iter().find(|d| d.id == id).cloned()
    }

    pub fn list(&self) -> &[Device] {
        &self.devices
    }

    pub fn len(&self) -> usize {
        self.devices.len()
    }

    pub fn is_empty(&self) -> bool {
        self.devices.is_empty()
    }
}

// ---------------------------------------------------------------------------------------------
// Audit log: last 200 entries in memory, `audit.jsonl` on disk (rotated at 1 MiB) written by a
// dedicated thread so callers never block on file I/O.
// ---------------------------------------------------------------------------------------------

pub const AUDIT_MEM: usize = 200;
pub const AUDIT_ROTATE_BYTES: u64 = 1024 * 1024;

enum AuditCmd {
    Line(String),
    Flush(mpsc::Sender<()>),
}

pub struct AuditLog {
    mem: Mutex<VecDeque<AuditEntry>>,
    writer: Option<Mutex<mpsc::Sender<AuditCmd>>>,
}

impl AuditLog {
    pub fn new(path: Option<PathBuf>) -> Self {
        let mut mem = VecDeque::with_capacity(AUDIT_MEM);
        let writer = path.map(|p| {
            if let Ok(text) = std::fs::read_to_string(&p) {
                for line in text.lines().rev().take(AUDIT_MEM).collect::<Vec<_>>().into_iter().rev() {
                    if let Ok(e) = serde_json::from_str::<AuditEntry>(line) {
                        mem.push_back(e);
                    }
                }
            }
            let (tx, rx) = mpsc::channel::<AuditCmd>();
            let _ = std::thread::Builder::new().name("remote-audit".into()).spawn(move || audit_writer(p, rx));
            Mutex::new(tx)
        });
        Self { mem: Mutex::new(mem), writer }
    }

    pub fn push(&self, e: AuditEntry) {
        if let Some(w) = &self.writer {
            if let Ok(line) = serde_json::to_string(&e) {
                let _ = w.lock().unwrap().send(AuditCmd::Line(line));
            }
        }
        let mut m = self.mem.lock().unwrap();
        if m.len() >= AUDIT_MEM {
            m.pop_front();
        }
        m.push_back(e);
    }

    /// Newest first.
    pub fn recent(&self, limit: usize) -> Vec<AuditEntry> {
        let m = self.mem.lock().unwrap();
        m.iter().rev().take(limit).cloned().collect()
    }

    /// Waits (bounded) until queued lines are on disk.
    pub fn flush_blocking(&self, timeout: Duration) {
        if let Some(w) = &self.writer {
            let (tx, rx) = mpsc::channel();
            if w.lock().unwrap().send(AuditCmd::Flush(tx)).is_ok() {
                let _ = rx.recv_timeout(timeout);
            }
        }
    }
}

fn audit_writer(path: PathBuf, rx: mpsc::Receiver<AuditCmd>) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    while let Ok(cmd) = rx.recv() {
        match cmd {
            AuditCmd::Line(line) => {
                if std::fs::metadata(&path).map(|m| m.len() >= AUDIT_ROTATE_BYTES).unwrap_or(false) {
                    let _ = std::fs::rename(&path, path.with_extension("1.jsonl"));
                }
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
                    let _ = writeln!(f, "{line}");
                }
            }
            AuditCmd::Flush(done) => {
                let _ = done.send(());
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Shared persistent state (survives server restarts): devices, audit, re-confirmation requests.
// ---------------------------------------------------------------------------------------------

pub struct Shared {
    pub devices: Mutex<DeviceStore>,
    pub audit: AuditLog,
    /// device id → new IP awaiting desktop re-confirmation
    pub reconfirm: Mutex<HashMap<String, String>>,
    save_lock: Mutex<()>,
}

impl Shared {
    /// `dir` = `app_data_dir/remote`; `None` keeps everything in memory (tests, before init).
    pub fn new(dir: Option<PathBuf>) -> Arc<Self> {
        let (store, audit) = match dir {
            Some(d) => {
                let _ = std::fs::create_dir_all(&d);
                (DeviceStore::load(d.join("devices.json")), AuditLog::new(Some(d.join("audit.jsonl"))))
            }
            None => (DeviceStore::in_memory(), AuditLog::new(None)),
        };
        Arc::new(Self {
            devices: Mutex::new(store),
            audit,
            reconfirm: Mutex::new(HashMap::new()),
            save_lock: Mutex::new(()),
        })
    }

    /// Blocking save (call from `spawn_blocking` or a blocking context). Writes are serialized so
    /// the newest snapshot always lands last.
    pub fn save_devices(&self) -> io::Result<()> {
        let _g = self.save_lock.lock().unwrap();
        let snap = self.devices.lock().unwrap().snapshot();
        match snap {
            Some((p, b)) => DeviceStore::write_file(&p, &b),
            None => Ok(()),
        }
    }

    pub fn save_if_dirty(&self) -> io::Result<()> {
        if self.devices.lock().unwrap().is_dirty() {
            self.save_devices()
        } else {
            Ok(())
        }
    }

    /// Saves on the blocking pool when inside a tokio runtime, inline otherwise.
    pub fn save_devices_bg(self: &Arc<Self>) {
        let me = self.clone();
        match tokio::runtime::Handle::try_current() {
            Ok(h) => {
                h.spawn_blocking(move || {
                    if let Err(e) = me.save_devices() {
                        eprintln!("[remote] saving devices failed: {e}");
                    }
                });
            }
            Err(_) => {
                if let Err(e) = me.save_devices() {
                    eprintln!("[remote] saving devices failed: {e}");
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Rate limiting (token buckets)
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Bucket {
    /// 5 per minute per IP
    Pair,
    /// 20 per minute in total (keyed on 0.0.0.0)
    PairGlobal,
    /// 20 burst, 30 per minute per IP
    WsConnect,
    /// 120 burst, 10 per second per IP
    Blob,
}

impl Bucket {
    /// (capacity, refill per second)
    pub fn params(self) -> (f64, f64) {
        match self {
            Bucket::Pair => (5.0, 5.0 / 60.0),
            Bucket::PairGlobal => (20.0, 20.0 / 60.0),
            Bucket::WsConnect => (20.0, 0.5),
            Bucket::Blob => (120.0, 10.0),
        }
    }
}

#[derive(Clone, Debug)]
pub struct TokenBucket {
    tokens: f64,
    cap: f64,
    rate: f64,
    last: Instant,
}

impl TokenBucket {
    pub fn new(cap: f64, rate: f64, now: Instant) -> Self {
        Self { tokens: cap, cap, rate, last: now }
    }
    fn refill(&mut self, now: Instant) {
        let dt = now.saturating_duration_since(self.last).as_secs_f64();
        self.tokens = (self.tokens + dt * self.rate).min(self.cap);
        self.last = now;
    }
    /// Takes one token or returns how long until one is available.
    pub fn take(&mut self, now: Instant) -> Result<(), Duration> {
        self.refill(now);
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            Ok(())
        } else {
            let need = (1.0 - self.tokens) / self.rate.max(1e-9);
            Err(Duration::from_secs_f64(need).max(Duration::from_millis(1)))
        }
    }
    pub fn is_full(&mut self, now: Instant) -> bool {
        self.refill(now);
        self.tokens >= self.cap
    }
}

pub struct RateLimiter {
    buckets: Mutex<HashMap<(IpAddr, Bucket), TokenBucket>>,
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

impl RateLimiter {
    pub fn new() -> Self {
        Self { buckets: Mutex::new(HashMap::new()) }
    }

    pub fn check(&self, ip: IpAddr, b: Bucket) -> Result<(), Duration> {
        self.check_at(ip, b, Instant::now())
    }

    pub fn check_at(&self, ip: IpAddr, b: Bucket, now: Instant) -> Result<(), Duration> {
        let key_ip = if b == Bucket::PairGlobal { IpAddr::V4(Ipv4Addr::UNSPECIFIED) } else { ip.to_canonical() };
        let (cap, rate) = b.params();
        let mut m = self.buckets.lock().unwrap();
        if m.len() > 4096 {
            m.retain(|_, tb| !tb.is_full(now));
        }
        m.entry((key_ip, b)).or_insert_with(|| TokenBucket::new(cap, rate, now)).take(now)
    }

    /// Drops buckets that are full again (idle clients).
    pub fn sweep(&self) {
        let now = Instant::now();
        self.buckets.lock().unwrap().retain(|_, tb| !tb.is_full(now));
    }
}
