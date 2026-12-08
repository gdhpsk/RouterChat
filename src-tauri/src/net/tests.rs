//! Tests for the net proxy, framer and secrets (providers.md §11, SPEC P04 acceptance).
//! Network tests use a tiny HTTP/1.1 mock server on `127.0.0.1` (tokio `TcpListener`); secrets
//! tests use an in-memory store so Windows Credential Manager is never touched.

use super::framer::{Framer, FramerOut};
use super::secrets::{self, SecretStore};
use super::*;

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex as StdMutex, Once};

use base64::Engine as _;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

// ───────────────────────── shared setup

#[derive(Default)]
struct MemoryStore {
    map: StdMutex<HashMap<String, String>>,
}

impl SecretStore for MemoryStore {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        if account.starts_with("provider:broken") {
            return Err("store unavailable (test)".into());
        }
        Ok(self.map.lock().unwrap().get(account).cloned())
    }
    fn set(&self, account: &str, value: &str) -> Result<(), String> {
        if account.starts_with("provider:broken") {
            return Err("store unavailable (test)".into());
        }
        self.map.lock().unwrap().insert(account.to_string(), value.to_string());
        Ok(())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        if account.starts_with("provider:broken") {
            return Err("store unavailable (test)".into());
        }
        self.map.lock().unwrap().remove(account);
        Ok(())
    }
}

fn config_dir() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("routerchat-net-tests-{}", std::process::id()))
}

fn setup() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        assert!(secrets::install_store(Box::new(MemoryStore::default())), "store installed after first use");
        let dir = config_dir();
        let _ = std::fs::remove_dir_all(&dir);
        secrets::init(dir);
        // providers whose id starts with "deny" refuse to move
        secrets::set_confirm_hook(Box::new(|provider, _origin| !provider.starts_with("deny")));
    });
}

fn next_id() -> u64 {
    static N: AtomicU64 = AtomicU64::new(1_000_000);
    N.fetch_add(1, Ordering::SeqCst)
}

fn request(method: &str, url: &str, framing: Framing) -> NetRequest {
    NetRequest { id: next_id(), method: method.into(), url: url.into(), framing, ..Default::default() }
}

type Events = Arc<StdMutex<Vec<NetEvent>>>;

fn collector() -> (Events, impl Fn(NetEvent) -> Result<(), String> + Send + Sync + 'static) {
    let events: Events = Arc::new(StdMutex::new(Vec::new()));
    let e2 = events.clone();
    (events, move |ev| {
        e2.lock().unwrap().push(ev);
        Ok(())
    })
}

fn terminal_count(events: &[NetEvent]) -> usize {
    events.iter().filter(|e| matches!(e, NetEvent::Error { .. } | NetEvent::Cancelled | NetEvent::End { .. })).count()
}

fn all_data(events: &[NetEvent]) -> Vec<String> {
    events
        .iter()
        .flat_map(|e| match e {
            NetEvent::Events { events } => events.iter().map(|x| x.data.clone()).collect(),
            _ => vec![],
        })
        .collect()
}

// ───────────────────────── mock HTTP server

#[derive(Clone, Debug)]
struct Recorded {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Recorded {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
    fn header_count(&self, name: &str) -> usize {
        self.headers.iter().filter(|(k, _)| k == name).count()
    }
}

type Handler = Arc<dyn Fn(Recorded, TcpStream) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

fn handler<F, Fut>(f: F) -> Handler
where
    F: Fn(Recorded, TcpStream) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = ()> + Send + 'static,
{
    Arc::new(move |r, s| Box::pin(f(r, s)))
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

async fn read_request(s: &mut TcpStream) -> Option<Recorded> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 8192];
    let head_end = loop {
        if let Some(i) = find(&buf, b"\r\n\r\n") {
            break i;
        }
        let n = s.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_string();
    let path = first.next()?.to_string();
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    let len = headers.iter().find(|(k, _)| k == "content-length").and_then(|(_, v)| v.parse::<usize>().ok()).unwrap_or(0);
    let mut body = buf[head_end + 4..].to_vec();
    while body.len() < len {
        let n = s.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    Some(Recorded { method, path, headers, body })
}

/// Starts a server; every connection serves one request through `h`.
async fn serve(h: Handler) -> (String, Arc<StdMutex<Vec<Recorded>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let log: Arc<StdMutex<Vec<Recorded>>> = Arc::new(StdMutex::new(Vec::new()));
    let log2 = log.clone();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            let h = h.clone();
            let log = log2.clone();
            tokio::spawn(async move {
                if let Some(r) = read_request(&mut s).await {
                    log.lock().unwrap().push(r.clone());
                    h(r, s).await;
                }
            });
        }
    });
    (format!("http://{addr}"), log)
}

async fn respond(mut s: TcpStream, status: &str, headers: &[(&str, &str)], body: &[u8]) {
    let mut head = format!("HTTP/1.1 {status}\r\n");
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str(&format!("Content-Length: {}\r\nConnection: close\r\n\r\n", body.len()));
    let _ = s.write_all(head.as_bytes()).await;
    let _ = s.write_all(body).await;
    let _ = s.flush().await;
    let _ = s.shutdown().await;
}

/// Close-delimited streaming response: headers, then each part flushed separately.
async fn respond_stream(mut s: TcpStream, status: &str, ctype: &str, parts: Vec<Vec<u8>>, gap_ms: u64) {
    let head = format!("HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n");
    let _ = s.write_all(head.as_bytes()).await;
    let _ = s.flush().await;
    for p in parts {
        tokio::time::sleep(Duration::from_millis(gap_ms)).await;
        if s.write_all(&p).await.is_err() {
            return;
        }
        let _ = s.flush().await;
    }
    let _ = s.shutdown().await;
}

