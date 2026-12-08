//! Rust HTTP proxy for model providers (providers.md §6, SPEC §4.8).
//!
//! - `net_stream`: streaming request; framed events go out on a Tauri `Channel`, batched per
//!   network chunk. Exactly one terminal message (`End`, `Error` or `Cancelled`) is sent; the
//!   command resolves after it.
//! - `net_fetch`: buffered request (text or base64 response, 32 MiB cap).
//! - `net_cancel`: drops an in-flight `net_stream`/`net_fetch` (the TCP connection is closed).
//! - `net_probe`: quick GETs for local servers (Ollama, LM Studio).
//!
//! Security: only http/https; keys are injected from [`secrets`] only for the bound origin;
//! user-supplied credential headers are stripped when `auth` is set; redirects are followed by
//! hand so credentials are dropped on every cross-origin hop (including custom header names);
//! headers and bodies are never logged.
//!
//! This module tree is self-contained (no `crate::` paths) so it can be compiled through
//! `tests/net_harness.rs` before P99 wires it into `lib.rs`.

pub mod framer;
pub mod secrets;

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tokio::sync::oneshot;

use framer::Framer;

// ───────────────────────── types (providers.md §6.2 + SPEC §4.8 deltas)

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Framing {
    Sse,
    SseLines,
    Ndjson,
    #[default]
    None,
}

