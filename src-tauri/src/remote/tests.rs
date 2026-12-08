//! Unit and integration tests (remote-control.md §12.1–§12.2 plus the IP re-confirmation of spec §4.9).
//! Run with `cargo test --manifest-path src-tauri/Cargo.toml --test remote_harness`.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::{HeaderMap, HeaderValue, StatusCode};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::Digest;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::Message as WsMsg;

use super::auth::*;
use super::http::{check_host, check_origin, client_ip, decode_data_url, is_secure, split_host_port};
use super::hub::*;
use super::netif::{classify, default_bind_from, order_interfaces, qr_svg};
use super::testing::{serve_mock, MockOptions, MockServer, PNG_1X1};
use super::{candidate_urls, now_ms, parse_bind, IfaceKind, NetIface, RemoteConfig};

// =============================================================================================
// Unit tests
// =============================================================================================

#[test]
fn random_token_is_43_base64url_chars_and_unique() {
    let mut seen = HashSet::new();
    for _ in 0..10_000 {
        let t = random_token();
        assert_eq!(t.len(), 43);
        assert!(t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'), "{t}");
        assert!(seen.insert(t));
    }
}

#[test]
fn short_code_uses_crockford_alphabet() {
    for _ in 0..2000 {
        let c = short_code();
        assert_eq!(c.len(), 8);
        assert!(c.chars().all(|ch| "0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(ch)), "{c}");
    }
    assert_eq!(format_code("K7QM4XPD"), "K7QM-4XPD");
}

#[test]
fn normalize_code_maps_ambiguous_letters() {
    assert_eq!(normalize_code("k7qm-4xpo"), "K7QM4XP0");
    assert_eq!(normalize_code(" il 1o-0 "), "11100");
}

#[test]
fn ct_eq_works() {
    assert!(ct_eq(b"abc", b"abc"));
    assert!(!ct_eq(b"abc", b"abd"));
    assert!(!ct_eq(b"abc", b"abcd"));
    assert!(ct_eq(&hash_token("x"), &hash_token("x")));
}

#[test]
fn cookies_build_and_parse() {
    assert_eq!(cookie_name(47823), "rc_sid_47823");
    let c = session_cookie("rc_sid_1", "tok", false, 7);
    let s = c.to_str().unwrap();
    assert!(s.starts_with("rc_sid_1=tok;"));
    assert!(s.contains("HttpOnly") && s.contains("SameSite=Strict") && s.contains("Path=/") && s.contains("Max-Age=604800"));
    assert!(!s.contains("Secure"));
    assert!(session_cookie("a", "b", true, 1).to_str().unwrap().ends_with("; Secure"));

    let mut h = HeaderMap::new();
    h.append("cookie", HeaderValue::from_static("theme=dark; rc_sid_47823=\"quoted-value\""));
    h.append("cookie", HeaderValue::from_static("rc_sid_47824=other"));
    assert_eq!(read_cookie(&h, "rc_sid_47823").as_deref(), Some("quoted-value"));
    assert_eq!(read_cookie(&h, "rc_sid_47824").as_deref(), Some("other"));
    assert_eq!(read_cookie(&h, "rc_sid_1"), None);
    assert_eq!(read_cookie(&h, "theme").as_deref(), Some("dark"));
}

#[test]
fn sanitize_name_strips_control_chars_and_truncates() {
    assert_eq!(sanitize_name("Pixel\u{0}\n 8\t", ""), "Pixel 8");
    let long = "x".repeat(100);
    assert_eq!(sanitize_name(&long, "").chars().count(), 40);
    let ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";
    assert_eq!(sanitize_name("  ", ua), "iPhone · Safari");
    assert_eq!(name_from_ua("Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120.0 Mobile Safari/537.36"), "Android · Chrome");
}

#[test]
fn device_store_round_trip_never_stores_tokens() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("devices.json");
    let now = now_ms();
    let ip: IpAddr = "192.168.0.31".parse().unwrap();
    let (d1, t1) = Device::issue("Pixel 8", "ua", ip, false, now);
    let (d2, t2) = Device::issue("iPad", "ua", ip, true, now);
    {
        let mut s = DeviceStore::load(path.clone());
        s.add(d1.clone(), 10).unwrap();
        s.add(d2.clone(), 10).unwrap();
        s.save().unwrap();
    }
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(!text.contains(&t1) && !text.contains(&t2), "plaintext token in devices.json");
    assert!(text.contains(&to_hex(&hash_token(&t1))));

    let mut s = DeviceStore::load(path.clone());
    assert_eq!(s.len(), 2);
    assert_eq!(s.authenticate_at(&t1, 7, now).unwrap().id, d1.id);
    assert!(s.authenticate_at("nope", 7, now).is_none());
    assert!(s.get(&d2.id).unwrap().read_only);

    // idle expiry
    assert!(s.authenticate_at(&t2, 7, now + 8 * 86_400_000).is_none());
    assert_eq!(s.len(), 0);

    // max devices and revoke
    let mut s = DeviceStore::in_memory();
    for i in 0..3 {
        s.add(Device::issue(&format!("d{i}"), "", ip, false, now).0, 3).unwrap();
    }
    assert_eq!(s.add(Device::issue("d4", "", ip, false, now).0, 3), Err("too_many_devices"));
    let id = s.list()[0].id.clone();
    assert!(s.revoke(&id));
    assert!(!s.revoke(&id));
    assert_eq!(s.len(), 2);
}

#[test]
fn corrupt_device_file_is_moved_aside() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("devices.json");
    std::fs::write(&path, "{not json").unwrap();
    let s = DeviceStore::load(path.clone());
    assert!(s.is_empty());
    assert!(dir.path().join("devices.json.bad").exists());
}

#[test]
fn pairing_ticket_expiry_and_burn() {
    let now = 1_000_000;
    let (mut t, secret) = PairingTicket::new("http://x:1", 600_000, false, now);
    assert!(t.is_open(now));
    assert_eq!(t.check_secret(&secret, now), TicketCheck::Ok);
    // expired
    assert_eq!(t.check_secret(&secret, now + 600_001), TicketCheck::Closed);

    let (mut t, _) = PairingTicket::new("http://x:1", 600_000, false, now);
    let code = t.code().to_string();
    for left in (1..PAIR_ATTEMPTS).rev() {
        assert_eq!(t.check_code("AAAA-AAAA", now), TicketCheck::Wrong { attempts_left: left });
    }
    assert_eq!(t.check_code("AAAA-AAAA", now), TicketCheck::Burned);
    // burned: even the right code no longer works
    assert_eq!(t.check_code(&code, now), TicketCheck::Closed);

    let (mut t, _) = PairingTicket::new("http://x:1", 600_000, false, now);
    let code = format_code(t.code()).to_lowercase();
    assert_eq!(t.check_code(&code, now), TicketCheck::Ok);
}

#[test]
fn rate_limiter_burst_then_refill() {
    let rl = RateLimiter::new();
    let ip: IpAddr = "10.0.0.5".parse().unwrap();
    let t0 = Instant::now();
    for _ in 0..5 {
        assert!(rl.check_at(ip, Bucket::Pair, t0).is_ok());
    }
    let retry = rl.check_at(ip, Bucket::Pair, t0).unwrap_err();
    assert!(retry > Duration::from_secs(5) && retry <= Duration::from_secs(12), "{retry:?}");
    // another IP has its own bucket
    assert!(rl.check_at("10.0.0.6".parse().unwrap(), Bucket::Pair, t0).is_ok());
    // one token back after 12 s
    assert!(rl.check_at(ip, Bucket::Pair, t0 + Duration::from_secs(12)).is_ok());
    assert!(rl.check_at(ip, Bucket::Pair, t0 + Duration::from_secs(12)).is_err());
    // the global pairing bucket is shared by all IPs
    for i in 0..20u8 {
        assert!(rl.check_at(IpAddr::V4(Ipv4Addr::new(10, 1, 0, i)), Bucket::PairGlobal, t0).is_ok());
    }
    assert!(rl.check_at("10.9.9.9".parse().unwrap(), Bucket::PairGlobal, t0).is_err());
}

fn hdrs(pairs: &[(&str, &str)]) -> HeaderMap {
    let mut h = HeaderMap::new();
    for (k, v) in pairs {
        h.append(axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(), HeaderValue::from_str(v).unwrap());
    }
    h
}

fn sa(s: &str) -> SocketAddr {
    s.parse().unwrap()
}

#[test]
fn check_host_accepts_and_rejects() {
    let cfg = RemoteConfig {
        bind: vec!["192.168.0.194".into(), "127.0.0.1".into()],
        port: 47823,
        extra_hosts: vec!["desk.tail1234.ts.net".into(), "rc.example.com:8443".into()],
        ..RemoteConfig::default()
    };
    let lan = sa("192.168.0.194:47823");
    let lo = sa("127.0.0.1:47823");
    let phone = sa("192.168.0.31:50000");
    let ok = |local, peer, h: &[(&str, &str)]| check_host(&cfg, local, peer, &hdrs(h)).is_ok();

    assert!(ok(lan, phone, &[("host", "192.168.0.194:47823")]));
    assert!(ok(lo, sa("127.0.0.1:5"), &[("host", "localhost:47823")]));
    assert!(ok(lo, sa("127.0.0.1:5"), &[("host", "127.0.0.1:47823")]));
    assert!(ok(lan, phone, &[("host", "desk.tail1234.ts.net")]));
    assert!(ok(lan, phone, &[("host", "DESK.tail1234.ts.net:47823")]));
    assert!(ok(lan, phone, &[("host", "rc.example.com:8443")]));
    assert_eq!(check_host(&cfg, lan, phone, &hdrs(&[("host", "192.168.0.194:47823")])).unwrap(), "192.168.0.194:47823");

    assert!(!ok(lan, phone, &[("host", "evil.example")]));
    assert!(!ok(lan, phone, &[("host", "evil.example:47823")]));
    assert!(!ok(lan, phone, &[("host", "192.168.0.194.nip.io:47823")]));
    assert!(!ok(lan, phone, &[("host", "192.168.0.194:47824")]));
    assert!(!ok(lan, phone, &[("host", "rc.example.com:9999")]));
    assert!(!ok(lan, phone, &[]));
    // localhost only when loopback is bound or used
    let cfg2 = RemoteConfig { bind: vec!["192.168.0.194".into()], ..cfg.clone() };
    assert!(check_host(&cfg2, lan, phone, &hdrs(&[("host", "localhost:47823")])).is_err());

    // X-Forwarded-Host only from a loopback peer with behind_proxy
    let fwd = [("host", "127.0.0.1:47823"), ("x-forwarded-host", "evil.example")];
    assert!(ok(lo, sa("127.0.0.1:6"), &fwd), "ignored without behind_proxy → Host is used");
    let proxy = RemoteConfig { behind_proxy: true, ..cfg.clone() };
    assert!(check_host(&proxy, lo, sa("127.0.0.1:6"), &hdrs(&fwd)).is_err());
    let good = [("host", "127.0.0.1:47823"), ("x-forwarded-host", "desk.tail1234.ts.net")];
    assert_eq!(check_host(&proxy, lo, sa("127.0.0.1:6"), &hdrs(&good)).unwrap(), "desk.tail1234.ts.net");
    // a LAN peer can't use X-Forwarded-Host even with behind_proxy
    let lan_fwd = [("host", "evil.example"), ("x-forwarded-host", "desk.tail1234.ts.net")];
    assert!(check_host(&proxy, lan, phone, &hdrs(&lan_fwd)).is_err());

    // IPv6
    let cfg6 = RemoteConfig { bind: vec!["fd7a:115c:a1e0::2".into()], ..RemoteConfig::default() };
    assert!(check_host(&cfg6, sa("[fd7a:115c:a1e0::2]:47823"), sa("[fd7a:115c:a1e0::9]:1"), &hdrs(&[("host", "[fd7a:115c:a1e0::2]:47823")])).is_ok());
    assert_eq!(split_host_port("[::1]:80"), Some(("::1".into(), Some(80))));
    assert_eq!(split_host_port("a:b:c"), None);
}

#[test]
fn check_origin_exact_match_only() {
    let h = "192.168.0.194:47823";
    assert!(check_origin(h, &hdrs(&[("origin", "http://192.168.0.194:47823")])).is_ok());
    assert!(check_origin(h, &hdrs(&[("origin", "https://192.168.0.194:47823")])).is_ok());
    assert_eq!(check_origin(h, &hdrs(&[("origin", "null")])), Err(StatusCode::FORBIDDEN));
    assert!(check_origin(h, &hdrs(&[])).is_err());
    assert!(check_origin(h, &hdrs(&[("origin", "http://evil.example")])).is_err());
    assert!(check_origin(h, &hdrs(&[("origin", "http://192.168.0.194:47823.evil")])).is_err());
}

#[test]
fn client_ip_and_secure_only_from_trusted_proxy() {
    let cfg = RemoteConfig { behind_proxy: true, ..RemoteConfig::default() };
    let h = hdrs(&[("cf-connecting-ip", "203.0.113.9"), ("x-forwarded-proto", "https")]);
    assert_eq!(client_ip(&cfg, sa("127.0.0.1:9"), &h), "203.0.113.9".parse::<IpAddr>().unwrap());
    assert!(is_secure(&cfg, sa("127.0.0.1:9"), &h));
    assert_eq!(client_ip(&cfg, sa("192.168.0.5:9"), &h), "192.168.0.5".parse::<IpAddr>().unwrap());
    assert!(!is_secure(&cfg, sa("192.168.0.5:9"), &h));
    let off = RemoteConfig::default();
    assert_eq!(client_ip(&off, sa("127.0.0.1:9"), &h), "127.0.0.1".parse::<IpAddr>().unwrap());
    let xff = hdrs(&[("x-forwarded-for", "198.51.100.7, 10.0.0.1")]);
    assert_eq!(client_ip(&cfg, sa("127.0.0.1:9"), &xff), "198.51.100.7".parse::<IpAddr>().unwrap());
}

fn outbound(seq: u64, conv: Option<&str>, bytes: usize) -> Arc<Outbound> {
    Arc::new(Outbound { seq, conv_id: conv.map(String::from), target: None, json: "x".repeat(bytes).into() })
}

#[test]
fn event_ring_replay_eviction_and_filtering() {
    let mut r = EventRing::new(5, 1_000_000);
    for s in 1..=8 {
        r.push(outbound(s, if s % 2 == 0 { Some("a") } else { None }, 10));
    }
    assert_eq!(r.len(), 5); // 4..=8
    assert_eq!(r.since(8, 8).unwrap().len(), 0);
    assert_eq!(r.since(5, 8).unwrap().iter().map(|o| o.seq).collect::<Vec<_>>(), vec![6, 7, 8]);
    assert_eq!(r.since(3, 8).unwrap().len(), 5);
    assert!(r.since(2, 8).is_none(), "3 was evicted");
    assert!(r.since(9, 8).is_none(), "from the future");

    // eviction by bytes
    let mut r = EventRing::new(100, 25);
    for s in 1..=5 {
        r.push(outbound(s, None, 10));
    }
    assert_eq!(r.len(), 2);
    assert!(r.since(2, 5).is_none());

    // subscription filtering and device targeting
    let subs: HashSet<String> = ["a".to_string()].into();
    assert!(outbound(1, Some("a"), 1).visible_to(&subs, "d"));
    assert!(!outbound(1, Some("b"), 1).visible_to(&subs, "d"));
    assert!(outbound(1, None, 1).visible_to(&subs, "d"));
    let t = Outbound { seq: 1, conv_id: None, target: Some("d1".into()), json: "x".into() };
    assert!(t.visible_to(&subs, "d1") && !t.visible_to(&subs, "d2"));
}

#[test]
fn route_table_covers_every_client_type() {
    let cfg = RemoteConfig::default();
    for t in CLIENT_TYPES {
        assert!(route(t, &cfg).is_some(), "{t} has no route");
    }
    assert_eq!(route("ping", &cfg), Some(Route::Local));
    assert_eq!(route("resume", &cfg), Some(Route::Local));
    assert!(route("blob.get", &cfg).is_none(), "blob.get is HTTP-only");
    assert!(route("settings.get", &cfg).is_none());
    let w = |t: &str, c: &RemoteConfig| matches!(route(t, c), Some(Route::Forward { write: true, .. }));
    for t in ["chat.send", "chat.new", "chat.regenerate", "chat.continue", "chat.compact", "approval.decide", "question.answer", "tool.undo", "conv.update", "chat.version", "plan.decide"] {
        assert!(w(t, &cfg), "{t} must be write");
    }
    for t in ["sync", "conv.get", "msg.full", "models.list", "files.list", "files.read", "files.search"] {
        assert!(!w(t, &cfg), "{t} must be read");
    }
    assert!(!w("chat.stop", &cfg) && !w("tool.kill", &cfg));
    let strict = RemoteConfig { read_only_can_stop: false, ..cfg.clone() };
    assert!(w("chat.stop", &strict) && w("tool.kill", &strict));
    assert!(matches!(route("files.read", &cfg), Some(Route::Forward { timeout, .. }) if timeout == FILES_TIMEOUT));
}

#[test]
fn classify_adapters_seen_on_this_machine() {
    let ip = |s: &str| s.parse::<IpAddr>().unwrap();
    assert_eq!(classify("Tailscale", ip("100.64.0.2")), IfaceKind::Tailscale);
    assert_eq!(classify("wt0", ip("100.105.12.3")), IfaceKind::Tailscale);
    assert_eq!(classify("vEthernet (WSL (Hyper-V firewall))", ip("172.18.0.1")), IfaceKind::Virtual);
    assert_eq!(classify("Wi-Fi", ip("192.168.0.194")), IfaceKind::Lan);
    assert_eq!(classify("Loopback Pseudo-Interface 1", ip("127.0.0.1")), IfaceKind::Loopback);
    assert_eq!(classify("Ethernet", ip("fd7a:115c:a1e0::5")), IfaceKind::Tailscale);
    assert_eq!(classify("VMware Network Adapter VMnet8", ip("192.168.150.1")), IfaceKind::Virtual);

    let list = order_interfaces(vec![
        ("vEthernet (WSL)".into(), ip("172.18.0.1")),
        ("Tailscale".into(), ip("100.64.0.2")),
        ("Wi-Fi".into(), ip("192.168.0.194")),
        ("Wi-Fi".into(), ip("169.254.3.4")),
        ("Wi-Fi".into(), ip("fe80::1")),
        ("Loopback".into(), ip("127.0.0.1")),
    ]);
    let ips: Vec<&str> = list.iter().map(|i| i.ip.as_str()).collect();
    assert_eq!(ips, vec!["192.168.0.194", "100.64.0.2", "172.18.0.1", "127.0.0.1"]);
    assert_eq!(default_bind_from(&list), vec!["192.168.0.194".to_string(), "127.0.0.1".to_string()]);
}

#[test]
fn qr_svg_renders() {
    let s = qr_svg("http://192.168.0.194:47823/#p=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ");
    assert!(s.contains("<svg") && s.contains("#111111") && s.contains("#ffffff"));
}

#[test]
fn data_urls_decode() {
    let (m, b) = decode_data_url(PNG_1X1).unwrap();
    assert_eq!(m, "image/png");
    assert_eq!(&b[1..4], b"PNG");
    let (m, b) = decode_data_url("data:text/plain,hello%20world").unwrap();
    assert_eq!((m.as_str(), b.as_slice()), ("text/plain", &b"hello world"[..]));
    let (m, _) = decode_data_url("data:evil<script>;base64,AAAA").unwrap();
    assert_eq!(m, "application/octet-stream");
    assert!(decode_data_url("http://x").is_none());
}

#[test]
fn bind_parsing_and_urls() {
    let ifs = vec![
        NetIface { name: "Wi-Fi".into(), ip: "192.168.0.194".into(), kind: IfaceKind::Lan },
        NetIface { name: "Tailscale".into(), ip: "100.64.0.2".into(), kind: IfaceKind::Tailscale },
    ];
    assert!(parse_bind(&["192.168.0.194".into(), "127.0.0.1".into()], &ifs).is_ok());
    assert!(parse_bind(&["10.9.9.9".into()], &ifs).is_err());
    assert!(parse_bind(&["nope".into()], &ifs).is_err());
    assert!(parse_bind(&[], &ifs).is_err());
    assert_eq!(parse_bind(&["0.0.0.0".into(), "192.168.0.194".into()], &ifs).unwrap().len(), 1);

    let cfg = RemoteConfig { extra_hosts: vec!["desk.tail1.ts.net".into()], behind_proxy: true, ..RemoteConfig::default() };
    let bound: Vec<IpAddr> = vec!["192.168.0.194".parse().unwrap(), "127.0.0.1".parse().unwrap()];
    let urls = candidate_urls(&cfg, &bound, 47823, &ifs);
    let u: Vec<&str> = urls.iter().map(|u| u.url.as_str()).collect();
    assert_eq!(u, vec!["http://192.168.0.194:47823/", "https://desk.tail1.ts.net/", "http://127.0.0.1:47823/"]);
}

#[test]
fn config_defaults_and_camel_case() {
    let c: RemoteConfig = serde_json::from_value(json!({ "enabled": true, "port": 5000, "requireConfirm": false })).unwrap();
    assert_eq!(c.port, 5000);
    assert!(!c.require_confirm);
    assert_eq!(c.idle_expiry_days, 7, "spec §4.9 default");
    assert!(c.read_only_can_stop && c.keep_awake && !c.allow_always && !c.allow_escalation);
    let v = serde_json::to_value(RemoteConfig::default()).unwrap();
    assert!(v.get("readOnlyCanStop").is_some() && v.get("idleExpiryDays").is_some());
}

#[test]
fn client_build_is_fresh() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("remote");
    let src = std::fs::read_to_string(dir.join("index.src.html")).unwrap().replace("\r\n", "\n");
    let hash = to_hex(&sha2::Sha256::digest(src.as_bytes()));
    let built = std::fs::read_to_string(dir.join("index.html")).unwrap();
    assert!(
        built.contains(&format!("sha256:{hash}")),
        "src-tauri/remote/index.html is stale: run `node src-tauri/remote/build.mjs`"
    );
}

