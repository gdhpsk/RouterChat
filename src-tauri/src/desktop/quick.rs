//! Quick-ask window (SPEC §2.16) and its global hotkey.
//!
//! The window (label `quick`, 640×420, frameless, always on top, no taskbar button) is created lazily the
//! first time it is shown, centered on the monitor under the cursor every time it is shown, and hidden
//! (never destroyed) on blur, Esc or close. It talks to the main window only through `quick:*` events.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry};
use tauri_plugin_global_shortcut::{GlobalShortcut, Shortcut, ShortcutEvent, ShortcutState};

pub const QUICK_LABEL: &str = "quick";
/// Logical size.
pub const QUICK_WIDTH: f64 = 640.0;
pub const QUICK_HEIGHT: f64 = 420.0;
/// Blur events this soon after showing are ignored (Windows can report a transient blur while the
/// window is being raised over another app).
pub const BLUR_GRACE: Duration = Duration::from_millis(250);

/// Error text shown inline in Settings / onboarding (§2.13).
pub const HOTKEY_IN_USE: &str = "Shortcut in use by another app";

static LAST_SHOWN: Mutex<Option<Instant>> = Mutex::new(None);
/// The accelerator currently registered (global-hotkey syntax), if any.
static CURRENT_HOTKEY: Mutex<Option<String>> = Mutex::new(None);

/* ───────────────────────── pure helpers (tested in tests.rs) */

/// Top-left physical position that centers a `win`-sized window inside an area.
pub fn center_in(area_pos: (i32, i32), area_size: (u32, u32), win: (u32, u32)) -> (i32, i32) {
    let x = area_pos.0 as i64 + (area_size.0 as i64 - win.0 as i64) / 2;
    let y = area_pos.1 as i64 + (area_size.1 as i64 - win.1 as i64) / 2;
    // never place the title area above/left of the area when the window is larger than it
    let x = x.max(area_pos.0 as i64);
    let y = y.max(area_pos.1 as i64);
    (x.clamp(i32::MIN as i64, i32::MAX as i64) as i32, y.clamp(i32::MIN as i64, i32::MAX as i64) as i32)
}

/// Whether a blur should hide the quick window, given the time since it was last shown.
pub fn should_hide_on_blur(since_shown: Option<Duration>) -> bool {
    since_shown.is_none_or(|d| d >= BLUR_GRACE)
}