#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AuthStyle {
    Bearer,
    Header { name: String },
    None,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AuthSpec {
    pub provider_id: String,
    pub style: AuthStyle,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NetRequest {
    pub id: u64,
    /// "GET" | "POST" (any standard method is accepted)
    pub method: String,
    /// http(s) only
    pub url: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    /// UTF-8 request body
    pub body: Option<String>,
    /// binary request body (base64); mutually exclusive with `body`
    pub body_base64: Option<String>,
    /// net_fetch only: "text" (default) | "base64"
    pub response_type: Option<String>,
    pub auth: Option<AuthSpec>,
    #[serde(default)]
    pub framing: Framing,
    /// default 300_000 (also bounds the wait for response headers)
    pub idle_timeout_ms: Option<u64>,
    /// default 15_000 (TCP + TLS connect)
    pub connect_timeout_ms: Option<u64>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SseEvent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
    pub data: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "t", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum NetEvent {
    /// response headers arrived (status may be non-2xx; then Error follows)
    Open { status: u16, headers: Vec<(String, String)> },
    /// every complete event decoded from one network chunk
    Events { events: Vec<SseEvent> },
    /// SSE comment line (": OPENROUTER PROCESSING")
    Comment { text: String },
    /// non-2xx (body capped at 256 KB, `retryAfterMs` from `retry-after-ms`/`retry-after`) or a
    /// transport failure (`status: null`)
    Error { status: Option<u16>, message: String, body: Option<String>, retry_after_ms: Option<u64> },
    Cancelled,
    /// last message on success
    End { bytes: u64 },
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    /// text mode body ("" in base64 mode)
    pub body: String,
    /// base64 mode body
    pub body_base64: Option<String>,
}

// ───────────────────────── limits and defaults

pub const DEFAULT_IDLE_MS: u64 = 300_000;
pub const DEFAULT_CONNECT_MS: u64 = 15_000;
pub const ERROR_BODY_CAP: usize = 256 * 1024;
pub const FETCH_BODY_CAP: usize = 32 * 1024 * 1024;
/// a single SSE/NDJSON line larger than this aborts the stream
pub const MAX_LINE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_REDIRECTS: usize = 10;
pub const PROBE_TIMEOUT_MS: u64 = 400;
const MAX_PROBES: usize = 16;

// ───────────────────────── shared client

fn build_client(connect: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(concat!("RouterChat/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(connect)
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_keepalive(Duration::from_secs(60))
        // redirects are followed by `send_following_redirects` so credentials can be dropped
        // on cross-origin hops (reqwest only strips its own list of sensitive headers)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// The shared client: HTTP/2 via ALPN, gzip + brotli, connect timeout 15 s, pool idle 90 s,
/// user agent `RouterChat/<version>`. It does **not** follow redirects by itself.
pub fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| build_client(Duration::from_millis(DEFAULT_CONNECT_MS)))
}

/// Client for a non-default connect timeout (reqwest only has a client-level connect timeout);
/// a few variants are cached.
fn client_for(connect_ms: Option<u64>) -> reqwest::Client {
    let ms = connect_ms.unwrap_or(DEFAULT_CONNECT_MS).clamp(100, 120_000);
    if ms == DEFAULT_CONNECT_MS {
        return client().clone();
    }
    static EXTRA: OnceLock<Mutex<HashMap<u64, reqwest::Client>>> = OnceLock::new();
    let mut m = EXTRA.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap_or_else(|e| e.into_inner());
    if let Some(c) = m.get(&ms) {
        return c.clone();
    }
    if m.len() >= 8 {
        m.clear();
    }
    let c = build_client(Duration::from_millis(ms));
    m.insert(ms, c.clone());
    c
}

// ───────────────────────── cancellation

/// request id → (registration generation, cancel sender)
type CancelMap = HashMap<u64, (u64, oneshot::Sender<()>)>;

static CANCELS: OnceLock<Mutex<CancelMap>> = OnceLock::new();
static GENERATION: AtomicU64 = AtomicU64::new(1);

fn cancels() -> std::sync::MutexGuard<'static, CancelMap> {
    CANCELS.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap_or_else(|e| e.into_inner())
}

/// Registers `id`; a previous registration with the same id is replaced (its request keeps
/// running but can no longer be cancelled by id).
fn register_cancel(id: u64) -> (u64, oneshot::Receiver<()>) {
    let (tx, rx) = oneshot::channel();
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    cancels().insert(id, (generation, tx));
    (generation, rx)
}

fn unregister_cancel(id: u64, generation: u64) {
    let mut m = cancels();
    if m.get(&id).map(|(g, _)| *g == generation).unwrap_or(false) {
        m.remove(&id);
    }
}

/// Cancels an in-flight request. Returns false if it already finished (or never existed).
pub fn cancel(id: u64) -> bool {
    match cancels().remove(&id) {
        Some((_, tx)) => tx.send(()).is_ok(),
        None => false,
    }
}

// ───────────────────────── request preparation

struct Prepared {
    method: reqwest::Method,
    url: reqwest::Url,
    headers: reqwest::header::HeaderMap,
    body: Option<Vec<u8>>,
    auth: Option<AuthSpec>,
    idle: Duration,
    connect_ms: Option<u64>,
}

fn parse_url(s: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(s.trim()).map_err(|e| format!("Invalid URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("Only http and https URLs are allowed (got '{}')", url.scheme()));
    }
    if url.host_str().map(|h| h.is_empty()).unwrap_or(true) {
        return Err("The URL has no host".into());
    }
    Ok(url)
}

/// Headers reqwest/hyper manage themselves; user copies would corrupt the request.
const MANAGED_HEADERS: &[&str] = &["host", "content-length", "transfer-encoding", "connection", "keep-alive", "upgrade", "te", "trailer"];

fn prepare(req: &NetRequest) -> Result<Prepared, String> {
    let method = reqwest::Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes()).map_err(|_| format!("Invalid HTTP method '{}'", req.method))?;
    let url = parse_url(&req.url)?;
    if req.body.is_some() && req.body_base64.is_some() {
        return Err("Request has both body and bodyBase64; send only one".into());
    }
    let body = match (&req.body, &req.body_base64) {
        (Some(b), None) => Some(b.as_bytes().to_vec()),
        (None, Some(b64)) => Some(
            base64::engine::general_purpose::STANDARD
                .decode(b64.trim())
                .map_err(|e| format!("bodyBase64 is not valid base64: {e}"))?,
        ),
        _ => None,
    };
    let auth_name = req.auth.as_ref().and_then(secrets::auth_header_name);
    if let Some(a) = &req.auth {
        secrets::validate_provider_id(&a.provider_id)?;
        if let Some(n) = &auth_name {
            reqwest::header::HeaderName::from_bytes(n.as_bytes()).map_err(|_| format!("Invalid auth header name '{n}'"))?;
        }
    }
    let mut headers = reqwest::header::HeaderMap::new();
    for (k, v) in &req.headers {
        let lower = k.trim().to_ascii_lowercase();
        if lower.is_empty() || MANAGED_HEADERS.contains(&lower.as_str()) {
            continue;
        }
        if req.auth.is_some() && (secrets::AUTH_HEADER_NAMES.contains(&lower.as_str()) || auth_name.as_deref() == Some(lower.as_str())) {
            continue; // the key only ever comes from the secret store
        }
        let name = reqwest::header::HeaderName::from_bytes(lower.as_bytes()).map_err(|_| format!("Invalid header name '{k}'"))?;
        let value = reqwest::header::HeaderValue::from_str(v).map_err(|_| format!("Invalid value for header '{k}'"))?;
        headers.append(name, value);
    }
    Ok(Prepared {
        method,
        url,
        headers,
        body,
        auth: req.auth.clone(),
        idle: Duration::from_millis(req.idle_timeout_ms.unwrap_or(DEFAULT_IDLE_MS).max(1)),
        connect_ms: req.connect_timeout_ms,
    })
}

fn host_of(url: &reqwest::Url) -> String {
    match (url.host_str(), url.port()) {
        (Some(h), Some(p)) => format!("{h}:{p}"),
        (Some(h), None) => h.to_string(),
        _ => url.as_str().to_string(),
    }
}

fn root_cause(e: &(dyn std::error::Error + 'static)) -> String {
    let mut cur: &(dyn std::error::Error + 'static) = e;
    while let Some(next) = cur.source() {
        cur = next;
    }
    cur.to_string()
}

/// User-facing transport error text (never contains headers or bodies).
pub fn describe_reqwest_err(e: reqwest::Error, url: &reqwest::Url) -> String {
    let host = host_of(url);
    let e = e.without_url();
    let cause = root_cause(&e);
    if e.is_timeout() {
        format!("Timed out connecting to {host}")
    } else if e.is_connect() {
        format!("Could not connect to {host}: {cause}")
    } else if e.is_body() || e.is_decode() {
        format!("Stream interrupted: {cause}")
    } else {
        format!("Request to {host} failed: {cause}")
    }
}

fn fmt_secs(d: Duration) -> String {
    let ms = d.as_millis();
    if ms.is_multiple_of(1000) {
        format!("{}s", ms / 1000)
    } else {
        format!("{:.1}s", ms as f64 / 1000.0)
    }
}

/// Sends the request and follows up to [`MAX_REDIRECTS`] redirects by hand. The provider key is
/// attached only on hops whose origin equals the stored origin, and every credential header
/// (standard names, the custom auth header) is dropped on hops to another origin.
/// The wait for response headers is bounded by `p.idle`.
async fn send_following_redirects(p: &Prepared) -> Result<reqwest::Response, String> {
    if let Some(a) = &p.auth {
        if a.style != AuthStyle::None {
            secrets::ensure_loaded(&a.provider_id).await?;
        }
    }
    let client = client_for(p.connect_ms);
    let first_origin = secrets::url_origin(&p.url);
    let auth_name = p.auth.as_ref().and_then(secrets::auth_header_name);
    let mut method = p.method.clone();
    let mut url = p.url.clone();
    let mut body = p.body.clone();
    let mut headers = p.headers.clone();
    let mut hop = 0usize;
    loop {
        let same_origin = secrets::url_origin(&url) == first_origin;
        let mut hop_headers = headers.clone();
        if !same_origin {
            for n in secrets::AUTH_HEADER_NAMES {
                hop_headers.remove(*n);
            }
            if let Some(n) = &auth_name {
                hop_headers.remove(n.as_str());
            }
        }
        if let Some(a) = &p.auth {
            match secrets::auth_header(a, &url) {
                Ok(Some((name, value))) => {
                    let name = reqwest::header::HeaderName::from_bytes(name.as_bytes()).map_err(|_| "Invalid auth header name".to_string())?;
                    let mut value = reqwest::header::HeaderValue::from_str(&value).map_err(|_| "The stored key contains characters that cannot be sent in a header".to_string())?;
                    value.set_sensitive(true);
                    hop_headers.insert(name, value);
                }
                Ok(None) => {}
                // the first hop must match; later hops to another origin just go without the key
                Err(e) if hop == 0 => return Err(e),
                Err(_) => {}
            }
        }
        let mut rb = client.request(method.clone(), url.clone()).headers(hop_headers);
        if let Some(b) = &body {
            rb = rb.body(b.clone());
        }
        let resp = match tokio::time::timeout(p.idle, rb.send()).await {
            Err(_) => return Err(format!("No response from {} for {}", host_of(&url), fmt_secs(p.idle))),
            Ok(Err(e)) => return Err(describe_reqwest_err(e, &url)),
            Ok(Ok(r)) => r,
        };
        let status = resp.status();
        if !status.is_redirection() || status == reqwest::StatusCode::NOT_MODIFIED {
            return Ok(resp);
        }
        let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()).map(str::to_string) else {
            return Ok(resp); // 3xx without Location: hand it to the caller as-is
        };
        hop += 1;
        if hop > MAX_REDIRECTS {
            return Err(format!("Too many redirects (more than {MAX_REDIRECTS})"));
        }
        let next = url.join(&loc).map_err(|e| format!("Invalid redirect location: {e}"))?;
        if !matches!(next.scheme(), "http" | "https") {
            return Err(format!("Refusing to follow a redirect to a '{}' URL", next.scheme()));
        }
        let code = status.as_u16();
        let to_get = (code == 303 && method != reqwest::Method::HEAD) || (matches!(code, 301 | 302) && method == reqwest::Method::POST);
        if to_get {
            method = reqwest::Method::GET;
            body = None;
            headers.remove(reqwest::header::CONTENT_TYPE);
            headers.remove(reqwest::header::CONTENT_ENCODING);
        }
        url = next;
    }
}

fn pick_headers(h: &reqwest::header::HeaderMap) -> Vec<(String, String)> {
    h.iter()
        .take(200)
        .map(|(k, v)| (k.as_str().to_string(), v.to_str().map(str::to_string).unwrap_or_else(|_| String::from_utf8_lossy(v.as_bytes()).into_owned())))
        .collect()
}

// ───────────────────────── retry-after

/// Milliseconds to wait, from `retry-after-ms` (OpenAI) or `retry-after` (seconds or HTTP-date).
/// Capped at one hour.
pub fn retry_after(h: &reqwest::header::HeaderMap) -> Option<u64> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    if let Some(ms) = h.get("retry-after-ms").and_then(|v| v.to_str().ok()).and_then(|s| s.trim().parse::<f64>().ok()) {
        if ms.is_finite() && ms >= 0.0 {
            return Some((ms as u64).min(3_600_000));
        }
    }
    h.get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|s| parse_retry_after_value(s, now))
}

/// Parses a `Retry-After` value (delta seconds, possibly fractional, or an IMF-fixdate /
/// RFC 850 / asctime HTTP-date) relative to `now_unix` seconds. Result in ms, capped at 1 h.
pub fn parse_retry_after_value(s: &str, now_unix: u64) -> Option<u64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(secs) = s.parse::<f64>() {
        if !secs.is_finite() || secs < 0.0 {
            return None;
        }
        return Some(((secs * 1000.0) as u64).min(3_600_000));
    }
    let at = parse_http_date(s)?;
    Some((at.saturating_sub(now_unix) * 1000).min(3_600_000))
}