#[test]
fn client_within_budget() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("remote").join("index.html");
    let n = std::fs::metadata(path).unwrap().len();
    assert!(n <= 90_000, "phone client is {n} bytes; the budget is 90 KB");
}

// =============================================================================================
// Integration tests (real server on 127.0.0.1 with MockBridge)
// =============================================================================================

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn start_with(cfg: RemoteConfig, hub: HubOptions) -> MockServer {
    let opts = MockOptions { config: RemoteConfig { bind: vec!["127.0.0.1".into()], ..cfg }, hub, ..MockOptions::default() };
    serve_mock(0, opts).await.expect("mock server")
}

async fn start(cfg: RemoteConfig) -> MockServer {
    start_with(cfg, HubOptions::default()).await
}

fn no_confirm() -> RemoteConfig {
    RemoteConfig { require_confirm: false, ..RemoteConfig::default() }
}

fn base(s: &MockServer) -> String {
    format!("http://127.0.0.1:{}", s.port)
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap()
}

fn secret_of(url: &str) -> String {
    url.split("#p=").nth(1).unwrap().to_string()
}

async fn rjson(r: reqwest::Response) -> Value {
    serde_json::from_slice(&r.bytes().await.unwrap()).unwrap()
}

fn cookie_from(resp: &reqwest::Response) -> Option<String> {
    resp.headers().get_all("set-cookie").iter().find_map(|v| {
        let s = v.to_str().ok()?;
        let first = s.split(';').next()?.trim();
        if first.starts_with("rc_sid_") && !first.ends_with('=') {
            Some(first.to_string())
        } else {
            None
        }
    })
}

