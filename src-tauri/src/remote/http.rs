//! HTTP surface: router, security-header middleware (Host allowlist + nonce CSP), the web client,
//! pairing endpoints, whoami/logout and the blob route.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::connect_info::Connected;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Extension, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

use super::auth::{clear_cookie, cookie_name, random_bytes, session_cookie, Bucket, Device};
use super::hub::{AuthError, Bridge, ByeReason, Hub, PairOutcome, RemoteError, WaitOutcome};
use super::RemoteConfig;

const INDEX_HTML: &str = include_str!("../../remote/index.html");
const ICON_SVG: &[u8] = include_bytes!("../../remote/icon.svg");

/// Connection addresses: the client (`peer`) and the local address it connected to (`local`).
#[derive(Clone, Copy, Debug)]
pub struct ConnAddrs {
    pub peer: SocketAddr,
    pub local: SocketAddr,
}

impl Connected<axum::serve::IncomingStream<'_, tokio::net::TcpListener>> for ConnAddrs {
    fn connect_info(stream: axum::serve::IncomingStream<'_, tokio::net::TcpListener>) -> Self {
        let peer = *stream.remote_addr();
        let local = stream.io().local_addr().unwrap_or(peer);
        ConnAddrs { peer, local }
    }
}

/// Per-response CSP nonce.
#[derive(Clone, Debug)]
pub struct Nonce(pub String);

/// The Host value that passed the allowlist (lowercase), used for the Origin check and CSP.
#[derive(Clone, Debug)]
pub struct ValidHost(pub String);

pub fn router<B: Bridge>(hub: Arc<Hub<B>>) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/index.html", get(index))
        .route("/icon.svg", get(icon))
        .route("/manifest.webmanifest", get(manifest))
        .route("/api/pair", post(pair::<B>).layer(DefaultBodyLimit::max(4096)))
        .route("/api/pair/wait", get(pair_wait::<B>))
        .route("/api/whoami", get(whoami::<B>))
        .route("/api/logout", post(logout::<B>).layer(DefaultBodyLimit::max(4096)))
        .route("/ws", get(super::ws::ws_upgrade::<B>))
        .route("/api/blob/{conv}/{msg}/{slot}/{idx}", get(blob::<B>))
        .fallback(not_found)
        .layer(middleware::from_fn_with_state(hub.clone(), guard::<B>))
        .with_state(hub)
}

/// `axum::serve` for one listener until the hub shuts down.
pub async fn serve<B: Bridge>(hub: Arc<Hub<B>>, listener: tokio::net::TcpListener) {
    let app = router(hub.clone());
    let signal = hub.shutdown_signal();
    if let Err(e) = axum::serve(listener, app.into_make_service_with_connect_info::<ConnAddrs>())
        .with_graceful_shutdown(signal)
        .await
    {
        eprintln!("[remote] server error: {e}");
    }
}

// ---------------------------------------------------------------------------------------------
// Validation helpers (pure, unit-tested)
// ---------------------------------------------------------------------------------------------

/// Splits "host:port", "[v6]:port", "host" → (host lowercase without brackets, port).
pub fn split_host_port(s: &str) -> Option<(String, Option<u16>)> {
    let s = s.trim();
    if s.is_empty() || s.len() > 255 {
        return None;
    }
    if let Some(rest) = s.strip_prefix('[') {
        let end = rest.find(']')?;
        let host = &rest[..end];
        let after = &rest[end + 1..];
        let port = match after.strip_prefix(':') {
            Some(p) => Some(p.parse::<u16>().ok()?),
            None if after.is_empty() => None,
            None => return None,
        };
        return Some((host.to_ascii_lowercase(), port));
    }
    match s.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => Some((h.to_ascii_lowercase(), Some(p.parse::<u16>().ok()?))),
        Some(_) => None, // bare IPv6 without brackets is not a valid Host
        None => Some((s.to_ascii_lowercase(), None)),
    }
}