fn month_index(m: &str) -> Option<u32> {
    const M: [&str; 12] = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    let m = m.to_ascii_lowercase();
    M.iter().position(|x| *x == m).map(|i| i as u32 + 1)
}

/// days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm)
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_hms(t: &str) -> Option<(u32, u32, u32)> {
    let mut it = t.split(':');
    let h = it.next()?.parse().ok()?;
    let m = it.next()?.parse().ok()?;
    let s = it.next()?.parse().ok()?;
    (it.next().is_none() && h < 24 && m < 60 && s < 61).then_some((h, m, s))
}

/// Unix seconds of an HTTP-date (`Sun, 06 Nov 1994 08:49:37 GMT`, `Sunday, 06-Nov-94 08:49:37 GMT`,
/// `Sun Nov  6 08:49:37 1994`).
pub fn parse_http_date(s: &str) -> Option<u64> {
    let parts: Vec<&str> = s.split_whitespace().collect();
    let (y, mo, d, hms) = if parts.len() == 6 && parts[0].ends_with(',') {
        // IMF-fixdate
        (parts[3].parse::<i64>().ok()?, month_index(parts[2])?, parts[1].parse::<u32>().ok()?, parts[4])
    } else if parts.len() == 4 && parts[0].ends_with(',') {
        // RFC 850: Sunday, 06-Nov-94 08:49:37 GMT
        let dp: Vec<&str> = parts[1].split('-').collect();
        if dp.len() != 3 {
            return None;
        }
        let yy = dp[2].parse::<i64>().ok()?;
        let y = if dp[2].len() == 2 { if yy < 70 { 2000 + yy } else { 1900 + yy } } else { yy };
        (y, month_index(dp[1])?, dp[0].parse::<u32>().ok()?, parts[2])
    } else if parts.len() == 5 {
        // asctime: Sun Nov  6 08:49:37 1994
        (parts[4].parse::<i64>().ok()?, month_index(parts[1])?, parts[2].parse::<u32>().ok()?, parts[3])
    } else {
        return None;
    };
    if !(1..=31).contains(&d) {
        return None;
    }
    let (h, mi, se) = parse_hms(hms)?;
    let secs = days_from_civil(y, mo, d) * 86_400 + (h * 3600 + mi * 60 + se) as i64;
    u64::try_from(secs).ok()
}