async fn post_pair(s: &MockServer, body: Value) -> reqwest::Response {
    http()
        .post(format!("{}/api/pair", base(s)))
        .header("origin", base(s))
        .header("user-agent", "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120.0 Mobile")
        .header("content-type", "application/json").body(body.to_string())
        .send()
        .await
        .unwrap()
}

/// Opens pairing and pairs (no confirmation configured). Returns the `rc_sid_<port>=<token>` pair.
async fn pair(s: &MockServer, read_only: bool) -> String {
    let p = s.hub.open_pairing(&base(s), None, read_only).unwrap();
    let r = post_pair(s, json!({ "secret": secret_of(&p.url), "deviceName": "Test phone" })).await;
    assert_eq!(r.status(), 200);
    cookie_from(&r).expect("session cookie")
}

async fn ws_connect(s: &MockServer, cookie: &str, origin: &str) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
    let mut req = format!("ws://127.0.0.1:{}/ws", s.port).into_client_request().unwrap();
    req.headers_mut().insert("origin", origin.parse().unwrap());
    if !cookie.is_empty() {
        req.headers_mut().insert("cookie", cookie.parse().unwrap());
    }
    tokio_tungstenite::connect_async(req).await.map(|(ws, _)| ws)
}

async fn ws(s: &MockServer, cookie: &str) -> Ws {
    ws_connect(s, cookie, &base(s)).await.expect("ws connect")
}