/// Validates an app accelerator ("Ctrl+Alt+Space", §2.12 canonical form; aliases accepted) and converts it
/// to the global-hotkey syntax ("Control+Alt+Space"). Global shortcuts need a modifier other than Shift,
/// except for function keys.
pub fn normalize_accelerator(accel: &str) -> Result<String, String> {
    let raw = accel.trim();
    if raw.is_empty() {
        return Err("Shortcut is empty".into());
    }
    // split on "+" but keep a literal "+" key ("Ctrl++")
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    for c in raw.chars() {
        if c == '+' && !cur.is_empty() {
            tokens.push(std::mem::take(&mut cur));
        } else {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    let invalid = || format!("Invalid shortcut \"{raw}\"");
    let (key_tok, mods) = tokens.split_last().ok_or_else(invalid)?;
    let (mut ctrl, mut alt, mut shift, mut sup) = (false, false, false, false);
    for m in mods {
        match m.trim().to_ascii_lowercase().as_str() {
            "ctrl" | "control" | "cmdorctrl" | "commandorcontrol" | "cmdorcontrol" | "commandorctrl" => ctrl = true,
            "alt" | "option" => alt = true,
            "shift" => shift = true,
            "meta" | "win" | "windows" | "super" | "cmd" | "command" => sup = true,
            _ => return Err(invalid()),
        }
    }
    let key = key_name(key_tok.trim()).ok_or_else(|| format!("Unsupported key in shortcut \"{raw}\""))?;
    let is_fn_key = key.len() >= 2 && key.starts_with('F') && key[1..].bytes().all(|b| b.is_ascii_digit());
    if !(ctrl || alt || sup || is_fn_key) {
        return Err("Add Ctrl, Alt or Win to the shortcut".into());
    }
    if (ctrl && alt && key == "Delete") || (sup && !ctrl && !alt && !shift && key == "L") {
        return Err(format!("\"{raw}\" is reserved by Windows"));
    }
    let mut parts: Vec<&str> = Vec::new();
    if ctrl {
        parts.push("Control");
    }
    if alt {
        parts.push("Alt");
    }
    if shift {
        parts.push("Shift");
    }
    if sup {
        parts.push("Super");
    }
    parts.push(&key);
    Ok(parts.join("+"))
}

/// Key token → global-hotkey key name.
fn key_name(k: &str) -> Option<String> {
    if k.is_empty() {
        return None;
    }
    let lower = k.to_ascii_lowercase();
    let named = match lower.as_str() {
        "space" | "spacebar" | " " => Some("Space"),
        "enter" | "return" => Some("Enter"),
        "tab" => Some("Tab"),
        "backspace" => Some("Backspace"),
        "delete" | "del" => Some("Delete"),
        "insert" | "ins" => Some("Insert"),
        "home" => Some("Home"),
        "end" => Some("End"),
        "pageup" | "pgup" => Some("PageUp"),
        "pagedown" | "pgdn" => Some("PageDown"),
        "up" | "arrowup" => Some("ArrowUp"),
        "down" | "arrowdown" => Some("ArrowDown"),
        "left" | "arrowleft" => Some("ArrowLeft"),
        "right" | "arrowright" => Some("ArrowRight"),
        "esc" | "escape" => Some("Escape"),
        "printscreen" => Some("PrintScreen"),
        "pause" => Some("Pause"),
        "`" | "backquote" => Some("Backquote"),
        "-" | "minus" => Some("Minus"),
        "=" | "equal" => Some("Equal"),
        "[" | "bracketleft" => Some("BracketLeft"),
        "]" | "bracketright" => Some("BracketRight"),
        "\\" | "backslash" | "intlbackslash" => Some("Backslash"),
        ";" | "semicolon" => Some("Semicolon"),
        "'" | "quote" => Some("Quote"),
        "," | "comma" => Some("Comma"),
        "." | "period" => Some("Period"),
        "/" | "slash" => Some("Slash"),
        "+" | "numpadadd" | "plus" => Some("NumpadAdd"),
        "*" | "numpadmultiply" => Some("NumpadMultiply"),
        "numpadsubtract" => Some("NumpadSubtract"),
        "numpaddivide" => Some("NumpadDivide"),
        "numpaddecimal" => Some("NumpadDecimal"),
        "numpadenter" => Some("NumpadEnter"),
        _ => None,
    };
    if let Some(n) = named {
        return Some(n.to_string());
    }
    let b = lower.as_bytes();
    if b.len() == 1 && b[0].is_ascii_alphabetic() {
        return Some(lower.to_ascii_uppercase());
    }
    if b.len() == 1 && b[0].is_ascii_digit() {
        return Some(lower);
    }
    if let Some(l) = lower.strip_prefix("key") {
        if l.len() == 1 && l.as_bytes()[0].is_ascii_alphabetic() {
            return Some(l.to_ascii_uppercase());
        }
    }
    if let Some(d) = lower.strip_prefix("digit") {
        if d.len() == 1 && d.as_bytes()[0].is_ascii_digit() {
            return Some(d.to_string());
        }
    }
    for prefix in ["numpad", "num"] {
        if let Some(d) = lower.strip_prefix(prefix) {
            if d.len() == 1 && d.as_bytes()[0].is_ascii_digit() {
                return Some(format!("Numpad{d}"));
            }
        }
    }
    if let Some(n) = lower.strip_prefix('f') {
        if let Ok(v) = n.parse::<u8>() {
            if (1..=24).contains(&v) && !n.starts_with('0') {
                return Some(format!("F{v}"));
            }
        }
    }
    None
}

/// Maps a registration error from the OS / plugin to user-facing text.
pub fn hotkey_error_text(err: &str) -> String {
    let e = err.to_ascii_lowercase();
    if e.contains("register") || e.contains("in use") || e.contains("already") {
        HOTKEY_IN_USE.to_string()
    } else {
        format!("Couldn't set the shortcut: {err}")
    }
}

/* ───────────────────────── window */

fn mark_shown() {
    *LAST_SHOWN.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
}

fn since_shown() -> Option<Duration> {
    LAST_SHOWN.lock().unwrap_or_else(|p| p.into_inner()).map(|t| t.elapsed())
}

/// Returns the quick window, creating it (hidden) on first use. Must not run on the main thread.
fn ensure_window(app: &AppHandle) -> Result<WebviewWindow<Wry>, String> {
    if let Some(w) = app.get_webview_window(QUICK_LABEL) {
        return Ok(w);
    }
    WebviewWindowBuilder::new(app, QUICK_LABEL, WebviewUrl::App("quick.html".into()))
        .title("Quick ask")
        .inner_size(QUICK_WIDTH, QUICK_HEIGHT)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .shadow(true)
        .visible(false)
        .focused(true)
        .build()
        .map_err(|e| format!("Couldn't open quick ask: {e}"))
}

/// Moves the window to the center of the work area of the monitor under the cursor.
fn position_on_cursor_monitor(app: &AppHandle, w: &WebviewWindow<Wry>) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(m) = monitor else {
        let _ = w.center();
        return;
    };
    let scale = m.scale_factor();
    let win = ((QUICK_WIDTH * scale).round() as u32, (QUICK_HEIGHT * scale).round() as u32);
    let area = m.work_area();
    let (x, y) = center_in((area.position.x, area.position.y), (area.size.width, area.size.height), win);
    let _ = w.set_position(PhysicalPosition::new(x, y));
}

pub fn show(app: &AppHandle) -> Result<(), String> {
    let w = ensure_window(app)?;
    position_on_cursor_monitor(app, &w);
    mark_shown();
    w.show().map_err(|e| e.to_string())?;
    let _ = w.unminimize();
    let _ = w.set_focus();
    Ok(())
}

pub fn hide(app: &AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(QUICK_LABEL) {
        w.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// `desktop_toggle_quick`: `None` toggles, `Some(true)` shows, `Some(false)` hides. Blocking (window
/// creation waits for the main thread): call from a blocking worker.
pub fn toggle(app: &AppHandle, show_it: Option<bool>) -> Result<(), String> {
    let visible = app
        .get_webview_window(QUICK_LABEL)
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);
    match show_it.unwrap_or(!visible) {
        true => show(app),
        false => hide(app),
    }
}

/// Window-event hook: hide on blur (outside the grace period).
pub fn on_blur(window: &tauri::Window) {
    if should_hide_on_blur(since_shown()) {
        let _ = window.hide();
    }
}

/* ───────────────────────── global hotkey */

fn on_hotkey(app: &AppHandle, _shortcut: &Shortcut, event: ShortcutEvent) {
    if event.state != ShortcutState::Pressed {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(e) = toggle(&app, None) {
            eprintln!("RouterChat: quick ask hotkey failed: {e}");
        }
    });
}

/// `desktop_set_quick_hotkey`: unregisters the previous accelerator and registers the new one (`None` or
/// empty = off). Blocking (the plugin round-trips to the main thread): call from a blocking worker.
pub fn set_hotkey(app: &AppHandle, accelerator: Option<String>) -> Result<(), String> {
    let wanted = match accelerator.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(a) => Some(normalize_accelerator(a)?),
    };
    let gs = app
        .try_state::<GlobalShortcut<Wry>>()
        .ok_or_else(|| "Global shortcuts are not available in this build".to_string())?;
    let mut current = CURRENT_HOTKEY.lock().unwrap_or_else(|p| p.into_inner());
    if *current == wanted && wanted.as_deref().is_none_or(|w| gs.is_registered(w)) {
        return Ok(());
    }
    if let Some(old) = current.take() {
        if gs.is_registered(old.as_str()) {
            gs.unregister(old.as_str()).map_err(|e| format!("Couldn't remove the previous shortcut: {e}"))?;
        }
    }
    if let Some(new) = wanted {
        gs.on_shortcut(new.as_str(), on_hotkey).map_err(|e| hotkey_error_text(&e.to_string()))?;
        *current = Some(new);
    }
    Ok(())
}