// ───────────────────────── body reading

/// Reads the body up to `cap` bytes. `truncate`: stop silently at the cap; otherwise error.
async fn read_body(resp: &mut reqwest::Response, cap: usize, idle: Duration, truncate: bool) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let chunk = match tokio::time::timeout(idle, resp.chunk()).await {
            Err(_) => return Err(format!("No data from the server for {}", fmt_secs(idle))),
            Ok(Err(e)) => return Err(format!("Stream interrupted: {}", root_cause(&e.without_url()))),
            Ok(Ok(c)) => c,
        };
        let Some(bytes) = chunk else { break };
        if out.len() + bytes.len() > cap {
            if truncate {
                out.extend_from_slice(&bytes[..cap - out.len()]);
                break;
            }
            return Err(format!("The response is larger than {} MiB", cap / (1024 * 1024)));
        }
        out.extend_from_slice(&bytes);
    }
    Ok(out)
}

async fn read_error_body(resp: &mut reqwest::Response, idle: Duration) -> String {
    let bytes = read_body(resp, ERROR_BODY_CAP, idle.min(Duration::from_secs(30)), true).await.unwrap_or_default();
    String::from_utf8_lossy(&bytes).into_owned()
}

// ───────────────────────── streaming core

/// Runs one streaming request, sending events to `sink`. Returns `Ok(())` after a terminal
/// event was sent (End, or Error for a non-2xx status); `Err(message)` means the caller must
/// send the terminal Error. A failing sink (webview gone) aborts the request.
async fn run_stream<S>(p: Prepared, framing: Framing, sink: &S) -> Result<(), String>
where
    S: Fn(NetEvent) -> Result<(), String> + Send + Sync,
{
    let mut resp = send_following_redirects(&p).await?;
    let status = resp.status();
    sink(NetEvent::Open { status: status.as_u16(), headers: pick_headers(resp.headers()) })?;
    if !status.is_success() {
        let retry_after_ms = retry_after(resp.headers());
        let body = read_error_body(&mut resp, p.idle).await;
        let reason = status.canonical_reason().map(|r| format!(" {r}")).unwrap_or_default();
        sink(NetEvent::Error { status: Some(status.as_u16()), message: format!("HTTP {}{reason}", status.as_u16()), body: Some(body), retry_after_ms })?;
        return Ok(());
    }
    let mut framer = Framer::new(framing);
    let mut total = 0u64;
    loop {
        let chunk = match tokio::time::timeout(p.idle, resp.chunk()).await {
            Err(_) => return Err(format!("No data from the server for {}", fmt_secs(p.idle))),
            Ok(Err(e)) => return Err(format!("Stream interrupted: {}", root_cause(&e.without_url()))),
            Ok(Ok(c)) => c,
        };
        let Some(bytes) = chunk else { break };
        total += bytes.len() as u64;
        let out = framer.push(&bytes);
        for text in out.comments {
            sink(NetEvent::Comment { text })?;
        }
        if !out.events.is_empty() {
            sink(NetEvent::Events { events: out.events })?;
        }
        if framer.buffered() > MAX_LINE_BYTES {
            return Err(format!("The server sent a line longer than {} MiB", MAX_LINE_BYTES / (1024 * 1024)));
        }
    }
    let tail = framer.finish();
    for text in tail.comments {
        sink(NetEvent::Comment { text })?;
    }
    if !tail.events.is_empty() {
        sink(NetEvent::Events { events: tail.events })?;
    }
    sink(NetEvent::End { bytes: total })
}