/// Next JSON text frame (pings skipped). Panics after 5 s.
async fn next_json(ws: &mut Ws) -> Value {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("frame within 5 s").expect("open").expect("ok");
        match m {
            WsMsg::Text(t) => return serde_json::from_str(t.as_str()).unwrap(),
            WsMsg::Close(c) => panic!("closed: {c:?}"),
            _ => continue,
        }
    }
}

/// Reads frames until `pred` matches (up to 5 s).
async fn wait_for(ws: &mut Ws, pred: impl Fn(&Value) -> bool) -> Value {
    loop {
        let v = next_json(ws).await;
        if pred(&v) {
            return v;
        }
    }
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(WsMsg::Text(v.to_string().into())).await.unwrap();
}

async fn request(ws: &mut Ws, id: u64, v: Value) -> Value {
    let mut v = v;
    v["id"] = json!(id);
    send(ws, v).await;
    wait_for(ws, |f| f["type"] == "res" && f["id"] == id).await
}

/// Reads the close frame (or end of stream); returns the close code if any.
async fn read_until_close(ws: &mut Ws) -> (Vec<Value>, Option<u16>) {
    let mut frames = Vec::new();
    loop {
        match tokio::time::timeout(Duration::from_secs(5), ws.next()).await.expect("close within 5 s") {
            None => return (frames, None),
            Some(Err(_)) => return (frames, None),
            Some(Ok(WsMsg::Text(t))) => frames.push(serde_json::from_str(t.as_str()).unwrap()),
            Some(Ok(WsMsg::Close(c))) => return (frames, c.map(|c| u16::from(c.code))),
            Some(Ok(_)) => {}
        }
    }
}

/// Raw HTTP/1.1 request with an arbitrary Host header; returns the status code.
async fn raw_status(port: u16, host: &str) -> u16 {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    s.write_all(format!("GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let _ = s.read_to_end(&mut buf).await;
    let line = String::from_utf8_lossy(&buf);
    line.split_whitespace().nth(1).unwrap().parse().unwrap()
}

#[tokio::test]
async fn pair_closed_by_default_403() {
    let s = start(no_confirm()).await;
    let r = post_pair(&s, json!({ "code": "AAAA-AAAA", "deviceName": "x" })).await;
    assert_eq!(r.status(), 403);
    let v: Value = rjson(r).await;
    assert_eq!(v["error"], "pairing_closed");
}

#[tokio::test]
async fn pair_with_secret_sets_httponly_samesite_cookie() {
    let s = start(no_confirm()).await;
    let p = s.hub.open_pairing(&base(&s), None, false).unwrap();
    assert!(p.url.starts_with(&format!("{}/#p=", base(&s))));
    assert_eq!(p.code.len(), 9);
    assert!(p.qr_svg.contains("<svg"));
    let r = post_pair(&s, json!({ "secret": secret_of(&p.url), "deviceName": "Pixel 8" })).await;
    assert_eq!(r.status(), 200);
    let sc = r.headers().get("set-cookie").unwrap().to_str().unwrap().to_string();
    assert!(sc.starts_with(&format!("rc_sid_{}=", s.port)));
    assert!(sc.contains("HttpOnly") && sc.contains("SameSite=Strict") && sc.contains("Path=/"));
    let v: Value = rjson(r).await;
    assert_eq!(v["status"], "approved");
    assert_eq!(v["device"]["name"], "Pixel 8");
    // single use: the ticket is consumed
    assert!(s.hub.pairing_open_until().is_none());
    let r = post_pair(&s, json!({ "secret": secret_of(&p.url), "deviceName": "again" })).await;
    assert_eq!(r.status(), 403);
    // whoami with the cookie
    let cookie = sc.split(';').next().unwrap().to_string();
    let r = http().get(format!("{}/api/whoami", base(&s))).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(r.status(), 200);
    let v: Value = rjson(r).await;
    assert_eq!(v["device"]["name"], "Pixel 8");
    assert_eq!(v["device"]["readOnly"], false);
    // without a cookie
    let r = http().get(format!("{}/api/whoami", base(&s))).send().await.unwrap();
    assert_eq!(r.status(), 401);
}

#[tokio::test]
async fn pair_by_short_code_works() {
    let s = start(no_confirm()).await;
    let p = s.hub.open_pairing(&base(&s), None, true).unwrap();
    let r = post_pair(&s, json!({ "code": p.code.to_lowercase(), "deviceName": "" })).await;
    assert_eq!(r.status(), 200);
    let v: Value = rjson(r).await;
    assert_eq!(v["device"]["name"], "Android · Chrome", "name falls back to the user agent");
    assert_eq!(v["device"]["readOnly"], true);
}

#[tokio::test]
async fn pair_requires_confirm_then_wait_returns_cookie() {
    let s = start(RemoteConfig::default()).await;
    let p = s.hub.open_pairing(&base(&s), None, false).unwrap();
    let r = post_pair(&s, json!({ "secret": secret_of(&p.url), "deviceName": "Pixel 8" })).await;
    assert_eq!(r.status(), 202);
    let v: Value = rjson(r).await;
    assert_eq!(v["status"], "pending");
    let pending = v["pendingId"].as_str().unwrap().to_string();
    let poll = v["pollToken"].as_str().unwrap().to_string();
    assert_eq!(s.bridge.last_pending_id().as_deref(), Some(pending.as_str()), "remote:pair-request notice");

    let url = format!("{}/api/pair/wait?pending={}&poll={}", base(&s), pending, poll);
    let waiter = tokio::spawn(async move { http().get(url).send().await.unwrap() });
    tokio::time::sleep(Duration::from_millis(150)).await;
    s.hub.confirm(&pending, true, true).unwrap();
    let r = waiter.await.unwrap();
    assert_eq!(r.status(), 200);
    let cookie = cookie_from(&r).expect("cookie after confirmation");
    let v: Value = rjson(r).await;
    assert_eq!(v["device"]["readOnly"], true, "desktop chose Allow read-only");
    let r = http().get(format!("{}/api/whoami", base(&s))).header("cookie", cookie).send().await.unwrap();
    assert_eq!(r.status(), 200);
    // the pending entry is gone after delivery
    let r = http().get(format!("{}/api/pair/wait?pending={}&poll={}", base(&s), pending, poll)).send().await.unwrap();
    assert_eq!(r.status(), 410);
}

#[tokio::test]
async fn pair_denied_returns_403_and_bad_poll_token_410() {
    let s = start(RemoteConfig::default()).await;
    let p = s.hub.open_pairing(&base(&s), None, false).unwrap();
    let v: Value = rjson(post_pair(&s, json!({ "secret": secret_of(&p.url), "deviceName": "x" })).await).await;
    let pending = v["pendingId"].as_str().unwrap().to_string();
    let poll = v["pollToken"].as_str().unwrap().to_string();
    let r = http().get(format!("{}/api/pair/wait?pending={}&poll=wrong", base(&s), pending)).send().await.unwrap();
    assert_eq!(r.status(), 410);
    s.hub.confirm(&pending, false, false).unwrap();
    let r = http().get(format!("{}/api/pair/wait?pending={}&poll={}", base(&s), pending, poll)).send().await.unwrap();
    assert_eq!(r.status(), 403);
    assert!(s.hub.shared.devices.lock().unwrap().is_empty());
}

#[tokio::test]
async fn pair_wait_times_out_with_202() {
    let s = start_with(RemoteConfig::default(), HubOptions { pair_wait: Duration::from_millis(200), ..HubOptions::default() }).await;
    let p = s.hub.open_pairing(&base(&s), None, false).unwrap();
    let v: Value = rjson(post_pair(&s, json!({ "secret": secret_of(&p.url), "deviceName": "x" })).await).await;
    let url = format!("{}/api/pair/wait?pending={}&poll={}", base(&s), v["pendingId"].as_str().unwrap(), v["pollToken"].as_str().unwrap());
    let r = http().get(url).send().await.unwrap();
    assert_eq!(r.status(), 202);
}

#[tokio::test]
async fn short_code_wrong_5_times_burns_ticket() {
    let s = start(no_confirm()).await;
    let p = s.hub.open_pairing(&base(&s), None, false).unwrap();
    for i in 0..4 {
        let r = post_pair(&s, json!({ "code": "AAAA-AAAA", "deviceName": "x" })).await;
        assert_eq!(r.status(), 401, "attempt {i}");
        let v: Value = rjson(r).await;
        assert_eq!(v["error"], "bad_code");
        assert_eq!(v["attemptsLeft"], 4 - i);
    }
    let r = post_pair(&s, json!({ "code": "AAAA-AAAA", "deviceName": "x" })).await;
    assert_eq!(r.status(), 403);
    assert_eq!(rjson(r).await["error"], "too_many_attempts");
    // the right code no longer works (rate limit is 5/min, so use a fresh IP-independent check via hub)
    assert!(s.hub.pairing_open_until().is_none());
    assert!(matches!(s.hub.pair(None, Some(&p.code), "x", "", "127.0.0.1".parse().unwrap()), PairOutcome::Closed));
    assert!(s.hub.shared.audit.recent(50).iter().any(|e| e.action == "pairing-burned"));
}

#[tokio::test]
async fn pair_rate_limited_429_with_retry_after() {
    let s = start(no_confirm()).await;
    for _ in 0..5 {
        let r = post_pair(&s, json!({ "code": "AAAA-AAAA", "deviceName": "x" })).await;
        assert_eq!(r.status(), 403);
    }
    let r = post_pair(&s, json!({ "code": "AAAA-AAAA", "deviceName": "x" })).await;
    assert_eq!(r.status(), 429);
    let ra: u64 = r.headers().get("retry-after").unwrap().to_str().unwrap().parse().unwrap();
    assert!(ra >= 1);
}

#[tokio::test]
async fn pair_bad_origin_403() {
    let s = start(no_confirm()).await;
    let p = s.hub.open_pairing(&base(&s), None, false).unwrap();
    let r = http()
        .post(format!("{}/api/pair", base(&s)))
        .header("origin", "http://evil.example")
        .header("content-type", "application/json").body(json!({ "secret": secret_of(&p.url), "deviceName": "x" }).to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 403);
    // the ticket was not consumed
    assert!(s.hub.pairing_open_until().is_some());
    // oversized body
    let r = http()
        .post(format!("{}/api/pair", base(&s)))
        .header("origin", base(&s))
        .header("content-type", "application/json")
        .body(format!("{{\"deviceName\":\"{}\"}}", "x".repeat(5000)))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 413);
}

#[tokio::test]
async fn host_header_rebinding_421() {
    let s = start(no_confirm()).await;
    assert_eq!(raw_status(s.port, "evil.example").await, 421);
    assert_eq!(raw_status(s.port, &format!("evil.example:{}", s.port)).await, 421);
    assert_eq!(raw_status(s.port, &format!("127.0.0.1:{}", s.port + 1)).await, 421);
    assert_eq!(raw_status(s.port, &format!("127.0.0.1:{}", s.port)).await, 200);
    assert_eq!(raw_status(s.port, &format!("localhost:{}", s.port)).await, 200);
}

#[tokio::test]
async fn ws_bad_origin_403() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    match ws_connect(&s, &cookie, "http://evil.example").await {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => assert_eq!(r.status(), 403),
        other => panic!("expected 403, got {:?}", other.map(|_| ())),
    }
}