// ───────────────────────── framer

fn push_all(f: &mut Framer, chunks: &[&[u8]]) -> FramerOut {
    let mut out = FramerOut::default();
    for c in chunks {
        let o = f.push(c);
        out.events.extend(o.events);
        out.comments.extend(o.comments);
    }
    let o = f.finish();
    out.events.extend(o.events);
    out.comments.extend(o.comments);
    out
}

fn datas(out: &FramerOut) -> Vec<String> {
    out.events.iter().map(|e| e.data.clone()).collect()
}

#[test]
fn framer_sse_crlf() {
    let mut f = Framer::new(Framing::Sse);
    let out = f.push(b"data: a\r\n\r\ndata: b\r\n\r\n");
    assert_eq!(datas(&out), vec!["a", "b"]);
}

#[test]
fn framer_crlf_split_across_chunks() {
    let mut f = Framer::new(Framing::Sse);
    assert!(f.push(b"data: a\r").events.is_empty());
    assert!(f.push(b"\n\r").events.is_empty());
    let out = f.push(b"\n");
    assert_eq!(datas(&out), vec!["a"]);
    // and in SseLines mode the line itself is dispatched as soon as its \n arrives
    let mut f = Framer::new(Framing::SseLines);
    assert!(f.push(b"data: x\r").events.is_empty());
    assert_eq!(datas(&f.push(b"\n")), vec!["x"]);
}

#[test]
fn framer_multibyte_utf8_split_at_every_byte() {
    let text = "data: {\"t\":\"héllo € 𝄞 日本\"}\n\n";
    let bytes = text.as_bytes();
    for mode in [Framing::Sse, Framing::SseLines, Framing::Ndjson] {
        for i in 0..=bytes.len() {
            let mut f = Framer::new(mode);
            let out = push_all(&mut f, &[&bytes[..i], &bytes[i..]]);
            let expected = if mode == Framing::Ndjson { text.trim_end().to_string() } else { "{\"t\":\"héllo € 𝄞 日本\"}".to_string() };
            assert_eq!(datas(&out), vec![expected], "mode {mode:?} split at {i}");
            assert!(!datas(&out)[0].contains('\u{FFFD}'));
        }
    }
    // byte-by-byte
    let mut f = Framer::new(Framing::Sse);
    let chunks: Vec<&[u8]> = bytes.chunks(1).collect();
    assert_eq!(datas(&push_all(&mut f, &chunks)), vec!["{\"t\":\"héllo € 𝄞 日本\"}"]);
}

#[test]
fn framer_multiline_data_joins_with_newline() {
    let mut f = Framer::new(Framing::Sse);
    let out = f.push(b"event: message\ndata: line1\ndata: line2\ndata:\n\n");
    assert_eq!(out.events, vec![SseEvent { event: Some("message".into()), data: "line1\nline2\n".into() }]);
}

#[test]
fn framer_comments() {
    let mut f = Framer::new(Framing::Sse);
    let out = f.push(b": OPENROUTER PROCESSING\n\n:\n:  \ndata: x\n\n");
    assert_eq!(out.comments, vec!["OPENROUTER PROCESSING"]);
    assert_eq!(datas(&out), vec!["x"]);
    let mut f = Framer::new(Framing::SseLines);
    let out = f.push(b":keep-alive\ndata: y\n");
    assert_eq!(out.comments, vec!["keep-alive"]);
    assert_eq!(datas(&out), vec!["y"]);
}

#[test]
fn framer_drops_done() {
    for mode in [Framing::Sse, Framing::SseLines] {
        let mut f = Framer::new(mode);
        let out = push_all(&mut f, &[b"data: {\"x\":1}\n\ndata: [DONE]\n\n"]);
        assert_eq!(datas(&out), vec!["{\"x\":1}"], "{mode:?}");
    }
}

#[test]
fn framer_missing_trailing_blank_line() {
    let mut f = Framer::new(Framing::Sse);
    assert!(f.push(b"data: tail").events.is_empty());
    assert_eq!(datas(&f.finish()), vec!["tail"]);
    let mut f = Framer::new(Framing::Sse);
    assert!(f.push(b"data: a\n").events.is_empty());
    assert_eq!(datas(&f.finish()), vec!["a"]);
    let mut f = Framer::new(Framing::SseLines);
    assert_eq!(datas(&push_all(&mut f, &[b"data: a\ndata: b"])), vec!["a", "b"]);
}

#[test]
fn framer_ndjson() {
    let mut f = Framer::new(Framing::Ndjson);
    let out = push_all(&mut f, &[b"{\"a\":1}\n\n  \n{\"b\":", b"2}\r\n{\"c\":3}"]);
    assert_eq!(datas(&out), vec!["{\"a\":1}", "{\"b\":2}", "{\"c\":3}"]);
    assert!(out.events.iter().all(|e| e.event.is_none()));
}

#[test]
fn framer_sse_lines_dispatches_without_blank_lines() {
    let mut f = Framer::new(Framing::SseLines);
    let out = f.push(b"event: x\ndata: a\n\ndata: b\ndata: c\n");
    assert_eq!(
        out.events,
        vec![
            SseEvent { event: Some("x".into()), data: "a".into() },
            SseEvent { event: None, data: "b".into() },
            SseEvent { event: None, data: "c".into() },
        ]
    );
}

#[test]
fn framer_field_parsing_and_bom() {
    let mut f = Framer::new(Framing::Sse);
    let out = f.push("\u{FEFF}data:x\n\ndata:  two\nid: 5\nretry: 10\nfoo: bar\n\nevent: e\n\n".as_bytes());
    assert_eq!(datas(&out), vec!["x", " two"]);
    // an event with no data is not dispatched, and its name does not leak into the next one
    let out = f.push(b"data: z\n\n");
    assert_eq!(out.events, vec![SseEvent { event: None, data: "z".into() }]);
}

