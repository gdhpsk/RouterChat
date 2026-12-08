//! `rcart` artifact protocol (SPEC §2.9): an in-memory LRU of artifact documents served to sandboxed iframes.
//!
//! The webview registers content with `artifact_put(id, version, content, mime)` and loads
//! `http://rcart.localhost/<id>/<version>` (Windows; `rcart://localhost/...` elsewhere) inside
//! `<iframe sandbox="allow-scripts">`. Every response carries the artifact CSP, so artifact script can't
//! fetch, can't load remote resources and can't navigate the app origin.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock};

use tauri::http::{header, Method, Request, Response, StatusCode};

/// Maximum number of stored (id, version) documents.
pub const MAX_ENTRIES: usize = 64;
/// Maximum size of one document (UTF-8 bytes).
pub const MAX_BYTES: usize = 8 * 1024 * 1024;
/// Maximum id length (characters).
pub const MAX_ID_LEN: usize = 128;

/// SPEC §2.9 — exact policy sent with every artifact response.
pub const ARTIFACT_CSP: &str = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'";

/// Webview labels allowed to load artifacts (`artifact` is the §2.9 child-webview fallback).
const ALLOWED_WEBVIEWS: &[&str] = &["main", "artifact"];

#[cfg(windows)]
pub const ORIGIN: &str = "http://rcart.localhost";
#[cfg(not(windows))]
pub const ORIGIN: &str = "rcart://localhost";

#[derive(Debug)]
pub struct Entry {
    pub mime: String,
    pub body: Vec<u8>,
}

/// Small LRU keyed by (id, version). Linear scans are fine at 64 entries.
#[derive(Debug)]
pub struct ArtifactCache {
    cap: usize,
    /// least recently used first
    entries: VecDeque<((String, u32), Arc<Entry>)>,
}

impl ArtifactCache {
    pub fn new(cap: usize) -> Self {
        Self { cap: cap.max(1), entries: VecDeque::new() }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Stores (or replaces) a document and marks it most recently used. Evicts the least recently used
    /// entries beyond the capacity.
    pub fn put(&mut self, id: &str, version: u32, body: Vec<u8>, mime: &str) -> Result<(), String> {
        validate_id(id)?;
        if body.len() > MAX_BYTES {
            return Err(format!(
                "Artifact is too large to preview ({:.1} MB; the limit is {} MB)",
                body.len() as f64 / (1024.0 * 1024.0),
                MAX_BYTES / (1024 * 1024)
            ));
        }
        self.entries.retain(|((i, v), _)| !(i == id && *v == version));
        self.entries.push_back(((id.to_string(), version), Arc::new(Entry { mime: sanitize_mime(mime), body })));
        while self.entries.len() > self.cap {
            self.entries.pop_front();
        }
        Ok(())
    }

    /// Looks up a document and marks it most recently used.
    pub fn get(&mut self, id: &str, version: u32) -> Option<Arc<Entry>> {
        let pos = self.entries.iter().position(|((i, v), _)| i == id && *v == version)?;
        let item = self.entries.remove(pos)?;
        let entry = item.1.clone();
        self.entries.push_back(item);
        Some(entry)
    }

    /// Removes every version of an artifact. Returns how many entries were dropped.
    pub fn drop_id(&mut self, id: &str) -> usize {
        let before = self.entries.len();
        self.entries.retain(|((i, _), _)| i != id);
        before - self.entries.len()
    }

    /// Keys, least recently used first (tests and diagnostics).
    pub fn keys(&self) -> Vec<(String, u32)> {
        self.entries.iter().map(|(k, _)| k.clone()).collect()
    }
}

fn cache() -> &'static Mutex<ArtifactCache> {
    static CACHE: OnceLock<Mutex<ArtifactCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(ArtifactCache::new(MAX_ENTRIES)))
}

fn with_cache<T>(f: impl FnOnce(&mut ArtifactCache) -> T) -> T {
    let mut guard = cache().lock().unwrap_or_else(|p| p.into_inner());
    f(&mut guard)
}

/// Ids are opaque strings chosen by the webview; they are percent-encoded in URLs.
pub fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty() {
        return Err("Artifact id is empty".into());
    }
    if id.chars().count() > MAX_ID_LEN {
        return Err(format!("Artifact id is longer than {MAX_ID_LEN} characters"));
    }
    if id.chars().any(|c| c.is_control()) {
        return Err("Artifact id contains control characters".into());
    }
    Ok(())
}