#[tokio::test]
async fn ws_no_cookie_401() {
    let s = start(no_confirm()).await;
    match ws_connect(&s, "", &base(&s)).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => assert_eq!(r.status(), 401),
        other => panic!("expected 401, got {:?}", other.map(|_| ())),
    }
    match ws_connect(&s, &format!("rc_sid_{}=forged", s.port), &base(&s)).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => assert_eq!(r.status(), 401),
        other => panic!("expected 401, got {:?}", other.map(|_| ())),
    }
}

#[tokio::test]
async fn hello_then_sync_roundtrip() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    let hello = next_json(&mut c).await;
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["protocol"], 1);
    assert_eq!(hello["epoch"], s.hub.epoch.as_str());
    assert_eq!(hello["device"]["name"], "Test phone");
    assert_eq!(hello["bridgeReady"], true);
    assert_eq!(hello["caps"]["allowAlways"], false);
    assert_eq!(hello["limits"]["maxAttachments"], 8);
    let res = request(&mut c, 1, json!({ "type": "sync" })).await;
    assert_eq!(res["ok"], true);
    assert_eq!(res["data"]["conversations"][0]["id"], "c1");
    assert!(res["data"]["settings"]["agentModes"].is_array());
    assert!(res.get("seq").is_some());
    let res = request(&mut c, 2, json!({ "type": "conv.get", "convId": "c1", "limit": 60 })).await;
    assert_eq!(res["data"]["messages"].as_array().unwrap().len(), 2);
    let res = request(&mut c, 3, json!({ "type": "ping", "t": 42 })).await;
    assert_eq!(res["data"]["t"], 42);
    let res = request(&mut c, 4, json!({ "type": "nope" })).await;
    assert_eq!(res["error"]["code"], "bad_request");
    let res = request(&mut c, 5, json!({ "type": "subscribe", "convIds": ["1","2","3","4","5","6","7","8","9"] })).await;
    assert_eq!(res["error"]["code"], "bad_request");
    // the bridge saw the request kind and the payload without id/type
    assert_eq!(s.bridge.calls.lock().unwrap().as_slice(), &["sync".to_string(), "conv.get".to_string()]);
    // the hub knows the client
    assert_eq!(s.hub.client_count(), 1);
}

#[tokio::test]
async fn read_only_device_gets_read_only_error_and_bridge_not_called() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, true).await;
    let mut c = ws(&s, &cookie).await;
    let hello = next_json(&mut c).await;
    assert_eq!(hello["device"]["readOnly"], true);
    let before = s.bridge.call_count();
    for (i, t) in ["chat.send", "chat.new", "approval.decide", "conv.update", "tool.undo", "plan.decide", "chat.version"].iter().enumerate() {
        let res = request(&mut c, 10 + i as u64, json!({ "type": t, "convId": "c1", "text": "hi" })).await;
        assert_eq!(res["ok"], false);
        assert_eq!(res["error"]["code"], "read_only", "{t}");
    }
    assert_eq!(s.bridge.call_count(), before, "bridge must not be called");
    // stop is allowed for read-only devices by default
    let res = request(&mut c, 30, json!({ "type": "chat.stop", "convId": "c1" })).await;
    assert_eq!(res["ok"], true);
    // reads work
    let res = request(&mut c, 31, json!({ "type": "sync" })).await;
    assert_eq!(res["ok"], true);
}

