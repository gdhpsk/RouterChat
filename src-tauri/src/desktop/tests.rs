//! Pure-logic tests for the desktop module (run through `tests/desktop_harness.rs`; after P99 also `--lib`).
//! Nothing here creates an `App`/`AppHandle`, so the test binary needs no runtime or GUI.

use std::str::FromStr;

use tauri::http::{header, Method, StatusCode};

use super::artifacts::{self, ArtifactCache, ARTIFACT_CSP, MAX_BYTES, MAX_ENTRIES};
use super::quick::{self, center_in, hotkey_error_text, normalize_accelerator, should_hide_on_blur, HOTKEY_IN_USE};
use super::tray::{remote_label, tooltip_text, TrayAction};
use super::updater::{check_configured, NOT_CONFIGURED};
use super::{close_decision, sanitize_file_name, unique_path, write_atomic, CloseAction};

/* ───────────────────────── close decision (§3.12) */

#[test]
fn close_decision_main_window() {
    assert_eq!(close_decision(true, "main"), CloseAction::Hide);
    assert_eq!(close_decision(false, "main"), CloseAction::EmitAndFallback);
}

#[test]
fn close_decision_quick_window_always_hides() {
    assert_eq!(close_decision(false, "quick"), CloseAction::Hide);
    assert_eq!(close_decision(true, "quick"), CloseAction::Hide);
}

#[test]
fn close_decision_other_windows_close() {
    assert_eq!(close_decision(false, "artifact"), CloseAction::Allow);
    assert_eq!(close_decision(true, "settings"), CloseAction::Allow);
    // labels are case-sensitive in Tauri
    assert_eq!(close_decision(true, "Main"), CloseAction::Allow);
}

/* ───────────────────────── artifacts: LRU */

#[test]
fn artifact_lru_evicts_least_recently_used() {
    let mut c = ArtifactCache::new(3);
    c.put("a", 1, b"A".to_vec(), "text/html").unwrap();
    c.put("b", 1, b"B".to_vec(), "text/html").unwrap();
    c.put("c", 1, b"C".to_vec(), "text/html").unwrap();
    // touch "a" so "b" becomes the oldest
    assert_eq!(c.get("a", 1).unwrap().body, b"A");
    c.put("d", 1, b"D".to_vec(), "text/html").unwrap();
    assert_eq!(c.len(), 3);
    assert!(c.get("b", 1).is_none());
    assert_eq!(c.keys(), vec![("c".into(), 1), ("a".into(), 1), ("d".into(), 1)]);
}

#[test]
fn artifact_lru_capacity_is_64() {
    let mut c = ArtifactCache::new(MAX_ENTRIES);
    for i in 0..100u32 {
        c.put("x", i, vec![b'.'], "text/plain").unwrap();
    }
    assert_eq!(c.len(), 64);
    assert!(c.get("x", 35).is_none());
    assert!(c.get("x", 36).is_some());
    assert!(c.get("x", 99).is_some());
}

#[test]
fn artifact_put_replaces_same_version_and_keeps_others() {
    let mut c = ArtifactCache::new(8);
    c.put("a", 1, b"one".to_vec(), "text/html").unwrap();
    c.put("a", 2, b"two".to_vec(), "text/html").unwrap();
    c.put("a", 1, b"uno".to_vec(), "image/svg+xml").unwrap();
    assert_eq!(c.len(), 2);
    let e = c.get("a", 1).unwrap();
    assert_eq!(e.body, b"uno");
    assert_eq!(e.mime, "image/svg+xml");
    assert_eq!(c.get("a", 2).unwrap().body, b"two");
}

#[test]
fn artifact_drop_removes_every_version() {
    let mut c = ArtifactCache::new(8);
    c.put("a", 1, b"1".to_vec(), "text/html").unwrap();
    c.put("a", 2, b"2".to_vec(), "text/html").unwrap();
    c.put("b", 1, b"3".to_vec(), "text/html").unwrap();
    assert_eq!(c.drop_id("a"), 2);
    assert_eq!(c.keys(), vec![("b".into(), 1)]);
    assert_eq!(c.drop_id("missing"), 0);
}