fn host_header(headers: &HeaderMap, name: &str) -> Option<String> {
    headers.get(name)?.to_str().ok().map(|s| s.split(',').next().unwrap_or("").trim().to_string())
}

/// True when the request may use proxy headers (X-Forwarded-*, CF-Connecting-IP).
pub fn trusted_proxy(cfg: &RemoteConfig, peer: SocketAddr) -> bool {
    cfg.behind_proxy && peer.ip().to_canonical().is_loopback()
}

/// Host allowlist (DNS-rebinding defense). Accepted: the local address the client connected to,
/// every bound IP, `localhost`/`127.0.0.1`/`[::1]` when loopback is bound or used, with the actual
/// port; configured extra hosts with or without a port. `X-Forwarded-Host` replaces `Host` only
/// for a trusted local proxy. Anything else → 421.
pub fn check_host(cfg: &RemoteConfig, local: SocketAddr, peer: SocketAddr, headers: &HeaderMap) -> Result<String, StatusCode> {
    let raw = if trusted_proxy(cfg, peer) {
        host_header(headers, "x-forwarded-host").or_else(|| host_header(headers, "host"))
    } else {
        host_header(headers, "host")
    }
    .ok_or(StatusCode::MISDIRECTED_REQUEST)?;
    let (host, port) = split_host_port(&raw).ok_or(StatusCode::MISDIRECTED_REQUEST)?;

    // configured extra hosts: hostname match, port optional (unless the entry itself has one)
    for extra in &cfg.extra_hosts {
        if let Some((eh, ep)) = split_host_port(extra) {
            if eh == host && (ep.is_none() || ep == port) {
                return Ok(raw.to_ascii_lowercase());
            }
        }
    }

    let lport = local.port();
    let port_ok = match port {
        Some(p) => p == lport,
        None => lport == 80,
    };
    if !port_ok {
        return Err(StatusCode::MISDIRECTED_REQUEST);
    }
    let Ok(ip) = host.parse::<IpAddr>() else {
        if host == "localhost" {
            let loop_bound = local.ip().to_canonical().is_loopback()
                || cfg.bind.iter().any(|b| b.parse::<IpAddr>().map(|i| i.is_loopback() || i.is_unspecified()).unwrap_or(false));
            if loop_bound {
                return Ok(raw.to_ascii_lowercase());
            }
        }
        return Err(StatusCode::MISDIRECTED_REQUEST);
    };
    let ip = ip.to_canonical();
    let local_ip = local.ip().to_canonical();
    let bound = cfg.bind.iter().filter_map(|b| b.parse::<IpAddr>().ok()).any(|b| b.to_canonical() == ip);
    if ip == local_ip || bound || (ip.is_loopback() && local_ip.is_loopback()) {
        return Ok(raw.to_ascii_lowercase());
    }
    Err(StatusCode::MISDIRECTED_REQUEST)
}

/// `Origin` must be exactly `http://{host}` or `https://{host}`. Missing or `null` → 403.
pub fn check_origin(host: &str, headers: &HeaderMap) -> Result<(), StatusCode> {
    let o = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()).ok_or(StatusCode::FORBIDDEN)?;
    let o = o.trim().to_ascii_lowercase();
    if o == format!("http://{host}") || o == format!("https://{host}") {
        Ok(())
    } else {
        Err(StatusCode::FORBIDDEN)
    }
}

/// Client IP: `CF-Connecting-IP` / first `X-Forwarded-For` only from a trusted local proxy.
pub fn client_ip(cfg: &RemoteConfig, peer: SocketAddr, headers: &HeaderMap) -> IpAddr {
    if trusted_proxy(cfg, peer) {
        for h in ["cf-connecting-ip", "x-forwarded-for", "x-real-ip"] {
            if let Some(v) = headers.get(h).and_then(|v| v.to_str().ok()) {
                if let Some(ip) = v.split(',').next().and_then(|s| s.trim().parse::<IpAddr>().ok()) {
                    return ip.to_canonical();
                }
            }
        }
    }
    peer.ip().to_canonical()
}