#[tokio::test]
async fn read_only_change_applies_live() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    let hello = next_json(&mut c).await;
    let id = hello["device"]["id"].as_str().unwrap().to_string();
    s.hub.shared.devices.lock().unwrap().set(&id, None, Some(true), None);
    s.hub.publish_to_device(&id, json!({ "type": "device.update", "readOnly": true, "name": "Test phone" }));
    let res = request(&mut c, 1, json!({ "type": "chat.send", "convId": "c1", "text": "hi" })).await;
    assert_eq!(res["error"]["code"], "read_only");
}

#[tokio::test]
async fn subscription_filters_msg_events() {
    let s = start(no_confirm()).await;
    let ca = pair(&s, false).await;
    let cb = pair(&s, false).await;
    let mut a = ws(&s, &ca).await;
    let mut b = ws(&s, &cb).await;
    next_json(&mut a).await;
    next_json(&mut b).await;
    assert_eq!(request(&mut a, 1, json!({ "type": "subscribe", "convIds": ["c1"] })).await["ok"], true);
    request(&mut a, 2, json!({ "type": "sync" })).await;
    request(&mut b, 2, json!({ "type": "sync" })).await;
    // the union reached the bridge
    let union_seen = s.bridge.notices.lock().unwrap().iter().any(|n| matches!(n, Notice::Subscriptions { conv_ids, clients } if conv_ids == &vec!["c1".to_string()] && *clients == 2));
    assert!(union_seen);
    s.hub.publish(vec![
        json!({ "type": "msg.upsert", "convId": "c2", "message": { "id": "x2" } }),
        json!({ "type": "msg.delta", "convId": "c1", "msgId": "m", "field": "content", "offset": 0, "text": "hi" }),
        json!({ "type": "conv.upsert", "conv": { "id": "c9" } }),
    ]);
    let e1 = wait_for(&mut a, |f| f["type"] == "evt").await;
    assert_eq!(e1["event"]["convId"], "c1", "c2 event filtered out");
    let e2 = wait_for(&mut a, |f| f["type"] == "evt").await;
    assert_eq!(e2["event"]["type"], "conv.upsert");
    assert!(e2["seq"].as_u64().unwrap() > e1["seq"].as_u64().unwrap());
    let eb = wait_for(&mut b, |f| f["type"] == "evt").await;
    assert_eq!(eb["event"]["type"], "conv.upsert", "b is not subscribed to any chat");
}

#[tokio::test]
async fn resume_replays_missed_events() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    let hello = next_json(&mut c).await;
    let epoch = hello["epoch"].as_str().unwrap().to_string();
    let last = hello["seq"].as_u64().unwrap();
    drop(c);
    s.hub.publish(vec![
        json!({ "type": "conv.upsert", "conv": { "id": "a" } }),
        json!({ "type": "msg.upsert", "convId": "c1", "message": { "id": "m1" } }),
        json!({ "type": "msg.upsert", "convId": "zz", "message": { "id": "m2" } }),
        json!({ "type": "run.state", "convId": "c1", "running": false }),
    ]);
    let mut c = ws(&s, &cookie).await;
    next_json(&mut c).await;
    request(&mut c, 1, json!({ "type": "subscribe", "convIds": ["c1"] })).await;
    send(&mut c, json!({ "id": 2, "type": "resume", "epoch": epoch, "lastSeq": last })).await;
    let mut evts = Vec::new();
    loop {
        let f = next_json(&mut c).await;
        if f["type"] == "res" {
            assert_eq!(f["data"]["replayed"], 3);
            break;
        }
        evts.push(f);
    }
    let kinds: Vec<&str> = evts.iter().map(|e| e["event"]["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, vec!["conv.upsert", "msg.upsert", "run.state"]);
    let seqs: Vec<u64> = evts.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert!(seqs.windows(2).all(|w| w[0] < w[1]));
    // live events continue after the replay
    s.hub.publish(vec![json!({ "type": "toast", "text": "hi", "level": "info" })]);
    let f = wait_for(&mut c, |f| f["type"] == "evt").await;
    assert_eq!(f["event"]["type"], "toast");
    assert!(f["seq"].as_u64().unwrap() > *seqs.last().unwrap());
}

#[tokio::test]
async fn resume_wrong_epoch_requires_resync() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    next_json(&mut c).await;
    let r = request(&mut c, 1, json!({ "type": "resume", "epoch": "0000000000000000", "lastSeq": 0 })).await;
    assert_eq!(r["error"]["code"], "resync");
    // evicted history also needs a resync
    let s2 = start_with(no_confirm(), HubOptions { ring_events: 2, ..HubOptions::default() }).await;
    let cookie2 = pair(&s2, false).await;
    for i in 0..5 {
        s2.hub.publish(vec![json!({ "type": "toast", "text": format!("{i}") })]);
    }
    let mut c2 = ws(&s2, &cookie2).await;
    next_json(&mut c2).await;
    let r = request(&mut c2, 1, json!({ "type": "resume", "epoch": s2.hub.epoch, "lastSeq": 1 })).await;
    assert_eq!(r["error"]["code"], "resync");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lagging_client_gets_resync() {
    let s = start_with(no_confirm(), HubOptions { broadcast_capacity: 2, ..HubOptions::default() }).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    next_json(&mut c).await;
    request(&mut c, 1, json!({ "type": "sync" })).await;
    for i in 0..2000 {
        s.hub.publish(vec![json!({ "type": "toast", "text": format!("event {i} {}", "x".repeat(200)) })]);
    }
    let f = wait_for(&mut c, |f| f["type"] == "resync").await;
    assert_eq!(f["reason"], "lagged");
}

#[tokio::test]
async fn revoke_sends_bye_and_closes() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    let hello = next_json(&mut c).await;
    let id = hello["device"]["id"].as_str().unwrap().to_string();
    assert!(s.hub.shared.devices.lock().unwrap().revoke(&id));
    s.hub.kick_device(&id, ByeReason::Revoked);
    let (frames, code) = read_until_close(&mut c).await;
    assert!(frames.iter().any(|f| f["type"] == "bye" && f["reason"] == "revoked"), "{frames:?}");
    assert!(code.is_some());
    // the cookie is dead now
    assert!(matches!(ws_connect(&s, &cookie, &base(&s)).await, Err(tokio_tungstenite::tungstenite::Error::Http(r)) if r.status() == 401));
}

#[tokio::test]
async fn logout_revokes_and_clears_cookie() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let r = http().post(format!("{}/api/logout", base(&s))).header("cookie", &cookie).header("origin", base(&s)).send().await.unwrap();
    assert_eq!(r.status(), 204);
    assert!(r.headers().get("set-cookie").unwrap().to_str().unwrap().contains("Max-Age=0"));
    assert!(s.hub.shared.devices.lock().unwrap().is_empty());
    let r = http().get(format!("{}/api/whoami", base(&s))).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(r.status(), 401);
}

#[tokio::test]
async fn bridge_timeout_returns_timeout_error() {
    let s = start_with(no_confirm(), HubOptions { timeout_override: Some(Duration::from_millis(150)), ..HubOptions::default() }).await;
    let cookie = pair(&s, false).await;
    s.bridge.set_delay(Duration::from_millis(1500));
    let mut c = ws(&s, &cookie).await;
    next_json(&mut c).await;
    let r = request(&mut c, 1, json!({ "type": "sync" })).await;
    assert_eq!(r["error"]["code"], "timeout");
}

#[tokio::test]
async fn bridge_not_ready_returns_desktop_unavailable() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    s.bridge.ready.store(false, std::sync::atomic::Ordering::SeqCst);
    let mut c = ws(&s, &cookie).await;
    let hello = next_json(&mut c).await;
    assert_eq!(hello["bridgeReady"], false);
    let r = request(&mut c, 1, json!({ "type": "sync" })).await;
    assert_eq!(r["error"]["code"], "desktop_unavailable");
    assert_eq!(s.bridge.call_count(), 0);
}

