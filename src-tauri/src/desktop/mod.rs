//! Desktop integration (P07, SPEC §2.16, §3.7, §3.8, §3.12): tray, close/quit lifecycle, quick-ask window
//! and global hotkey, notifications, taskbar attention, updater, autostart, the `rcart` artifact protocol,
//! temp files and backups.
//!
//! Self-contained module tree (no `crate::` paths). P99 wires it:
//! ```ignore
//! .register_asynchronous_uri_scheme_protocol("rcart", desktop::artifact_protocol)
//! .setup(|app| { desktop::setup(app)?; ... })
//! .on_window_event(desktop::on_window_event)
//! // single-instance plugin callback: |app, args, cwd| desktop::on_second_instance(app, args, cwd)
//! ```

pub mod artifacts;
pub mod attention;
pub mod quick;
pub mod tray;
pub mod updater;

#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WindowEvent};

pub use artifacts::artifact_protocol;
pub use updater::UpdateInfo;

pub const MAIN_LABEL: &str = "main";
/// §3.12: if JS never answers `app:close-requested` / `quit-requested`, the app exits after this long.
pub const QUIT_FALLBACK: Duration = Duration::from_secs(5);

static APP: OnceLock<AppHandle> = OnceLock::new();
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(false);
static QUIT_PENDING: AtomicBool = AtomicBool::new(false);

/* ───────────────────────── pure decisions (tested) */

/// What `CloseRequested` does for a window (§3.12).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// let the window close normally
    Allow,
    /// `prevent_close()` + hide
    Hide,
    /// `prevent_close()` + emit `app:close-requested` + start the 5 s `exit(0)` fallback
    EmitAndFallback,
}

pub fn close_decision(close_to_tray: bool, label: &str) -> CloseAction {
    match label {
        MAIN_LABEL if close_to_tray => CloseAction::Hide,
        MAIN_LABEL => CloseAction::EmitAndFallback,
        quick::QUICK_LABEL => CloseAction::Hide,
        _ => CloseAction::Allow,
    }
}

/// File name safe for Windows: strips path separators and reserved characters, avoids reserved device
/// names and trailing dots/spaces, keeps the extension when shortening. Never empty.
pub fn sanitize_file_name(name: &str) -> String {
    const MAX: usize = 120;
    // only the last path component counts ("..\\x" → "x")
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let mut s: String = base
        .chars()
        .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { c })
        .collect();
    s = s.trim().trim_end_matches(['.', ' ']).trim_start_matches('.').to_string();
    if s.is_empty() {
        s = "file".to_string();
    }
    let stem = s.split('.').next().unwrap_or("").trim().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    if reserved {
        s = format!("_{s}");
    }
    if s.chars().count() > MAX {
        let (stem, ext) = match s.rfind('.') {
            Some(i) if s.len() - i <= 16 && i > 0 => (s[..i].to_string(), s[i..].to_string()),
            _ => (s.clone(), String::new()),
        };
        let keep = MAX.saturating_sub(ext.chars().count());
        s = stem.chars().take(keep).collect::<String>().trim_end_matches(['.', ' ']).to_string() + &ext;
    }
    s
}

/// `dir\name`, or `dir\stem-2.ext`, `-3`, … when it already exists.
pub fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    (2..10_000)
        .map(|n| dir.join(format!("{stem}-{n}{ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

fn is_retryable_rename_err(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::PermissionDenied || matches!(err.raw_os_error(), Some(5 | 32))
}

/// Retries `std::fs::rename` up to 5 times with 20–50 ms backoff on transient Windows Defender / OneDrive locks.
fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    const MAX_ATTEMPTS: usize = 5;
    let mut last_err = None;
    for attempt in 0..MAX_ATTEMPTS {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if is_retryable_rename_err(&e) && attempt + 1 < MAX_ATTEMPTS => {
                last_err = Some(e);
                std::thread::sleep(Duration::from_millis(20 + (attempt as u64) * 10));
            }
            Err(e) => return Err(e),
        }
    }
    Err(last_err.expect("MAX_ATTEMPTS > 0"))
}

/// Writes through a temporary file in the same folder, then renames (no half-written files).
pub fn write_atomic(path: &Path, content: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or_else(|| "Invalid path".to_string())?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
    let tmp = path.with_extension(format!(
        "{}tmp{}",
        path.extension().map(|e| format!("{}.", e.to_string_lossy())).unwrap_or_default(),
        std::process::id()
    ));
    std::fs::write(&tmp, content).map_err(|e| format!("Couldn't write {}: {e}", tmp.display()))?;
    rename_with_retry(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Couldn't write {}: {e}", path.display())
    })
}