/// Streams `req`, delivering events to `sink`; always ends with exactly one terminal event
/// (unless the sink itself fails). Cancellable through [`cancel`] with `req.id`.
pub async fn stream_with_sink<S>(req: NetRequest, sink: S)
where
    S: Fn(NetEvent) -> Result<(), String> + Send + Sync,
{
    let id = req.id;
    let (generation, rx) = register_cancel(id);
    let res = match prepare(&req) {
        Err(e) => Err(e),
        Ok(p) => {
            let framing = req.framing;
            let run = run_stream(p, framing, &sink);
            tokio::pin!(run);
            tokio::select! {
                biased;
                Ok(()) = rx => {
                    // dropping `run` drops the response → the connection is closed
                    let _ = sink(NetEvent::Cancelled);
                    Ok(())
                }
                r = &mut run => r,
            }
        }
    };
    unregister_cancel(id, generation);
    if let Err(message) = res {
        let _ = sink(NetEvent::Error { status: None, message, body: None, retry_after_ms: None });
    }
}

/// Buffered request (`net_fetch`), cancellable through [`cancel`] with `req.id`.
pub async fn fetch(req: NetRequest) -> Result<NetResponse, String> {
    let base64_mode = match req.response_type.as_deref().map(str::trim) {
        None | Some("") | Some("text") => false,
        Some("base64") => true,
        Some(other) => return Err(format!("Unknown responseType '{other}' (use \"text\" or \"base64\")")),
    };
    let p = prepare(&req)?;
    let (generation, rx) = register_cancel(req.id);
    let work = async {
        let mut resp = send_following_redirects(&p).await?;
        let status = resp.status();
        let headers = pick_headers(resp.headers());
        let bytes = if status.is_success() {
            read_body(&mut resp, FETCH_BODY_CAP, p.idle, false).await?
        } else {
            read_body(&mut resp, ERROR_BODY_CAP, p.idle.min(Duration::from_secs(30)), true).await.unwrap_or_default()
        };
        Ok::<NetResponse, String>(if base64_mode && status.is_success() {
            NetResponse { status: status.as_u16(), headers, body: String::new(), body_base64: Some(base64::engine::general_purpose::STANDARD.encode(&bytes)) }
        } else {
            NetResponse { status: status.as_u16(), headers, body: String::from_utf8_lossy(&bytes).into_owned(), body_base64: None }
        })
    };
    tokio::pin!(work);
    let res = tokio::select! {
        biased;
        Ok(()) = rx => Err("cancelled".to_string()),
        r = &mut work => r,
    };
    unregister_cancel(req.id, generation);
    res
}