/// Keeps `type/subtype` plus simple parameters; anything malformed becomes `text/plain`.
pub fn sanitize_mime(mime: &str) -> String {
    let m = mime.trim();
    let ok = !m.is_empty()
        && m.len() <= 128
        && m.chars().all(|c| c.is_ascii_graphic() || c == ' ')
        && {
            let essence = m.split(';').next().unwrap_or("").trim();
            let mut parts = essence.split('/');
            let (a, b, rest) = (parts.next(), parts.next(), parts.next());
            let token = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "!#$&-^_.+".contains(c));
            matches!((a, b, rest), (Some(a), Some(b), None) if token(a) && token(b))
        };
    if ok {
        m.to_ascii_lowercase()
    } else {
        "text/plain".to_string()
    }
}

/// `Content-Type` header value: textual types get `charset=utf-8` unless they already name one
/// (content always arrives as a UTF-8 string).
pub fn content_type(mime: &str) -> String {
    let m = sanitize_mime(mime);
    let essence = m.split(';').next().unwrap_or("").trim().to_string();
    let textual = essence.starts_with("text/")
        || essence.ends_with("+xml")
        || essence.ends_with("+json")
        || matches!(essence.as_str(), "application/javascript" | "application/json" | "application/xml" | "image/svg+xml");
    if textual && !m.contains("charset=") {
        format!("{essence}; charset=utf-8")
    } else {
        m
    }
}

fn is_unreserved(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~')
}

pub fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if is_unreserved(b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `http://rcart.localhost/<percent-encoded id>/<version>`
pub fn artifact_url(id: &str, version: u32) -> String {
    format!("{ORIGIN}/{}/{version}", percent_encode(id))
}

/// Parses a request path `/<id>/<version>` (an optional trailing `/` is accepted). The query string, if
/// any, must already be stripped (`Uri::path()` does).
pub fn parse_path(path: &str) -> Option<(String, u32)> {
    let p = path.strip_prefix('/')?;
    let p = p.strip_suffix('/').unwrap_or(p);
    let mut parts = p.split('/');
    let (id, ver, rest) = (parts.next()?, parts.next()?, parts.next());
    if rest.is_some() || id.is_empty() || ver.is_empty() || !ver.bytes().all(|b| b.is_ascii_digit()) || ver.len() > 10 {
        return None;
    }
    let version: u32 = ver.parse().ok()?;
    let id = percent_decode(id)?;
    validate_id(&id).ok()?;
    Some((id, version))
}

fn base_response(status: StatusCode) -> tauri::http::response::Builder {
    Response::builder()
        .status(status)
        .header("Content-Security-Policy", ARTIFACT_CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header(header::CACHE_CONTROL, "no-store")
}

fn text_response(status: StatusCode, text: &str) -> Response<Vec<u8>> {
    base_response(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(text.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// Pure request → response mapping (the protocol handler only adds the global cache).
pub fn respond_with(cache: &mut ArtifactCache, method: &Method, path: &str) -> Response<Vec<u8>> {
    let head = method == Method::HEAD;
    if method != Method::GET && !head {
        let mut r = text_response(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed");
        r.headers_mut().insert(header::ALLOW, header::HeaderValue::from_static("GET, HEAD"));
        return r;
    }
    let Some((id, version)) = parse_path(path) else {
        return text_response(StatusCode::NOT_FOUND, "Not found");
    };
    let Some(entry) = cache.get(&id, version) else {
        return text_response(StatusCode::NOT_FOUND, "This preview is no longer available. Open the artifact again.");
    };
    let body = if head { Vec::new() } else { entry.body.clone() };
    base_response(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type(&entry.mime))
        .header(header::CONTENT_LENGTH, entry.body.len().to_string())
        .body(body)
        .unwrap_or_else(|_| text_response(StatusCode::INTERNAL_SERVER_ERROR, "Internal error"))
}

/// Registered by P99: `.register_asynchronous_uri_scheme_protocol("rcart", desktop::artifact_protocol)`.
pub fn artifact_protocol(
    ctx: tauri::UriSchemeContext<'_, tauri::Wry>,
    request: Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    let response = if !ALLOWED_WEBVIEWS.contains(&ctx.webview_label()) {
        text_response(StatusCode::FORBIDDEN, "Forbidden")
    } else {
        with_cache(|c| respond_with(c, request.method(), request.uri().path()))
    };
    responder.respond(response);
}

/// `artifact_put` body: stores the document and returns its URL.
pub fn put(id: &str, version: u32, content: String, mime: &str) -> Result<String, String> {
    with_cache(|c| c.put(id, version, content.into_bytes(), mime))?;
    Ok(artifact_url(id, version))
}

/// `artifact_drop` body.
pub fn drop_artifact(id: &str) {
    with_cache(|c| c.drop_id(id));
}