#[tokio::test]
async fn blob_served_with_content_type_and_cache_headers() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let url = format!("{}/api/blob/c1/u1/img/0", base(&s));
    let r = http().get(&url).send().await.unwrap();
    assert_eq!(r.status(), 401);
    let r = http().get(&url).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["content-type"], "image/png");
    assert!(r.headers()["cache-control"].to_str().unwrap().contains("immutable"));
    assert_eq!(r.headers()["content-disposition"], "inline");
    assert_eq!(r.headers()["x-content-type-options"], "nosniff");
    let body = r.bytes().await.unwrap();
    assert_eq!(&body[1..4], b"PNG");
    let r = http().get(format!("{}/api/blob/c1/u1/bogus/0", base(&s))).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(r.status(), 400);
}

#[tokio::test]
async fn svg_blob_is_sandboxed() {
    let opts = MockOptions { config: RemoteConfig { bind: vec!["127.0.0.1".into()], ..no_confirm() }, demo: true, ..MockOptions::default() };
    let s = serve_mock(0, opts).await.unwrap();
    let cookie = pair(&s, false).await;
    let r = http().get(format!("{}/api/blob/c-md/m-img/img/0", base(&s))).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["content-type"], "image/svg+xml");
    assert_eq!(r.headers()["content-security-policy"], "sandbox");
    s.stop();
}

#[tokio::test]
async fn index_has_csp_nonce_matching_script_tags() {
    let s = start(no_confirm()).await;
    let r = http().get(format!("{}/", base(&s))).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(r.headers()["cache-control"], "no-store");
    assert_eq!(r.headers()["x-content-type-options"], "nosniff");
    assert_eq!(r.headers()["referrer-policy"], "no-referrer");
    assert!(r.headers().get("access-control-allow-origin").is_none());
    let csp = r.headers()["content-security-policy"].to_str().unwrap().to_string();
    let nonce = csp.split("'nonce-").nth(1).unwrap().split('\'').next().unwrap().to_string();
    assert!(nonce.len() >= 16);
    assert!(csp.contains(&format!("style-src 'nonce-{nonce}'")));
    assert!(csp.contains("default-src 'none'") && csp.contains("frame-ancestors 'none'"));
    assert!(csp.contains(&format!("connect-src 'self' ws://127.0.0.1:{}", s.port)));
    let body = r.text().await.unwrap();
    assert!(!body.contains("__NONCE__"));
    let mut tags = 0;
    for tag in ["<script", "<style"] {
        for (i, _) in body.match_indices(tag) {
            let end = body[i..].find('>').unwrap();
            let open = &body[i..i + end];
            assert!(open.contains(&format!("nonce=\"{nonce}\"")), "tag without nonce: {open}");
            tags += 1;
        }
    }
    assert!(tags >= 2);
    // no inline event handlers anywhere in the client
    let lower = body.to_ascii_lowercase();
    for h in [" onclick=", " onload=", " onerror=", " oninput=", " onsubmit=", "javascript:"] {
        assert!(!lower.contains(h), "inline handler {h} in index.html");
    }
    // a second request gets a fresh nonce
    let r2 = http().get(format!("{}/", base(&s))).send().await.unwrap();
    assert_ne!(r2.headers()["content-security-policy"].to_str().unwrap(), csp);
    // icon + manifest
    let r = http().get(format!("{}/icon.svg", base(&s))).send().await.unwrap();
    assert_eq!(r.headers()["content-type"], "image/svg+xml");
    let r = http().get(format!("{}/manifest.webmanifest", base(&s))).send().await.unwrap();
    assert_eq!(rjson(r).await["start_url"], "/");
}

#[tokio::test]
async fn oversized_frame_closes_1009() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    next_json(&mut c).await;
    let big = format!("{{\"type\":\"ping\",\"pad\":\"{}\"}}", "x".repeat(9 * 1024 * 1024));
    let _ = c.send(WsMsg::Text(big.into())).await;
    let (_, code) = read_until_close(&mut c).await;
    assert_eq!(code, Some(1009));
}

#[tokio::test]
async fn frame_rate_limit_strikes_then_close_1008() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    next_json(&mut c).await;
    for i in 0..60 {
        let _ = c.send(WsMsg::Text(json!({ "id": i, "type": "ping" }).to_string().into())).await;
    }
    let (frames, code) = read_until_close(&mut c).await;
    assert!(frames.iter().any(|f| f["error"]["code"] == "rate_limited"));
    assert!(frames.iter().any(|f| f["type"] == "bye" && f["reason"] == "rate_limited"));
    assert_eq!(code, Some(1008));
}

#[tokio::test]
async fn server_stop_sends_bye_server_stopping() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    next_json(&mut c).await;
    s.hub.shutdown();
    let (frames, _) = read_until_close(&mut c).await;
    assert!(frames.iter().any(|f| f["type"] == "bye" && f["reason"] == "server_stopping"), "{frames:?}");
}

#[tokio::test]
async fn chat_send_streams_and_approval_roundtrip() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    next_json(&mut c).await;
    request(&mut c, 1, json!({ "type": "subscribe", "convIds": ["c1"] })).await;
    request(&mut c, 2, json!({ "type": "sync" })).await;
    let r = request(&mut c, 3, json!({ "type": "chat.send", "convId": "c1", "text": "run the tests" })).await;
    assert_eq!(r["ok"], true);
    assert!(r["data"]["messageId"].is_string());
    let mut deltas = String::new();
    let approval = loop {
        let f = wait_for(&mut c, |f| f["type"] == "evt").await;
        let e = &f["event"];
        if e["type"] == "msg.delta" && e["field"] == "content" {
            assert_eq!(e["offset"].as_u64().unwrap() as usize, deltas.encode_utf16().count());
            deltas.push_str(e["text"].as_str().unwrap());
        }
        if e["type"] == "msg.upsert" && e["message"]["role"] == "user" {
            assert_eq!(e["message"]["via"]["deviceName"], "Test phone");
        }
        if e["type"] == "approval.add" {
            break e["approval"].clone();
        }
    };
    assert!(deltas.starts_with("Let me run the tests"));
    // a second send while running → busy
    let r = request(&mut c, 4, json!({ "type": "chat.send", "convId": "c1", "text": "again" })).await;
    assert_eq!(r["error"]["code"], "busy");
    // "always" refused without allowAlways (enforced by the bridge, which understands payloads)
    let r = request(&mut c, 5, json!({ "type": "approval.decide", "callId": approval["callId"], "decision": "always" })).await;
    assert_eq!(r["ok"], false);
    // the reply and the resulting events race, so collect all three in any order
    send(&mut c, json!({ "id": 6, "type": "approval.decide", "callId": approval["callId"], "decision": "once" })).await;
    let (mut applied, mut removed, mut finished) = (false, false, false);
    while !(applied && removed && finished) {
        let f = next_json(&mut c).await;
        if f["type"] == "res" && f["id"] == 6 {
            assert_eq!(f["data"]["applied"], true);
            applied = true;
        }
        if f["event"]["type"] == "approval.remove" {
            assert_eq!(f["event"]["outcome"], "once");
            removed = true;
        }
        if f["event"]["type"] == "run.state" && f["event"]["running"] == false {
            finished = true;
        }
    }
    // the audit log recorded the send and the decision
    let audit = s.hub.shared.audit.recent(100);
    assert!(audit.iter().any(|e| e.action == "chat.send" && e.detail.contains("run the tests")));
    assert!(audit.iter().any(|e| e.action == "approval.decide" && e.detail.starts_with("once")));
}

#[tokio::test]
async fn connection_caps_per_device() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await;
    let mut socks = Vec::new();
    for _ in 0..4 {
        let mut c = ws(&s, &cookie).await;
        next_json(&mut c).await;
        socks.push(c);
    }
    match ws_connect(&s, &cookie, &base(&s)).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(r)) => assert_eq!(r.status(), 429),
        other => panic!("expected 429, got {:?}", other.map(|_| ())),
    }
}