#[cfg(test)]
mod atomic_retry_tests {
    use super::{is_retryable_rename_err, rename_with_retry};

    #[test]
    fn retryable_error_classification() {
        assert!(is_retryable_rename_err(&std::io::Error::from(std::io::ErrorKind::PermissionDenied)));
        assert!(is_retryable_rename_err(&std::io::Error::from_raw_os_error(5)));
        assert!(is_retryable_rename_err(&std::io::Error::from_raw_os_error(32)));
        assert!(!is_retryable_rename_err(&std::io::Error::from(std::io::ErrorKind::NotFound)));
    }

    #[test]
    fn rename_with_retry_handles_missing_source_and_success() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope.tmp");
        let dst = dir.path().join("out.txt");
        assert!(rename_with_retry(&missing, &dst).is_err());
        let src = dir.path().join("ok.tmp");
        std::fs::write(&src, b"hello").unwrap();
        rename_with_retry(&src, &dst).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"hello");
    }
}

/* ───────────────────────── lifecycle */

fn app_handle() -> Option<&'static AppHandle> {
    APP.get()
}

/// Shows, un-minimises and focuses the main window.
pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(MAIN_LABEL) {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Asks JS to quit (it runs the before-quit hooks and flushes, then calls `desktop_quit`), with a 5 s
/// fallback in case the webview never answers.
fn request_quit(app: &AppHandle, event: &str, payload: serde_json::Value) {
    let _ = app.emit_to(MAIN_LABEL, event, payload);
    if !QUIT_PENDING.swap(true, Ordering::SeqCst) {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(QUIT_FALLBACK);
            app.exit(0);
        });
    }
}

fn on_tray_action(app: &AppHandle, action: tray::TrayAction) {
    use tray::TrayAction::*;
    match action {
        Quit => {
            request_quit(app, "tray:action", serde_json::json!({ "action": action.event_action() }));
            return;
        }
        NewChat | Show | RemoteToggle => show_main(app),
        QuickAsk => {}
    }
    let _ = app.emit_to(MAIN_LABEL, "tray:action", serde_json::json!({ "action": action.event_action() }));
}

/// P99: `.setup(|app| { desktop::setup(app)?; ... })`. Builds the tray; no global shortcut is registered
/// until JS calls `desktop_set_quick_hotkey` with an accelerator.
pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let _ = APP.set(app.handle().clone());
    tray::build(app, on_tray_action)?;
    Ok(())
}

/// P99: `.on_window_event(desktop::on_window_event)`. No JS `onCloseRequested` exists anywhere (§3.12).
pub fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    match event {
        WindowEvent::CloseRequested { api, .. } => match close_decision(CLOSE_TO_TRAY.load(Ordering::SeqCst), window.label()) {
            CloseAction::Allow => {}
            CloseAction::Hide => {
                api.prevent_close();
                let _ = window.hide();
                if window.label() == MAIN_LABEL {
                    // JS shows the one-time "still running in the tray" notice
                    let _ = window.emit_to(MAIN_LABEL, "app:hidden-to-tray", serde_json::json!({}));
                }
            }
            CloseAction::EmitAndFallback => {
                api.prevent_close();
                request_quit(window.app_handle(), "app:close-requested", serde_json::json!({}));
            }
        },
        WindowEvent::Focused(false) if window.label() == quick::QUICK_LABEL => quick::on_blur(window),
        _ => {}
    }
}

/// P99: single-instance plugin callback.
pub fn on_second_instance(app: &AppHandle, args: Vec<String>, cwd: String) {
    show_main(app);
    let _ = app.emit_to(MAIN_LABEL, "app:second-instance", serde_json::json!({ "args": args, "cwd": cwd }));
}

/* ───────────────────────── commands (§3.8) */

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Background task failed: {e}"))?
}