#[test]
fn artifact_size_limit() {
    let mut c = ArtifactCache::new(4);
    assert!(c.put("big", 1, vec![0u8; MAX_BYTES], "text/html").is_ok());
    let err = c.put("big", 2, vec![0u8; MAX_BYTES + 1], "text/html").unwrap_err();
    assert!(err.contains("too large"), "{err}");
    assert!(c.get("big", 2).is_none());
}

#[test]
fn artifact_id_validation() {
    let mut c = ArtifactCache::new(4);
    assert!(c.put("", 1, vec![], "text/html").is_err());
    assert!(c.put("a\nb", 1, vec![], "text/html").is_err());
    assert!(c.put(&"x".repeat(129), 1, vec![], "text/html").is_err());
    assert!(c.put(&"x".repeat(128), 1, vec![], "text/html").is_ok());
}

/* ───────────────────────── artifacts: URLs */

#[test]
fn artifact_url_round_trips() {
    for id in ["abc123", "art_01-x.y~z", "with space", "slash/inside", "ünïcødé", "%41", "a?b#c"] {
        let url = artifacts::artifact_url(id, 7);
        let path = url.strip_prefix(artifacts::ORIGIN).unwrap();
        assert!(!path[1..].contains(['?', '#', ' ']), "{url}");
        assert_eq!(artifacts::parse_path(path), Some((id.to_string(), 7)), "{url}");
    }
}

#[cfg(windows)]
#[test]
fn artifact_url_uses_rcart_localhost_on_windows() {
    assert_eq!(artifacts::artifact_url("abc", 3), "http://rcart.localhost/abc/3");
}

#[test]
fn artifact_path_parsing() {
    use artifacts::parse_path;
    assert_eq!(parse_path("/abc/1"), Some(("abc".into(), 1)));
    assert_eq!(parse_path("/abc/12/"), Some(("abc".into(), 12)));
    assert_eq!(parse_path("/abc/4294967295"), Some(("abc".into(), u32::MAX)));
    for bad in ["", "/", "/abc", "/abc/", "abc/1", "/abc/1/extra", "/abc/x", "/abc/-1", "/abc/+1", "//1", "/abc/4294967296", "/a%2/1", "/a%zz/1", "/a%FF/1", "/abc/1.0"] {
        assert_eq!(parse_path(bad), None, "{bad:?}");
    }
}

#[test]
fn mime_sanitising() {
    assert_eq!(artifacts::sanitize_mime("text/html"), "text/html");
    assert_eq!(artifacts::sanitize_mime(" Image/SVG+XML "), "image/svg+xml");
    assert_eq!(artifacts::sanitize_mime("text/html; charset=utf-8"), "text/html; charset=utf-8");
    assert_eq!(artifacts::sanitize_mime("text/html\r\nX-Evil: 1"), "text/plain");
    assert_eq!(artifacts::sanitize_mime("nonsense"), "text/plain");
    assert_eq!(artifacts::sanitize_mime(""), "text/plain");
    assert_eq!(artifacts::sanitize_mime("a/b/c"), "text/plain");
    assert_eq!(artifacts::content_type("text/html"), "text/html; charset=utf-8");
    assert_eq!(artifacts::content_type("image/svg+xml"), "image/svg+xml; charset=utf-8");
    assert_eq!(artifacts::content_type("text/plain; charset=utf-16"), "text/plain; charset=utf-16");
    assert_eq!(artifacts::content_type("image/png"), "image/png");
}

/* ───────────────────────── artifacts: responses */

fn header_str(r: &tauri::http::Response<Vec<u8>>, name: &str) -> String {
    r.headers().get(name).map(|v| v.to_str().unwrap().to_string()).unwrap_or_default()
}