#[test]
fn framer_none_mode_is_utf8_safe() {
    let text = "plain € text 𝄞";
    let bytes = text.as_bytes();
    for i in 0..=bytes.len() {
        let mut f = Framer::new(Framing::None);
        let out = push_all(&mut f, &[&bytes[..i], &bytes[i..]]);
        assert_eq!(datas(&out).concat(), text, "split at {i}");
    }
    let mut f = Framer::new(Framing::None);
    let out = push_all(&mut f, &[&[0xEF, 0xBB], &[0xBF, b'h', b'i']]);
    assert_eq!(datas(&out).concat(), "hi");
}

#[test]
fn framer_invalid_utf8_is_replaced_not_fatal() {
    let mut f = Framer::new(Framing::Sse);
    let out = f.push(b"data: a\xFFb\n\n");
    assert_eq!(datas(&out), vec!["a\u{FFFD}b"]);
}

// ───────────────────────── retry-after / http dates

#[test]
fn retry_after_values() {
    let t = 784_111_777; // Sun, 06 Nov 1994 08:49:37 GMT
    assert_eq!(parse_http_date("Sun, 06 Nov 1994 08:49:37 GMT"), Some(t));
    assert_eq!(parse_http_date("Sunday, 06-Nov-94 08:49:37 GMT"), Some(t));
    assert_eq!(parse_http_date("Sun Nov  6 08:49:37 1994"), Some(t));
    assert_eq!(parse_retry_after_value("120", 0), Some(120_000));
    assert_eq!(parse_retry_after_value(" 1.5 ", 0), Some(1_500));
    assert_eq!(parse_retry_after_value("Sun, 06 Nov 1994 08:49:37 GMT", t - 10), Some(10_000));
    assert_eq!(parse_retry_after_value("Sun, 06 Nov 1994 08:49:37 GMT", t + 10), Some(0));
    assert_eq!(parse_retry_after_value("999999", 0), Some(3_600_000));
    assert_eq!(parse_retry_after_value("-1", 0), None);
    assert_eq!(parse_retry_after_value("soon", 0), None);

    let mut h = reqwest::header::HeaderMap::new();
    h.insert("retry-after", "3".parse().unwrap());
    assert_eq!(retry_after(&h), Some(3_000));
    h.insert("retry-after-ms", "250".parse().unwrap());
    assert_eq!(retry_after(&h), Some(250));
}

// ───────────────────────── serde shapes (JS contract)

#[test]
fn serde_shapes() {
    let req: NetRequest = serde_json::from_value(json!({
        "id": 7, "method": "POST", "url": "https://openrouter.ai/api/v1/chat/completions",
        "headers": [["Content-Type", "application/json"]], "body": "{}",
        "auth": { "providerId": "openrouter", "style": { "type": "bearer" } },
        "framing": "sse-lines", "idleTimeoutMs": 1000
    }))
    .unwrap();
    assert_eq!(req.framing, Framing::SseLines);
    assert_eq!(req.headers, vec![("Content-Type".to_string(), "application/json".to_string())]);
    assert_eq!(req.auth.as_ref().unwrap().style, AuthStyle::Bearer);
    assert_eq!(req.idle_timeout_ms, Some(1000));

    let req: NetRequest = serde_json::from_value(json!({
        "id": 8, "method": "GET", "url": "http://x", "bodyBase64": "AAE=", "responseType": "base64",
        "auth": { "providerId": "anthropic", "style": { "type": "header", "name": "x-api-key" } }
    }))
    .unwrap();
    assert_eq!(req.framing, Framing::None);
    assert_eq!(req.body_base64.as_deref(), Some("AAE="));
    assert_eq!(req.auth.unwrap().style, AuthStyle::Header { name: "x-api-key".into() });
    for (s, f) in [("sse", Framing::Sse), ("ndjson", Framing::Ndjson), ("none", Framing::None)] {
        assert_eq!(serde_json::from_value::<Framing>(json!(s)).unwrap(), f);
    }

    let v = serde_json::to_value(NetEvent::Error { status: Some(429), message: "HTTP 429".into(), body: Some("{}".into()), retry_after_ms: Some(7000) }).unwrap();
    assert_eq!(v, json!({ "t": "error", "status": 429, "message": "HTTP 429", "body": "{}", "retryAfterMs": 7000 }));
    let v = serde_json::to_value(NetEvent::Events { events: vec![SseEvent { event: None, data: "x".into() }, SseEvent { event: Some("ping".into()), data: "y".into() }] }).unwrap();
    assert_eq!(v, json!({ "t": "events", "events": [{ "data": "x" }, { "event": "ping", "data": "y" }] }));
    assert_eq!(serde_json::to_value(NetEvent::Open { status: 200, headers: vec![("a".into(), "b".into())] }).unwrap(), json!({ "t": "open", "status": 200, "headers": [["a", "b"]] }));
    assert_eq!(serde_json::to_value(NetEvent::Comment { text: "c".into() }).unwrap(), json!({ "t": "comment", "text": "c" }));
    assert_eq!(serde_json::to_value(NetEvent::Cancelled).unwrap(), json!({ "t": "cancelled" }));
    assert_eq!(serde_json::to_value(NetEvent::End { bytes: 3 }).unwrap(), json!({ "t": "end", "bytes": 3 }));
    let v = serde_json::to_value(NetResponse { status: 200, headers: vec![], body: String::new(), body_base64: Some("AA==".into()) }).unwrap();
    assert_eq!(v, json!({ "status": 200, "headers": [], "body": "", "bodyBase64": "AA==" }));
    let v = serde_json::to_value(secrets::SecretStatus { provider_id: "p".into(), present: true, hint: Some("abcd".into()), origin: Some("https://x".into()), backend: "file" }).unwrap();
    assert_eq!(v, json!({ "providerId": "p", "present": true, "hint": "abcd", "origin": "https://x", "backend": "file" }));
}