/// SPEC §4.8
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub data_dir: String,
    pub log_dir: String,
    pub config_dir: String,
    pub webview_version: Option<String>,
}

fn path_string(p: tauri::Result<PathBuf>) -> String {
    p.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

#[tauri::command]
pub async fn desktop_notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    attention::notify(&app, &title, &body)
}

#[tauri::command]
pub async fn desktop_set_attention(app: AppHandle, count: u32, flash: bool) -> Result<(), String> {
    // the tray tooltip update round-trips to the main thread: keep it off the async workers
    blocking(move || attention::set_attention(&app, count, flash)).await
}

#[tauri::command]
pub fn desktop_set_close_to_tray(enabled: bool) {
    CLOSE_TO_TRAY.store(enabled, Ordering::SeqCst);
}

#[tauri::command]
pub async fn desktop_quit(app: AppHandle) -> Result<(), String> {
    QUIT_PENDING.store(true, Ordering::SeqCst);
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub fn desktop_set_tray_state(remote_enabled: bool) {
    match app_handle() {
        Some(app) => tray::set_remote_state(app, remote_enabled),
        None => tray::set_remote_flag(remote_enabled),
    }
}

#[tauri::command]
pub async fn backup_write(app: AppHandle, name: String, content: String) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("backups");
    blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
        let path = unique_path(&dir, &sanitize_file_name(&name));
        write_atomic(&path, content.as_bytes())?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn desktop_set_quick_hotkey(app: AppHandle, accelerator: Option<String>) -> Result<(), String> {
    blocking(move || quick::set_hotkey(&app, accelerator)).await
}

#[tauri::command]
pub async fn desktop_show_main(app: AppHandle) -> Result<(), String> {
    show_main(&app);
    Ok(())
}

#[tauri::command]
pub async fn desktop_toggle_quick(app: AppHandle, show: Option<bool>) -> Result<(), String> {
    blocking(move || quick::toggle(&app, show)).await
}

#[tauri::command]
pub async fn desktop_set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    blocking(move || {
        let m = app
            .try_state::<tauri_plugin_autostart::AutoLaunchManager>()
            .ok_or_else(|| "Launch at login is not available in this build".to_string())?;
        let r = if enabled { m.enable() } else { m.disable() };
        match r {
            Ok(()) => Ok(()),
            // disabling something that isn't registered is fine
            Err(_) if !enabled && !m.is_enabled().unwrap_or(true) => Ok(()),
            Err(e) => Err(format!("Couldn't change launch at login: {e}")),
        }
    })
    .await
}

#[tauri::command]
pub async fn desktop_check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    updater::check(&app).await
}

#[tauri::command]
pub async fn desktop_install_update(app: AppHandle) -> Result<(), String> {
    updater::install(&app).await
}

#[tauri::command]
pub async fn app_info(app: AppHandle) -> Result<AppInfo, String> {
    let p = app.path();
    let (data_dir, log_dir, config_dir) = (path_string(p.app_data_dir()), path_string(p.app_log_dir()), path_string(p.app_config_dir()));
    let version = app.package_info().version.to_string();
    // a WebView2 COM query: off the async workers
    let webview_version = blocking(|| Ok(tauri::webview_version().ok())).await?;
    Ok(AppInfo { version, data_dir, log_dir, config_dir, webview_version })
}

#[tauri::command]
pub async fn open_data_dir(app: AppHandle) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
        tauri_plugin_opener::open_path(&dir, None::<&str>).map_err(|e| format!("Couldn't open {}: {e}", dir.display()))
    })
    .await
}

#[tauri::command]
pub async fn desktop_write_temp(name: String, content: String) -> Result<String, String> {
    blocking(move || {
        let path = std::env::temp_dir().join("RouterChat").join(sanitize_file_name(&name));
        write_atomic(&path, content.as_bytes())?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
}

/// Sync (O(1) in memory). Returns the preview URL; errors for oversize documents or invalid ids.
#[tauri::command]
pub fn artifact_put(id: String, version: u32, content: String, mime: String) -> Result<String, String> {
    artifacts::put(&id, version, content, &mime)
}

#[tauri::command]
pub fn artifact_drop(id: String) {
    artifacts::drop_artifact(&id);
}