/// Cookie `Secure` flag: only when a trusted proxy says the original request was HTTPS.
pub fn is_secure(cfg: &RemoteConfig, peer: SocketAddr, headers: &HeaderMap) -> bool {
    trusted_proxy(cfg, peer)
        && headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .map(|v| v.split(',').next().unwrap_or("").trim().eq_ignore_ascii_case("https"))
            .unwrap_or(false)
}

pub fn csp(nonce: &str, host: &str) -> String {
    format!(
        "default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; img-src 'self' data: blob:; \
         connect-src 'self' ws://{host} wss://{host}; manifest-src 'self'; base-uri 'none'; form-action 'none'; \
         frame-ancestors 'none'"
    )
}

pub fn json_error(status: StatusCode, code: &str, message: &str) -> Response {
    (status, axum::Json(json!({ "error": code, "message": message }))).into_response()
}

// ---------------------------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------------------------

async fn guard<B: Bridge>(State(hub): State<Arc<Hub<B>>>, ConnectInfo(addrs): ConnectInfo<ConnAddrs>, mut req: Request, next: Next) -> Response {
    let host = {
        let cfg = hub.cfg.read().unwrap();
        check_host(&cfg, addrs.local, addrs.peer, req.headers())
    };
    let host = match host {
        Ok(h) => h,
        Err(s) => {
            let mut r = (s, "Misdirected request").into_response();
            add_security_headers(r.headers_mut(), None, None);
            return r;
        }
    };
    let nonce = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random_bytes::<16>());
    req.extensions_mut().insert(Nonce(nonce.clone()));
    req.extensions_mut().insert(ValidHost(host.clone()));
    let mut resp = next.run(req).await;
    add_security_headers(resp.headers_mut(), Some(&nonce), Some(&host));
    resp
}

fn add_security_headers(h: &mut HeaderMap, nonce: Option<&str>, host: Option<&str>) {
    let csp_value = match (nonce, host) {
        (Some(n), Some(hst)) => csp(n, hst),
        _ => "default-src 'none'; frame-ancestors 'none'".to_string(),
    };
    if !h.contains_key(header::CONTENT_SECURITY_POLICY) {
        if let Ok(v) = HeaderValue::from_str(&csp_value) {
            h.insert(header::CONTENT_SECURITY_POLICY, v);
        }
    }
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    h.insert("cross-origin-opener-policy", HeaderValue::from_static("same-origin"));
    h.insert("cross-origin-resource-policy", HeaderValue::from_static("same-origin"));
    h.insert("permissions-policy", HeaderValue::from_static("camera=(), geolocation=(), microphone=(self)"));
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    if !h.contains_key(header::CACHE_CONTROL) {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
}

// ---------------------------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------------------------

async fn not_found() -> Response {
    json_error(StatusCode::NOT_FOUND, "not_found", "Not found")
}

async fn index(Extension(nonce): Extension<Nonce>) -> Response {
    let html = INDEX_HTML.replace("__NONCE__", &nonce.0);
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-store")],
        html,
    )
        .into_response()
}

async fn icon() -> Response {
    ([(header::CONTENT_TYPE, "image/svg+xml"), (header::CACHE_CONTROL, "public, max-age=86400")], ICON_SVG).into_response()
}

async fn manifest() -> Response {
    let m = json!({
        "name": "RouterChat Remote",
        "short_name": "RouterChat",
        "start_url": "/",
        "scope": "/",
        "display": "standalone",
        "background_color": "#161616",
        "theme_color": "#161616",
        "icons": [{ "src": "/icon.svg", "sizes": "any", "type": "image/svg+xml", "purpose": "any" }]
    });
    ([(header::CONTENT_TYPE, "application/manifest+json")], m.to_string()).into_response()
}