#[test]
fn artifact_response_has_csp_and_content_type() {
    let mut c = ArtifactCache::new(4);
    c.put("doc", 2, b"<h1>Hi</h1>".to_vec(), "text/html").unwrap();
    let r = artifacts::respond_with(&mut c, &Method::GET, "/doc/2");
    assert_eq!(r.status(), StatusCode::OK);
    assert_eq!(r.body(), b"<h1>Hi</h1>");
    assert_eq!(header_str(&r, "content-security-policy"), ARTIFACT_CSP);
    assert_eq!(header_str(&r, "content-type"), "text/html; charset=utf-8");
    assert_eq!(header_str(&r, "x-content-type-options"), "nosniff");
    assert_eq!(header_str(&r, header::CACHE_CONTROL.as_str()), "no-store");
    assert_eq!(header_str(&r, "content-length"), "11");
}

#[test]
fn artifact_csp_is_the_spec_policy() {
    // SPEC §2.9, verbatim; connect-src must stay 'none' so artifact script can't fetch
    assert_eq!(
        ARTIFACT_CSP,
        "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'"
    );
    assert!(!ARTIFACT_CSP.contains("ipc"));
    assert!(!ARTIFACT_CSP.contains("http"));
}

#[test]
fn artifact_response_404_and_405() {
    let mut c = ArtifactCache::new(4);
    c.put("doc", 1, b"x".to_vec(), "text/html").unwrap();
    let r = artifacts::respond_with(&mut c, &Method::GET, "/doc/2");
    assert_eq!(r.status(), StatusCode::NOT_FOUND);
    assert_eq!(header_str(&r, "content-security-policy"), ARTIFACT_CSP);
    assert_eq!(artifacts::respond_with(&mut c, &Method::GET, "/nope").status(), StatusCode::NOT_FOUND);
    assert_eq!(artifacts::respond_with(&mut c, &Method::GET, "/").status(), StatusCode::NOT_FOUND);
    let r = artifacts::respond_with(&mut c, &Method::POST, "/doc/1");
    assert_eq!(r.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(header_str(&r, "allow"), "GET, HEAD");
}

#[test]
fn artifact_head_has_no_body() {
    let mut c = ArtifactCache::new(4);
    c.put("doc", 1, b"hello".to_vec(), "text/plain").unwrap();
    let r = artifacts::respond_with(&mut c, &Method::HEAD, "/doc/1");
    assert_eq!(r.status(), StatusCode::OK);
    assert!(r.body().is_empty());
    assert_eq!(header_str(&r, "content-length"), "5");
}

#[test]
fn artifact_global_put_and_drop() {
    let url = artifacts::put("harness-global", 1, "<p>x</p>".into(), "text/html").unwrap();
    assert!(url.ends_with("/harness-global/1"));
    artifacts::drop_artifact("harness-global");
    assert!(artifacts::put("", 1, String::new(), "text/html").is_err());
}

/* ───────────────────────── accelerators */

#[test]
fn accelerator_normalisation() {
    let ok = [
        ("Ctrl+Alt+Space", "Control+Alt+Space"),
        ("ctrl+shift+k", "Control+Shift+K"),
        ("Alt+3", "Alt+3"),
        ("Ctrl+`", "Control+Backquote"),
        ("Win+Shift+Q", "Shift+Super+Q"),
        ("Meta+Alt+J", "Alt+Super+J"),
        ("CmdOrCtrl+Alt+Up", "Control+Alt+ArrowUp"),
        ("Ctrl++", "Control+NumpadAdd"),
        ("Ctrl+Shift+[", "Control+Shift+BracketLeft"),
        ("Ctrl+Alt+/", "Control+Alt+Slash"),
        ("F9", "F9"),
        ("Shift+F12", "Shift+F12"),
        ("Ctrl+F24", "Control+F24"),
        ("Alt+KeyA", "Alt+A"),
        ("Alt+Digit5", "Alt+5"),
        ("Ctrl+Alt+Esc", "Control+Alt+Escape"),
        ("  Ctrl + Alt + Space  ", "Control+Alt+Space"),
    ];
    for (input, want) in ok {
        let got = normalize_accelerator(input).unwrap_or_else(|e| panic!("{input}: {e}"));
        assert_eq!(got, want, "{input}");
        // the plugin must accept what we produce
        assert!(tauri_plugin_global_shortcut::Shortcut::from_str(&got).is_ok(), "{got}");
    }
}

#[test]
fn accelerator_rejections() {
    for bad in ["", "K", "Shift+K", "Ctrl+Alt", "Ctrl+Alt+Foo", "Hyper+K", "Ctrl+F25", "Ctrl+F0", "Ctrl+Alt+Delete", "Win+L", "Ctrl+Alt+ "] {
        assert!(normalize_accelerator(bad).is_err(), "{bad:?} should be rejected");
    }
    assert_eq!(normalize_accelerator("Shift+K").unwrap_err(), "Add Ctrl, Alt or Win to the shortcut");
}

#[test]
fn hotkey_errors_map_to_in_use() {
    assert_eq!(hotkey_error_text("Failed to register hotkey: Control+Alt+Space"), HOTKEY_IN_USE);
    assert_eq!(hotkey_error_text("HotKey already registered"), HOTKEY_IN_USE);
    assert!(hotkey_error_text("weird").starts_with("Couldn't set the shortcut"));
}

/* ───────────────────────── quick window helpers */

#[test]
fn quick_window_centering() {
    // 1920x1040 work area at the origin, 640x420 window
    assert_eq!(center_in((0, 0), (1920, 1040), (640, 420)), (640, 310));
    // second monitor to the left with a negative origin
    assert_eq!(center_in((-2560, 0), (2560, 1400), (1280, 840)), (-1920, 280));
    // window larger than the area: pinned to its top-left
    assert_eq!(center_in((100, 50), (500, 300), (640, 420)), (100, 50));
    assert_eq!(quick::QUICK_WIDTH, 640.0);
    assert_eq!(quick::QUICK_HEIGHT, 420.0);
}

#[test]
fn quick_blur_grace() {
    use std::time::Duration;
    assert!(should_hide_on_blur(None));
    assert!(!should_hide_on_blur(Some(Duration::from_millis(10))));
    assert!(should_hide_on_blur(Some(Duration::from_millis(400))));
}

/* ───────────────────────── tray */

#[test]
fn tray_menu_ids_and_actions() {
    let ids: Vec<_> = TrayAction::ALL.iter().map(|a| a.id()).collect();
    assert_eq!(ids, ["new-chat", "quick-ask", "show", "remote-toggle", "quit"]);
    for a in TrayAction::ALL {
        assert_eq!(TrayAction::from_id(a.id()), Some(a));
    }
    assert_eq!(TrayAction::from_id("nope"), None);
    assert_eq!(TrayAction::Quit.event_action(), "quit-requested");
    assert_eq!(TrayAction::NewChat.event_action(), "new-chat");
    assert_eq!(remote_label(true), "Remote control: On");
    assert_eq!(remote_label(false), "Remote control: Off");
}

#[test]
fn tray_tooltip() {
    assert_eq!(tooltip_text(0), "RouterChat");
    assert_eq!(tooltip_text(1), "RouterChat · 1 approval waiting");
    assert_eq!(tooltip_text(4), "RouterChat · 4 approvals waiting");
}

#[test]
fn tray_remote_state_without_app() {
    super::tray::set_remote_flag(true);
    assert!(super::tray::remote_enabled());
    assert_eq!(TrayAction::RemoteToggle.label(), "Remote control: On");
    super::tray::set_remote_flag(false);
    assert_eq!(TrayAction::RemoteToggle.label(), "Remote control: Off");
}

/* ───────────────────────── updater config */

#[test]
fn updater_placeholder_is_not_configured() {
    let placeholder = serde_json::json!({
        "pubkey": "REPLACE_WITH_UPDATER_PUBLIC_KEY",
        "endpoints": ["https://github.com/REPLACE_OWNER/RouterChat/releases/latest/download/latest.json"]
    });
    assert_eq!(check_configured(Some(&placeholder)).unwrap_err(), NOT_CONFIGURED);
    assert_eq!(check_configured(None).unwrap_err(), NOT_CONFIGURED);
    let no_endpoints = serde_json::json!({ "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWdu", "endpoints": [] });
    assert!(check_configured(Some(&no_endpoints)).is_err());
    let real = serde_json::json!({
        "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWdu",
        "endpoints": ["https://github.com/acme/RouterChat/releases/latest/download/latest.json"]
    });
    assert!(check_configured(Some(&real)).is_ok());
}

#[test]
fn update_info_serialises_camel_case() {
    let v = serde_json::to_value(super::UpdateInfo { version: "1.1.0".into(), current_version: "1.0.0".into(), notes: None, date: None }).unwrap();
    assert_eq!(v, serde_json::json!({ "version": "1.1.0", "currentVersion": "1.0.0", "notes": null, "date": null }));
    let a = serde_json::to_value(super::AppInfo {
        version: "1.0.0".into(),
        data_dir: "d".into(),
        log_dir: "l".into(),
        config_dir: "c".into(),
        webview_version: Some("120".into()),
    })
    .unwrap();
    assert_eq!(a, serde_json::json!({ "version": "1.0.0", "dataDir": "d", "logDir": "l", "configDir": "c", "webviewVersion": "120" }));
}

/* ───────────────────────── files */

#[test]
fn file_name_sanitising() {
    assert_eq!(sanitize_file_name("index.html"), "index.html");
    assert_eq!(sanitize_file_name("..\\..\\Windows\\evil.exe"), "evil.exe");
    assert_eq!(sanitize_file_name("a/b/c.txt"), "c.txt");
    assert_eq!(sanitize_file_name("what?<is>:this*.md"), "what__is__this_.md");
    assert_eq!(sanitize_file_name("CON"), "_CON");
    assert_eq!(sanitize_file_name("nul.txt"), "_nul.txt");
    assert_eq!(sanitize_file_name("com3.log"), "_com3.log");
    assert_eq!(sanitize_file_name("computer.log"), "computer.log");
    assert_eq!(sanitize_file_name("trailing. . "), "trailing");
    assert_eq!(sanitize_file_name(".hidden"), "hidden");
    assert_eq!(sanitize_file_name(""), "file");
    assert_eq!(sanitize_file_name(".."), "file");
    assert_eq!(sanitize_file_name("tab\there"), "tab_here");
    let long = format!("{}.json", "x".repeat(300));
    let s = sanitize_file_name(&long);
    assert_eq!(s.chars().count(), 120);
    assert!(s.ends_with(".json"));
}

#[test]
fn unique_path_and_atomic_write() {
    let dir = tempfile::tempdir().unwrap();
    let p1 = unique_path(dir.path(), "backup.json");
    assert_eq!(p1, dir.path().join("backup.json"));
    write_atomic(&p1, b"one").unwrap();
    let p2 = unique_path(dir.path(), "backup.json");
    assert_eq!(p2, dir.path().join("backup-2.json"));
    write_atomic(&p2, b"two").unwrap();
    assert_eq!(unique_path(dir.path(), "backup.json"), dir.path().join("backup-3.json"));
    assert_eq!(unique_path(dir.path(), "noext"), dir.path().join("noext"));
    assert_eq!(std::fs::read(&p1).unwrap(), b"one");
    // overwrite in place, creating missing folders
    let nested = dir.path().join("a").join("b").join("c.txt");
    write_atomic(&nested, b"x").unwrap();
    write_atomic(&nested, b"y").unwrap();
    assert_eq!(std::fs::read(&nested).unwrap(), b"y");
    let leftovers: Vec<_> = std::fs::read_dir(nested.parent().unwrap()).unwrap().collect();
    assert_eq!(leftovers.len(), 1, "no temporary files left behind");
}