/// GETs every URL with a short timeout and no auth; true for a 2xx answer.
pub async fn probe(urls: Vec<String>) -> Vec<bool> {
    let client = client_for(Some(PROBE_TIMEOUT_MS));
    let handles: Vec<_> = urls
        .into_iter()
        .enumerate()
        .map(|(i, u)| {
            let client = client.clone();
            tokio::spawn(async move {
                if i >= MAX_PROBES {
                    return false;
                }
                let Ok(url) = parse_url(&u) else { return false };
                match client.get(url).timeout(Duration::from_millis(PROBE_TIMEOUT_MS)).send().await {
                    Ok(r) => r.status().is_success(),
                    Err(_) => false,
                }
            })
        })
        .collect();
    let mut out = Vec::with_capacity(handles.len());
    for h in handles {
        out.push(h.await.unwrap_or(false));
    }
    out
}

// ───────────────────────── commands

/// Streaming request. Resolves after End/Error/Cancelled has been sent on `on_event`.
#[tauri::command]
pub async fn net_stream(req: NetRequest, on_event: Channel<NetEvent>) -> Result<(), String> {
    stream_with_sink(req, move |ev| on_event.send(ev).map_err(|e| e.to_string())).await;
    Ok(())
}

/// Buffered request for catalogs, account info, non-streaming completions and binary
/// downloads (`responseType: "base64"`). Bodies are capped at 32 MiB (256 KB for non-2xx).
#[tauri::command]
pub async fn net_fetch(req: NetRequest) -> Result<NetResponse, String> {
    fetch(req).await
}

/// Cancels an in-flight `net_stream`/`net_fetch` (drops the connection). False if finished.
#[tauri::command]
pub fn net_cancel(id: u64) -> bool {
    cancel(id)
}

/// Probes local servers (Ollama, LM Studio): GET, 400 ms timeout, no auth.
#[tauri::command]
pub async fn net_probe(urls: Vec<String>) -> Vec<bool> {
    probe(urls).await
}