// ───────────────────────── origins and auth_header

fn bearer(id: &str) -> AuthSpec {
    AuthSpec { provider_id: id.into(), style: AuthStyle::Bearer }
}

fn url(s: &str) -> reqwest::Url {
    reqwest::Url::parse(s).unwrap()
}

#[test]
fn normalize_origin_rules() {
    assert_eq!(secrets::normalize_origin("https://api.example.com/").unwrap(), "https://api.example.com");
    assert_eq!(secrets::normalize_origin(" https://API.Example.COM:443/v1/chat?x=1 ").unwrap(), "https://api.example.com");
    assert_eq!(secrets::normalize_origin("http://localhost:11434").unwrap(), "http://localhost:11434");
    assert_eq!(secrets::normalize_origin("http://127.0.0.1:80/").unwrap(), "http://127.0.0.1");
    assert_eq!(secrets::normalize_origin("https://bücher.example").unwrap(), "https://xn--bcher-kva.example");
    assert!(secrets::normalize_origin("ftp://example.com").is_err());
    assert!(secrets::normalize_origin("not a url").is_err());
    assert!(secrets::normalize_origin("file:///c:/x").is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn auth_header_origin_matching() {
    setup();
    let st = secrets::set("auth-match".into(), "https://api.example.com/v1/".into(), "  sk-test-1234567890  ".into()).await.unwrap();
    assert_eq!(st.origin.as_deref(), Some("https://api.example.com"));
    assert_eq!(st.hint.as_deref(), Some("7890"));
    assert_eq!(st.backend, "credential-manager");
    let a = bearer("auth-match");
    let ok = |u: &str| secrets::auth_header(&a, &url(u));
    assert_eq!(ok("https://api.example.com/v1/chat").unwrap(), Some(("authorization".into(), "Bearer sk-test-1234567890".into())));
    assert!(ok("https://api.example.com:443/x").unwrap().is_some(), "explicit default port");
    assert!(ok("https://API.EXAMPLE.com/x").unwrap().is_some(), "host case");
    assert!(ok("https://api.example.com").unwrap().is_some(), "no trailing slash");
    assert!(ok("http://api.example.com/v1").is_err(), "scheme");
    assert!(ok("https://api.example.com:8443/v1").is_err(), "port");
    assert!(ok("https://evil.example.com/v1").is_err(), "host");
    assert!(ok("https://sub.api.example.com/v1").is_err(), "subdomain");
    assert!(ok("https://api.example.com.evil.net/v1").is_err(), "suffix");
    let msg = ok("https://evil.example.com/").unwrap_err();
    assert!(msg.contains("https://api.example.com") && msg.contains("https://evil.example.com"), "{msg}");

    // IDN: stored as punycode, matches both spellings
    secrets::set("auth-idn".into(), "https://bücher.example".into(), "key-idn-abcdef".into()).await.unwrap();
    let idn = AuthSpec { provider_id: "auth-idn".into(), style: AuthStyle::Header { name: "X-Api-Key".into() } };
    assert_eq!(secrets::auth_header(&idn, &url("https://xn--bcher-kva.example/v1")).unwrap(), Some(("x-api-key".into(), "key-idn-abcdef".into())));
    assert!(secrets::auth_header(&idn, &url("https://BÜCHER.example/v1")).unwrap().is_some());
    assert!(secrets::auth_header(&idn, &url("https://bucher.example/v1")).is_err());

    // style none / unknown provider → nothing
    let none = AuthSpec { provider_id: "auth-match".into(), style: AuthStyle::None };
    assert_eq!(secrets::auth_header(&none, &url("https://api.example.com")).unwrap(), None);
    secrets::ensure_loaded("auth-unknown").await.unwrap();
    assert_eq!(secrets::auth_header(&bearer("auth-unknown"), &url("https://api.example.com")).unwrap(), None);
}

// ───────────────────────── secrets store behaviour

#[tokio::test(flavor = "multi_thread")]
async fn secrets_roundtrip_and_validation() {
    setup();
    let st = secrets::set("sec-rt".into(), "https://openrouter.ai".into(), "sk-or-v1-abcdefgh".into()).await.unwrap();
    assert!(st.present);
    let all = secrets::status(vec!["sec-rt".into(), "sec-missing".into()]).await.unwrap();
    assert_eq!(all[0], st);
    assert!(!all[1].present && all[1].hint.is_none() && all[1].origin.is_none());
    secrets::delete("sec-rt".into()).await.unwrap();
    assert!(!secrets::status(vec!["sec-rt".into()]).await.unwrap()[0].present);
    secrets::delete("sec-rt".into()).await.unwrap(); // deleting twice is fine

    assert!(secrets::set("sec-rt".into(), "https://x.com".into(), "   ".into()).await.is_err());
    assert!(secrets::set("bad id!".into(), "https://x.com".into(), "k".into()).await.is_err());
    assert!(secrets::set("sec-rt".into(), "ftp://x.com".into(), "key".into()).await.is_err());
    assert!(secrets::set("sec-rt".into(), "https://x.com".into(), "a\nb".into()).await.is_err());
    assert!(secrets::set("sec-rt".into(), "https://x.com".into(), "k".repeat(1001)).await.is_err());
    assert!(secrets::status(vec!["../x".into()]).await.is_err());
    // short keys get no hint
    assert_eq!(secrets::set("sec-short".into(), "https://x.com".into(), "abc".into()).await.unwrap().hint, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn secrets_file_fallback_when_keyring_fails() {
    setup();
    let st = secrets::set("broken-1".into(), "https://api.mistral.ai".into(), "mistral-key-0001".into()).await.unwrap();
    assert_eq!(st.backend, "file");
    assert_eq!(st.hint.as_deref(), Some("0001"));
    let file: Value = serde_json::from_str(&std::fs::read_to_string(config_dir().join("secrets.json")).unwrap()).unwrap();
    assert_eq!(file["secrets"]["broken-1"]["origin"], "https://api.mistral.ai");
    assert_eq!(secrets::status(vec!["broken-1".into()]).await.unwrap()[0].backend, "file");
    // the key is still injected for its origin
    assert!(secrets::auth_header(&bearer("broken-1"), &url("https://api.mistral.ai/v1")).unwrap().is_some());
    // working providers keep using the protected store
    assert_eq!(secrets::set("sec-ok-2".into(), "https://api.groq.com".into(), "gsk-0000000002".into()).await.unwrap().backend, "credential-manager");
    secrets::delete("broken-1".into()).await.unwrap();
    assert!(!secrets::status(vec!["broken-1".into()]).await.unwrap()[0].present);
    let still = std::fs::read_to_string(config_dir().join("secrets.json")).unwrap_or_default();
    assert!(!still.contains("mistral-key-0001"));
}

#[tokio::test(flavor = "multi_thread")]
async fn rebind_requires_confirmation() {
    setup();
    secrets::set("rebind-ok".into(), "https://a.example".into(), "key-rebind-ok".into()).await.unwrap();
    let st = secrets::rebind("rebind-ok".into(), "https://b.example/v1".into()).await.unwrap();
    assert_eq!(st.origin.as_deref(), Some("https://b.example"));
    assert!(secrets::auth_header(&bearer("rebind-ok"), &url("https://b.example/x")).unwrap().is_some());
    assert!(secrets::auth_header(&bearer("rebind-ok"), &url("https://a.example/x")).is_err());

    // refused by the confirm hook → "cancelled", origin unchanged
    secrets::set("deny-1".into(), "https://a.example".into(), "key-deny-1111".into()).await.unwrap();
    assert_eq!(secrets::rebind("deny-1".into(), "https://evil.example".into()).await.unwrap_err(), "cancelled");
    let st = secrets::status(vec!["deny-1".into()]).await.unwrap();
    assert_eq!(st[0].origin.as_deref(), Some("https://a.example"));
    assert!(secrets::auth_header(&bearer("deny-1"), &url("https://evil.example/")).is_err());

    // same origin → no confirmation needed (the hook would refuse "deny-*")
    let st = secrets::rebind("deny-1".into(), "https://A.example/".into()).await.unwrap();
    assert_eq!(st.origin.as_deref(), Some("https://a.example"));

    // nothing stored
    assert!(secrets::rebind("rebind-none".into(), "https://b.example".into()).await.is_err());
}

// ───────────────────────── streaming over the network

#[tokio::test(flavor = "multi_thread")]
async fn stream_sse_end_to_end() {
    setup();
    let (base, _) = serve(handler(|_r, s| async move {
        respond_stream(
            s,
            "200 OK",
            "text/event-stream",
            vec![
                b": OPENROUTER PROCESSING\n\n".to_vec(),
                "data: {\"c\":\"h\u{e9}".as_bytes()[..14].to_vec(), // ends inside é
                "data: {\"c\":\"h\u{e9}".as_bytes()[14..].to_vec(),
                b"llo\"}\r\n\r\ndata: {\"c\":\"!\"}\n\n".to_vec(),
                b"data: [DONE]\n\n".to_vec(),
            ],
            20,
        )
        .await
    }))
    .await;
    let mut req = request("POST", &format!("{base}/v1/chat"), Framing::Sse);
    req.body = Some("{\"stream\":true}".into());
    req.headers = vec![("Content-Type".into(), "application/json".into())];
    let (events, sink) = collector();
    stream_with_sink(req, sink).await;
    let ev = events.lock().unwrap().clone();
    assert!(matches!(ev[0], NetEvent::Open { status: 200, .. }), "{ev:?}");
    assert!(ev.contains(&NetEvent::Comment { text: "OPENROUTER PROCESSING".into() }));
    assert_eq!(all_data(&ev), vec!["{\"c\":\"héllo\"}", "{\"c\":\"!\"}"]);
    assert_eq!(terminal_count(&ev), 1);
    assert!(matches!(ev.last(), Some(NetEvent::End { bytes }) if *bytes > 0), "{ev:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_injects_key_and_strips_user_auth_headers() {
    setup();
    let (base, log) = serve(handler(|_r, s| async move { respond_stream(s, "200 OK", "text/event-stream", vec![b"data: ok\n\n".to_vec()], 0).await })).await;
    secrets::set("inject-1".into(), base.clone(), "sk-inject-123456".into()).await.unwrap();
    let mut req = request("POST", &format!("{base}/v1/chat"), Framing::SseLines);
    req.body = Some("{}".into());
    req.headers = vec![
        ("Authorization".into(), "Bearer from-js".into()),
        ("X-Api-Key".into(), "from-js".into()),
        ("x-goog-api-key".into(), "from-js".into()),
        ("X-Custom".into(), "1".into()),
        ("Host".into(), "evil".into()),
    ];
    req.auth = Some(bearer("inject-1"));
    let (events, sink) = collector();
    stream_with_sink(req, sink).await;
    let ev = events.lock().unwrap().clone();
    assert!(matches!(ev.last(), Some(NetEvent::End { .. })), "{ev:?}");
    let r = log.lock().unwrap()[0].clone();
    assert_eq!(r.header("authorization"), Some("Bearer sk-inject-123456"));
    assert_eq!(r.header_count("authorization"), 1);
    assert_eq!(r.header("x-api-key"), None);
    assert_eq!(r.header("x-goog-api-key"), None);
    assert_eq!(r.header("x-custom"), Some("1"));
    assert_ne!(r.header("host"), Some("evil"));
    assert!(r.header("user-agent").unwrap_or("").starts_with("RouterChat/"));

    // custom header style: the key goes into that header, a JS copy of it is dropped
    secrets::set("inject-2".into(), base.clone(), "anthropic-key-9876".into()).await.unwrap();
    let mut req = request("POST", &format!("{base}/v1/messages"), Framing::Sse);
    req.headers = vec![("x-api-key".into(), "from-js".into()), ("anthropic-version".into(), "2023-06-01".into())];
    req.auth = Some(AuthSpec { provider_id: "inject-2".into(), style: AuthStyle::Header { name: "x-api-key".into() } });
    let (events, sink) = collector();
    stream_with_sink(req, sink).await;
    assert!(matches!(events.lock().unwrap().last(), Some(NetEvent::End { .. })));
    let r = log.lock().unwrap()[1].clone();
    assert_eq!(r.header("x-api-key"), Some("anthropic-key-9876"));
    assert_eq!(r.header_count("x-api-key"), 1);
    assert_eq!(r.header("authorization"), None);
    assert_eq!(r.header("anthropic-version"), Some("2023-06-01"));
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_refuses_key_for_other_origin() {
    setup();
    let (base, log) = serve(handler(|_r, s| async move { respond(s, "200 OK", &[], b"").await })).await;
    secrets::set("mismatch-1".into(), "https://api.openai.com".into(), "sk-mismatch-0000".into()).await.unwrap();
    let mut req = request("POST", &format!("{base}/v1/chat"), Framing::Sse);
    req.auth = Some(bearer("mismatch-1"));
    let (events, sink) = collector();
    stream_with_sink(req, sink).await;
    let ev = events.lock().unwrap().clone();
    assert_eq!(ev.len(), 1, "{ev:?}");
    match &ev[0] {
        NetEvent::Error { status: None, message, .. } => assert!(message.contains("bound to https://api.openai.com"), "{message}"),
        other => panic!("unexpected {other:?}"),
    }
    assert!(log.lock().unwrap().is_empty(), "no request may reach the other origin");
}

#[tokio::test(flavor = "multi_thread")]
async fn redirect_cross_origin_strips_credentials() {
    setup();
    let (other, other_log) = serve(handler(|r, s| async move {
        let echo = json!({ "method": r.method, "len": r.body.len() }).to_string();
        respond(s, "200 OK", &[("Content-Type", "application/json")], echo.as_bytes()).await
    }))
    .await;
    let target = format!("{other}/landing");
    let (base, base_log) = serve(handler(move |_r, s| {
        let target = target.clone();
        async move { respond(s, "307 Temporary Redirect", &[("Location", target.as_str())], b"").await }
    }))
    .await;
    secrets::set("redir-1".into(), base.clone(), "secret-redirect-key".into()).await.unwrap();
    let mut req = request("POST", &format!("{base}/v1/upload"), Framing::None);
    req.body = Some("{\"payload\":true}".into());
    req.headers = vec![("Content-Type".into(), "application/json".into()), ("X-Trace".into(), "t1".into()), ("Cookie".into(), "a=b".into())];
    req.auth = Some(AuthSpec { provider_id: "redir-1".into(), style: AuthStyle::Header { name: "x-api-key".into() } });
    let resp = fetch(req).await.unwrap();
    assert_eq!(resp.status, 200);
    let echoed: Value = serde_json::from_str(&resp.body).unwrap();
    assert_eq!(echoed["method"], "POST", "307 keeps the method");
    assert_eq!(echoed["len"], 16, "307 keeps the body");

    let first = base_log.lock().unwrap()[0].clone();
    assert_eq!(first.header("x-api-key"), Some("secret-redirect-key"));
    let hop = other_log.lock().unwrap()[0].clone();
    assert_eq!(hop.path, "/landing");
    assert_eq!(hop.header("x-api-key"), None, "custom auth header must not cross origins");
    assert_eq!(hop.header("authorization"), None);
    assert_eq!(hop.header("cookie"), None);
    assert_eq!(hop.header("x-trace"), Some("t1"));
}

#[tokio::test(flavor = "multi_thread")]
async fn redirect_same_origin_keeps_key_and_302_post_becomes_get() {
    setup();
    let (base, log) = serve(handler(|r, s| async move {
        if r.path == "/start" {
            respond(s, "302 Found", &[("Location", "/final?x=1")], b"").await
        } else {
            respond(s, "200 OK", &[], b"done").await
        }
    }))
    .await;
    secrets::set("redir-2".into(), base.clone(), "bearer-same-origin".into()).await.unwrap();
    let mut req = request("POST", &format!("{base}/start"), Framing::None);
    req.body = Some("{\"a\":1}".into());
    req.headers = vec![("Content-Type".into(), "application/json".into())];
    req.auth = Some(bearer("redir-2"));
    let resp = fetch(req).await.unwrap();
    assert_eq!((resp.status, resp.body.as_str()), (200, "done"));
    let l = log.lock().unwrap().clone();
    assert_eq!(l.len(), 2);
    assert_eq!(l[1].path, "/final?x=1");
    assert_eq!(l[1].method, "GET");
    assert!(l[1].body.is_empty());
    assert_eq!(l[1].header("content-type"), None);
    assert_eq!(l[1].header("authorization"), Some("Bearer bearer-same-origin"));
}

#[tokio::test(flavor = "multi_thread")]
async fn redirect_loop_and_bad_scheme_are_errors() {
    let (base, _) = serve(handler(|_r, s| async move { respond(s, "302 Found", &[("Location", "/again")], b"").await })).await;
    let err = fetch(request("GET", &format!("{base}/again"), Framing::None)).await.unwrap_err();
    assert!(err.contains("Too many redirects"), "{err}");
    let (base, _) = serve(handler(|_r, s| async move { respond(s, "302 Found", &[("Location", "file:///c:/windows/win.ini")], b"").await })).await;
    let err = fetch(request("GET", &base, Framing::None)).await.unwrap_err();
    assert!(err.contains("file"), "{err}");
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_http_error_with_retry_after() {
    let (base, _) = serve(handler(|_r, s| async move {
        respond(s, "429 Too Many Requests", &[("Retry-After", "7"), ("Content-Type", "application/json")], b"{\"error\":{\"message\":\"slow down\"}}").await
    }))
    .await;
    let (events, sink) = collector();
    stream_with_sink(request("POST", &format!("{base}/v1/chat"), Framing::Sse), sink).await;
    let ev = events.lock().unwrap().clone();
    assert_eq!(ev.len(), 2, "{ev:?}");
    assert!(matches!(ev[0], NetEvent::Open { status: 429, .. }));
    match &ev[1] {
        NetEvent::Error { status, message, body, retry_after_ms } => {
            assert_eq!(*status, Some(429));
            assert!(message.starts_with("HTTP 429"));
            assert_eq!(body.as_deref(), Some("{\"error\":{\"message\":\"slow down\"}}"));
            assert_eq!(*retry_after_ms, Some(7000));
        }
        other => panic!("unexpected {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn stream_error_body_is_capped() {
    let (base, _) = serve(handler(|_r, s| async move {
        let big = vec![b'x'; ERROR_BODY_CAP + 10_000];
        respond(s, "500 Internal Server Error", &[], &big).await
    }))
    .await;
    let (events, sink) = collector();
    stream_with_sink(request("GET", &base, Framing::Sse), sink).await;
    let ev = events.lock().unwrap().clone();
    match ev.last() {
        Some(NetEvent::Error { status: Some(500), body: Some(b), .. }) => assert_eq!(b.len(), ERROR_BODY_CAP),
        other => panic!("unexpected {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_drops_the_connection_and_emits_cancelled() {
    let (closed_tx, closed_rx) = tokio::sync::oneshot::channel::<()>();
    let closed_tx = Arc::new(StdMutex::new(Some(closed_tx)));
    let (base, _) = serve(handler(move |_r, mut s| {
        let closed_tx = closed_tx.clone();
        async move {
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: first\n\n").await;
            let _ = s.flush().await;
            // wait until the client goes away
            let mut b = [0u8; 64];
            loop {
                match tokio::time::timeout(Duration::from_secs(10), s.read(&mut b)).await {
                    Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
                    Ok(Ok(_)) => {}
                }
            }
            if let Some(tx) = closed_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
        }
    }))
    .await;
    let req = request("GET", &format!("{base}/stream"), Framing::Sse);
    let id = req.id;
    let (events, sink) = collector();
    let task = tokio::spawn(stream_with_sink(req, sink));
    // wait for the first event
    for _ in 0..200 {
        if !all_data(&events.lock().unwrap()).is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(all_data(&events.lock().unwrap()), vec!["first"]);
    assert!(net_cancel(id));
    tokio::time::timeout(Duration::from_secs(5), task).await.expect("stream ends after cancel").unwrap();
    let ev = events.lock().unwrap().clone();
    assert_eq!(ev.last(), Some(&NetEvent::Cancelled));
    assert_eq!(terminal_count(&ev), 1);
    tokio::time::timeout(Duration::from_secs(5), closed_rx).await.expect("server sees the connection closed").unwrap();
    assert!(!net_cancel(id), "already finished");
}

#[tokio::test(flavor = "multi_thread")]
async fn idle_timeout_ends_with_error() {
    let (base, _) = serve(handler(|_r, mut s| async move {
        let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await;
        let _ = s.flush().await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    }))
    .await;
    let mut req = request("GET", &base, Framing::Sse);
    req.idle_timeout_ms = Some(300);
    let (events, sink) = collector();
    let started = std::time::Instant::now();
    stream_with_sink(req, sink).await;
    assert!(started.elapsed() < Duration::from_secs(3));
    let ev = events.lock().unwrap().clone();
    match ev.last() {
        Some(NetEvent::Error { status: None, message, .. }) => assert!(message.contains("No data from the server for 0.3s"), "{message}"),
        other => panic!("unexpected {other:?}"),
    }
    assert_eq!(terminal_count(&ev), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn binary_body_and_base64_response_round_trip() {
    let sent: Vec<u8> = (0..=255u8).cycle().take(1024).collect();
    let reply: Vec<u8> = (0..=255u8).rev().cycle().take(3000).collect();
    let reply2 = reply.clone();
    let (base, log) = serve(handler(move |_r, s| {
        let reply = reply2.clone();
        async move { respond(s, "200 OK", &[("Content-Type", "application/octet-stream")], &reply).await }
    }))
    .await;
    let mut req = request("POST", &format!("{base}/upload"), Framing::None);
    req.body_base64 = Some(base64::engine::general_purpose::STANDARD.encode(&sent));
    req.headers = vec![("Content-Type".into(), "application/octet-stream".into())];
    req.response_type = Some("base64".into());
    let resp = fetch(req).await.unwrap();
    assert_eq!(log.lock().unwrap()[0].body, sent);
    assert_eq!(resp.body, "");
    let got = base64::engine::general_purpose::STANDARD.decode(resp.body_base64.unwrap()).unwrap();
    assert_eq!(got, reply);

    // text mode (default)
    let (base, _) = serve(handler(|_r, s| async move { respond(s, "200 OK", &[("X-Test", "1")], "héllo".as_bytes()).await })).await;
    let resp = fetch(request("GET", &base, Framing::None)).await.unwrap();
    assert_eq!((resp.status, resp.body.as_str(), resp.body_base64.is_none()), (200, "héllo", true));
    assert!(resp.headers.contains(&("x-test".to_string(), "1".to_string())));

    // non-2xx in base64 mode comes back as text for the error parser
    let (base, _) = serve(handler(|_r, s| async move { respond(s, "404 Not Found", &[], b"{\"error\":\"nope\"}").await })).await;
    let mut req = request("GET", &base, Framing::None);
    req.response_type = Some("base64".into());
    let resp = fetch(req).await.unwrap();
    assert_eq!((resp.status, resp.body.as_str(), resp.body_base64.is_none()), (404, "{\"error\":\"nope\"}", true));
}

#[tokio::test(flavor = "multi_thread")]
async fn invalid_requests_are_rejected() {
    let mut req = request("POST", "http://127.0.0.1:9/x", Framing::None);
    req.body = Some("a".into());
    req.body_base64 = Some("YQ==".into());
    assert!(fetch(req.clone()).await.unwrap_err().contains("both body and bodyBase64"));
    let (events, sink) = collector();
    req.id = next_id();
    stream_with_sink(req, sink).await;
    assert!(matches!(&events.lock().unwrap()[..], [NetEvent::Error { status: None, .. }]));

    assert!(fetch(request("GET", "file:///c:/windows/win.ini", Framing::None)).await.unwrap_err().contains("Only http and https"));
    assert!(fetch(request("GET", "javascript:alert(1)", Framing::None)).await.is_err());
    assert!(fetch(request("BAD METHOD", "http://127.0.0.1:9/", Framing::None)).await.is_err());
    let mut req = request("GET", "http://127.0.0.1:9/", Framing::None);
    req.response_type = Some("blob".into());
    assert!(fetch(req).await.unwrap_err().contains("responseType"));
    let mut req = request("GET", "http://127.0.0.1:9/", Framing::None);
    req.body_base64 = Some("***".into());
    assert!(fetch(req).await.unwrap_err().contains("base64"));
    let mut req = request("GET", "http://127.0.0.1:9/", Framing::None);
    req.headers = vec![("Bad Header".into(), "x".into())];
    assert!(fetch(req).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn connection_refused_is_a_clean_error() {
    // grab a free port, then close it
    let port = {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        l.local_addr().unwrap().port()
    };
    let (events, sink) = collector();
    stream_with_sink(request("GET", &format!("http://127.0.0.1:{port}/"), Framing::Sse), sink).await;
    let ev = events.lock().unwrap().clone();
    match &ev[..] {
        [NetEvent::Error { status: None, message, .. }] => assert!(message.contains(&format!("127.0.0.1:{port}")), "{message}"),
        other => panic!("unexpected {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn fetch_can_be_cancelled() {
    let (base, _) = serve(handler(|_r, s| async move {
        let _keep_open = s;
        tokio::time::sleep(Duration::from_secs(10)).await
    })).await;
    let req = request("GET", &base, Framing::None);
    let id = req.id;
    let task = tokio::spawn(fetch(req));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(net_cancel(id));
    let res = tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap();
    assert_eq!(res.unwrap_err(), "cancelled");
}

#[tokio::test(flavor = "multi_thread")]
async fn failing_sink_aborts_the_stream() {
    let (base, _) = serve(handler(|_r, s| async move {
        let parts = (0..50).map(|i| format!("data: {i}\n\n").into_bytes()).collect();
        respond_stream(s, "200 OK", "text/event-stream", parts, 5).await
    }))
    .await;
    let seen = Arc::new(AtomicU64::new(0));
    let seen2 = seen.clone();
    let started = std::time::Instant::now();
    stream_with_sink(request("GET", &base, Framing::Sse), move |_ev| {
        seen2.fetch_add(1, Ordering::SeqCst);
        Err("channel closed".to_string())
    })
    .await;
    // Open fails → the stream stops; only the final (also failing) Error attempt follows
    assert!(seen.load(Ordering::SeqCst) <= 2);
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[tokio::test(flavor = "multi_thread")]
async fn probe_reports_reachable_servers() {
    let (base, _) = serve(handler(|_r, s| async move { respond(s, "200 OK", &[], b"{\"models\":[]}").await })).await;
    let (missing, _) = serve(handler(|_r, s| async move { respond(s, "404 Not Found", &[], b"").await })).await;
    let closed = {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        format!("http://127.0.0.1:{}/api/tags", l.local_addr().unwrap().port())
    };
    let started = std::time::Instant::now();
    let r = net_probe(vec![format!("{base}/api/tags"), closed, "not a url".into(), format!("{missing}/v1/models")]).await;
    assert_eq!(r, vec![true, false, false, false]);
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn client_is_shared() {
    assert!(std::ptr::eq(client(), client()));
}

/// Exercises the real Windows Credential Manager. Run manually:
/// `cargo test --test net_harness -- --ignored keyring_real`
#[cfg(windows)]
#[test]
#[ignore]
fn keyring_real_round_trip() {
    let entry = keyring::Entry::new(secrets::SERVICE, "provider:routerchat-selftest").unwrap();
    entry.set_password("{\"v\":1,\"origin\":\"https://example.com\",\"key\":\"k\"}").unwrap();
    assert!(entry.get_password().unwrap().contains("example.com"));
    entry.delete_credential().unwrap();
    assert!(matches!(entry.get_password(), Err(keyring::Error::NoEntry)));
}