async fn ws_from(s: &MockServer, cookie: &str, src: IpAddr) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
    let sock = tokio::net::TcpSocket::new_v4().unwrap();
    sock.bind(SocketAddr::new(src, 0)).unwrap();
    let stream = sock.connect(SocketAddr::new("127.0.0.1".parse().unwrap(), s.port)).await.unwrap();
    let mut req = format!("ws://127.0.0.1:{}/ws", s.port).into_client_request().unwrap();
    req.headers_mut().insert("origin", base(s).parse().unwrap());
    req.headers_mut().insert("cookie", cookie.parse().unwrap());
    tokio_tungstenite::client_async(req, tokio_tungstenite::MaybeTlsStream::Plain(stream)).await.map(|(ws, _)| ws)
}

#[tokio::test]
async fn cookie_replayed_from_new_ip_needs_reconfirm() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await; // paired from 127.0.0.1
    let other: IpAddr = "127.0.0.2".parse().unwrap();

    // HTTP from the second loopback address: 401 reconfirm
    let c2 = reqwest::Client::builder().local_address(other).build().unwrap();
    let r = c2.get(format!("{}/api/whoami", base(&s))).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(r.status(), 401);
    assert_eq!(rjson(r).await["error"], "reconfirm");
    // WebSocket: bye{reconfirm}
    let mut w = ws_from(&s, &cookie, other).await.expect("upgrade");
    let (frames, _) = read_until_close(&mut w).await;
    assert!(frames.iter().any(|f| f["type"] == "bye" && f["reason"] == "reconfirm"), "{frames:?}");
    // the desktop was asked once (not once per request)
    assert_eq!(s.bridge.reconnect_requests(), 1);
    let id = s.hub.shared.devices.lock().unwrap().list()[0].id.clone();
    assert_eq!(s.hub.shared.reconfirm.lock().unwrap().get(&id).map(String::as_str), Some("127.0.0.2"));
    // the original address still works
    let r = http().get(format!("{}/api/whoami", base(&s))).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(r.status(), 200);

    // allow → works from the new address
    s.hub.confirm_reconnect(&id, true).unwrap();
    let r = c2.get(format!("{}/api/whoami", base(&s))).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(r.status(), 200);
    let mut w = ws_from(&s, &cookie, other).await.expect("upgrade");
    assert_eq!(next_json(&mut w).await["type"], "hello");
    assert_eq!(s.hub.device(&id).unwrap().last_ip, "127.0.0.2");

    // deny on the next move → revoked
    let r = http().get(format!("{}/api/whoami", base(&s))).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(rjson(r).await["error"], "reconfirm");
    s.hub.confirm_reconnect(&id, false).unwrap();
    let (frames, _) = read_until_close(&mut w).await;
    assert!(frames.iter().any(|f| f["reason"] == "revoked"));
    assert!(s.hub.device(&id).is_none());
}

#[tokio::test]
async fn behind_proxy_skips_ip_binding_for_proxied_requests() {
    let s = start(RemoteConfig { behind_proxy: true, ..no_confirm() }).await;
    let cookie = pair(&s, false).await;
    // the proxy forwards a different client IP: no re-confirmation behind a trusted local proxy
    let r = http()
        .get(format!("{}/api/whoami", base(&s)))
        .header("cookie", &cookie)
        .header("cf-connecting-ip", "203.0.113.50")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
}

#[tokio::test]
async fn trust_any_ip_skips_reconfirm_and_persists_backward_compat() {
    let s = start(no_confirm()).await;
    let cookie = pair(&s, false).await; // paired from 127.0.0.1
    let id = s.hub.shared.devices.lock().unwrap().list()[0].id.clone();
    assert!(!s.hub.device(&id).unwrap().trust_any_ip);

    // Enable trust_any_ip on this device
    assert!(s.hub.shared.devices.lock().unwrap().set(&id, None, None, Some(true)));
    assert!(s.hub.device(&id).unwrap().trust_any_ip);

    // Connect from a different loopback address: succeeds with 200 and no reconfirm request
    let other: IpAddr = "127.0.0.2".parse().unwrap();
    let c2 = reqwest::Client::builder().local_address(other).build().unwrap();
    let r = c2.get(format!("{}/api/whoami", base(&s))).header("cookie", &cookie).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(s.bridge.reconnect_requests(), 0);
    assert_eq!(s.hub.device(&id).unwrap().last_ip, "127.0.0.2");

    // WebSocket from yet another address also succeeds immediately
    let mut w = ws_from(&s, &cookie, "127.0.0.3".parse().unwrap()).await.expect("upgrade");
    assert_eq!(next_json(&mut w).await["type"], "hello");
    assert_eq!(s.bridge.reconnect_requests(), 0);

    // Backward-compatible deserialization when trustAnyIp is omitted from devices.json
    let legacy = json!({
        "id": "d1",
        "name": "Legacy",
        "tokenHash": "0".repeat(64),
        "createdAt": 1,
        "lastSeenAt": 1,
        "lastIp": "127.0.0.1",
        "userAgent": "ua",
        "readOnly": false
    });
    let dev: Device = serde_json::from_value(legacy).unwrap();
    assert!(!dev.trust_any_ip);
}

#[tokio::test]
async fn question_answer_route_and_read_only_rejection() {
    let s = start(no_confirm()).await;
    let writable_cookie = pair(&s, false).await;
    let mut w = ws(&s, &writable_cookie).await;
    next_json(&mut w).await;
    let res = request(&mut w, 1, json!({ "type": "question.answer", "callId": "q1", "answers": { "k": "v" } })).await;
    assert_eq!(res["ok"], true);
    assert_eq!(res["data"]["applied"], true);

    let ro_cookie = pair(&s, true).await;
    let mut ro = ws(&s, &ro_cookie).await;
    next_json(&mut ro).await;
    let res = request(&mut ro, 2, json!({ "type": "question.answer", "callId": "q1", "answers": { "k": "v" } })).await;
    assert_eq!(res["ok"], false);
    assert_eq!(res["error"]["code"], "read_only");
}

#[tokio::test]
async fn keep_awake_follows_clients() {
    let s = start(no_confirm()).await;
    assert!(!s.hub.keep_awake_active());
    let cookie = pair(&s, false).await;
    let mut c = ws(&s, &cookie).await;
    next_json(&mut c).await;
    assert!(s.hub.keep_awake_active());
    drop(c);
    let t0 = Instant::now();
    while s.hub.client_count() > 0 && t0.elapsed() < Duration::from_secs(5) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!s.hub.keep_awake_active());
    // an active run also keeps the PC awake
    s.hub.publish(vec![json!({ "type": "run.state", "convId": "c1", "running": true })]);
    assert!(s.hub.keep_awake_active());
    s.hub.publish(vec![json!({ "type": "run.state", "convId": "c1", "running": false })]);
    assert!(!s.hub.keep_awake_active());
    let _ = CloseCode::Normal;
}

#[tokio::test]
async fn devices_persist_across_restart() {
    let dir = tempfile::tempdir().unwrap();
    let opts = MockOptions {
        config: RemoteConfig { bind: vec!["127.0.0.1".into()], ..no_confirm() },
        store_dir: Some(dir.path().to_path_buf()),
        ..MockOptions::default()
    };
    let s = serve_mock(0, opts.clone()).await.unwrap();
    let _cookie = pair(&s, false).await;
    s.hub.shared.save_devices().unwrap();
    s.stop();
    let text = std::fs::read_to_string(dir.path().join("devices.json")).unwrap();
    assert!(text.contains("Test phone"));
    let shared = super::auth::Shared::new(Some(dir.path().to_path_buf()));
    assert_eq!(shared.devices.lock().unwrap().len(), 1);
    // audit log lines landed on disk
    s.hub.shared.audit.flush_blocking(Duration::from_secs(2));
    let audit = std::fs::read_to_string(dir.path().join("audit.jsonl")).unwrap();
    assert!(audit.contains("\"action\":\"paired\""));
}