fn ua_of(headers: &HeaderMap) -> String {
    headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or("").chars().take(300).collect()
}

fn retry_response(code: &str, retry: Duration) -> Response {
    let secs = retry.as_secs().max(1);
    let mut r = (
        StatusCode::TOO_MANY_REQUESTS,
        axum::Json(json!({ "error": code, "message": "Too many attempts. Try again shortly.", "retryAfterMs": retry.as_millis() as u64 })),
    )
        .into_response();
    if let Ok(v) = HeaderValue::from_str(&secs.to_string()) {
        r.headers_mut().insert(header::RETRY_AFTER, v);
    }
    r
}

fn device_json(d: &Device) -> Value {
    json!({ "id": d.id, "name": d.name, "readOnly": d.read_only })
}

fn with_cookie(mut r: Response, v: HeaderValue) -> Response {
    r.headers_mut().append(header::SET_COOKIE, v);
    r
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairReq {
    #[serde(default)]
    secret: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    device_name: String,
}

async fn pair<B: Bridge>(
    State(hub): State<Arc<Hub<B>>>,
    ConnectInfo(addrs): ConnectInfo<ConnAddrs>,
    Extension(host): Extension<ValidHost>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if check_origin(&host.0, &headers).is_err() {
        return json_error(StatusCode::FORBIDDEN, "forbidden", "Bad origin");
    }
    let cfg = hub.config();
    let ip = client_ip(&cfg, addrs.peer, &headers);
    if let Err(retry) = hub.limiter.check(ip, super::auth::Bucket::Pair) {
        hub.audit("", &super::auth::ip_text(ip), "rate-limited", "pairing");
        return retry_response("rate_limited", retry);
    }
    if let Err(retry) = hub.limiter.check(ip, Bucket::PairGlobal) {
        hub.audit("", &super::auth::ip_text(ip), "rate-limited", "pairing (global)");
        return retry_response("rate_limited", retry);
    }
    let Ok(req) = serde_json::from_slice::<PairReq>(&body) else {
        return json_error(StatusCode::BAD_REQUEST, "bad_request", "Invalid request");
    };
    let ua = ua_of(&headers);
    let secure = is_secure(&cfg, addrs.peer, &headers);
    match hub.pair(req.secret.as_deref(), req.code.as_deref(), &req.device_name, &ua, ip) {
        PairOutcome::Approved { device, token } => {
            hub.shared.save_devices_bg();
            let r = (StatusCode::OK, axum::Json(json!({ "status": "approved", "device": device_json(&device) }))).into_response();
            with_cookie(r, session_cookie(&cookie_name(hub.port()), &token, secure, cfg.idle_expiry_days))
        }
        PairOutcome::Pending { pending_id, poll_token } => (
            StatusCode::ACCEPTED,
            axum::Json(json!({ "status": "pending", "pendingId": pending_id, "pollToken": poll_token })),
        )
            .into_response(),
        PairOutcome::BadCode { attempts_left } => (
            StatusCode::UNAUTHORIZED,
            axum::Json(json!({ "error": "bad_code", "message": "Wrong code", "attemptsLeft": attempts_left })),
        )
            .into_response(),
        PairOutcome::TooManyAttempts => {
            json_error(StatusCode::FORBIDDEN, "too_many_attempts", "Too many wrong codes. Open Pair a device again on your PC.")
        }
        PairOutcome::Closed => json_error(
            StatusCode::FORBIDDEN,
            "pairing_closed",
            "Pairing is closed. Open Settings → Remote control → Pair a device on your PC.",
        ),
        PairOutcome::TooManyDevices => {
            json_error(StatusCode::FORBIDDEN, "too_many_devices", "Too many paired devices. Revoke one on your PC first.")
        }
        PairOutcome::BadRequest => json_error(StatusCode::BAD_REQUEST, "bad_request", "Enter the pairing code"),
    }
}

#[derive(Deserialize)]
struct PairWaitQ {
    pending: String,
    poll: String,
}

async fn pair_wait<B: Bridge>(
    State(hub): State<Arc<Hub<B>>>,
    ConnectInfo(addrs): ConnectInfo<ConnAddrs>,
    headers: HeaderMap,
    Query(q): Query<PairWaitQ>,
) -> Response {
    let cfg = hub.config();
    let secure = is_secure(&cfg, addrs.peer, &headers);
    match hub.pair_wait(&q.pending, &q.poll).await {
        WaitOutcome::Approved { device, token } => {
            hub.shared.save_devices_bg();
            let r = (StatusCode::OK, axum::Json(json!({ "status": "approved", "device": device_json(&device) }))).into_response();
            with_cookie(r, session_cookie(&cookie_name(hub.port()), &token, secure, cfg.idle_expiry_days))
        }
        WaitOutcome::Pending => (StatusCode::ACCEPTED, axum::Json(json!({ "status": "pending" }))).into_response(),
        WaitOutcome::Denied => json_error(StatusCode::FORBIDDEN, "denied", "The request was denied on the PC"),
        WaitOutcome::Expired => json_error(StatusCode::GONE, "expired", "The pairing request expired"),
    }
}

fn auth_failure(e: AuthError) -> Response {
    match e {
        AuthError::Unauthorized => json_error(StatusCode::UNAUTHORIZED, "unauthorized", "Not paired"),
        AuthError::Reconfirm => json_error(
            StatusCode::UNAUTHORIZED,
            "reconfirm",
            "Waiting for desktop confirmation: this device connected from a new address",
        ),
    }
}

async fn whoami<B: Bridge>(State(hub): State<Arc<Hub<B>>>, ConnectInfo(addrs): ConnectInfo<ConnAddrs>, headers: HeaderMap) -> Response {
    let cfg = hub.config();
    let ip = client_ip(&cfg, addrs.peer, &headers);
    match hub.authenticate(&headers, addrs.peer, ip) {
        Ok((d, token)) => {
            let r = axum::Json(json!({
                "device": device_json(&d),
                "desktop": { "hostname": hub.opts.hostname, "version": hub.opts.version },
                "caps": { "allowAlways": cfg.allow_always, "allowEscalation": cfg.allow_escalation, "readOnlyCanStop": cfg.read_only_can_stop },
            }))
            .into_response();
            // sliding expiry: refresh the cookie's Max-Age
            let secure = is_secure(&cfg, addrs.peer, &headers);
            with_cookie(r, session_cookie(&cookie_name(hub.port()), &token, secure, cfg.idle_expiry_days))
        }
        Err(e) => auth_failure(e),
    }
}

async fn logout<B: Bridge>(
    State(hub): State<Arc<Hub<B>>>,
    ConnectInfo(addrs): ConnectInfo<ConnAddrs>,
    Extension(host): Extension<ValidHost>,
    headers: HeaderMap,
) -> Response {
    if check_origin(&host.0, &headers).is_err() {
        return json_error(StatusCode::FORBIDDEN, "forbidden", "Bad origin");
    }
    let cfg = hub.config();
    let ip = client_ip(&cfg, addrs.peer, &headers);
    let secure = is_secure(&cfg, addrs.peer, &headers);
    let clear = clear_cookie(&cookie_name(hub.port()), secure);
    let dev = match hub.authenticate(&headers, addrs.peer, ip) {
        Ok((d, _)) => Some(d),
        // a held device may still forget itself
        Err(AuthError::Reconfirm) => super::auth::read_cookie(&headers, &cookie_name(hub.port()))
            .and_then(|t| hub.shared.devices.lock().unwrap().authenticate_at(&t, 0, super::now_ms())),
        Err(AuthError::Unauthorized) => None,
    };
    if let Some(d) = dev {
        hub.shared.devices.lock().unwrap().revoke(&d.id);
        hub.shared.reconfirm.lock().unwrap().remove(&d.id);
        hub.shared.save_devices_bg();
        hub.kick_device(&d.id, ByeReason::Revoked);
        hub.audit(&d.name, &super::auth::ip_text(ip), "revoked", "forgotten on the device");
        hub.bridge.notify(super::hub::Notice::Status);
    }
    let r = StatusCode::NO_CONTENT.into_response();
    with_cookie(r, clear)
}

/// Decodes `data:<mime>[;base64],<data>` → (mime, bytes).
pub fn decode_data_url(s: &str) -> Option<(String, Vec<u8>)> {
    let rest = s.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mut parts = meta.split(';');
    let mime = parts.next().unwrap_or("").trim().to_ascii_lowercase();
    let is_b64 = meta.split(';').any(|p| p.trim().eq_ignore_ascii_case("base64"));
    let bytes = if is_b64 {
        let cleaned: String = data.chars().filter(|c| !c.is_whitespace()).collect();
        base64::engine::general_purpose::STANDARD
            .decode(cleaned.as_bytes())
            .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(cleaned.trim_end_matches('=').as_bytes()))
            .ok()?
    } else {
        percent_decode(data)
    };
    let mime_ok = !mime.is_empty()
        && mime.len() <= 100
        && mime.contains('/')
        && mime.chars().all(|c| c.is_ascii_alphanumeric() || "/+-.".contains(c));
    Some((if mime_ok { mime } else { "application/octet-stream".into() }, bytes))
}

fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let h = |c: u8| (c as char).to_digit(16);
            if let (Some(a), Some(c)) = (h(b[i + 1]), h(b[i + 2])) {
                out.push((a * 16 + c) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    out
}

async fn blob<B: Bridge>(
    State(hub): State<Arc<Hub<B>>>,
    ConnectInfo(addrs): ConnectInfo<ConnAddrs>,
    Path((conv, msg, slot, idx)): Path<(String, String, String, u32)>,
    headers: HeaderMap,
) -> Response {
    let cfg = hub.config();
    let ip = client_ip(&cfg, addrs.peer, &headers);
    let dev = match hub.authenticate(&headers, addrs.peer, ip) {
        Ok((d, _)) => d,
        Err(e) => return auth_failure(e),
    };
    if !matches!(slot.as_str(), "img" | "tool" | "att") || conv.len() > 64 || msg.len() > 64 {
        return json_error(StatusCode::BAD_REQUEST, "bad_request", "Bad blob address");
    }
    if let Err(retry) = hub.limiter.check(ip, Bucket::Blob) {
        return retry_response("rate_limited", retry);
    }
    let payload = json!({ "convId": conv, "msgId": msg, "slot": slot, "index": idx });
    let data = match hub.forward(&dev, "blob.get", payload).await {
        Ok(v) => v,
        Err(e) => return blob_error(e),
    };
    let Some(url) = data.get("dataUrl").and_then(Value::as_str) else {
        return json_error(StatusCode::NOT_FOUND, "not_found", "No such blob");
    };
    let Some((mime, bytes)) = decode_data_url(url) else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal", "Bad blob data");
    };
    let mut r = Response::new(Body::from(bytes));
    let h = r.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&mime) {
        h.insert(header::CONTENT_TYPE, v);
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=31536000, immutable"));
    h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_static("inline"));
    if mime.starts_with("image/svg") || mime.contains("xml") || mime.starts_with("text/html") {
        h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
    }
    r
}

fn blob_error(e: RemoteError) -> Response {
    let status = match e.code.as_str() {
        "not_found" => StatusCode::NOT_FOUND,
        "desktop_unavailable" => StatusCode::SERVICE_UNAVAILABLE,
        "timeout" => StatusCode::GATEWAY_TIMEOUT,
        "bad_request" => StatusCode::BAD_REQUEST,
        "forbidden" | "read_only" => StatusCode::FORBIDDEN,
        _ => StatusCode::BAD_GATEWAY,
    };
    json_error(status, &e.code, &e.message)
}
