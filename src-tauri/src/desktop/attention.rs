//! Windows notifications and taskbar attention (SPEC §2.16).

use tauri::image::Image;
use tauri::{AppHandle, Manager, UserAttentionType, Wry};

const ATTENTION_PNG: &[u8] = include_bytes!("../../icons/attention.png");

/// Toasts truncate long text anyway; keep payloads small.
pub const MAX_TITLE: usize = 120;
pub const MAX_BODY: usize = 300;

/// Truncates to `max` characters (not bytes), adding an ellipsis, and flattens line breaks for the title.
pub fn clip(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out = out.trim_end().to_string();
    out.push('…');
    out
}

pub fn notify(app: &AppHandle, title: &str, body: &str) -> Result<(), String> {
    let n = app
        .try_state::<tauri_plugin_notification::Notification<Wry>>()
        .ok_or_else(|| "Notifications are not available in this build".to_string())?;
    let title = clip(&title.replace(['\r', '\n'], " "), MAX_TITLE);
    let body = clip(body, MAX_BODY);
    let mut b = n.builder().title(title);
    if !body.is_empty() {
        b = b.body(body);
    }
    b.show().map_err(|e| format!("Couldn't show the notification: {e}"))
}

/// Overlay dot on the taskbar button while `count > 0`, tray tooltip, and an informational flash.
pub fn set_attention(app: &AppHandle, count: u32, flash: bool) -> Result<(), String> {
    super::tray::set_attention(app, count);
    let Some(w) = app.get_webview_window("main") else {
        return Ok(());
    };
    if count > 0 {
        let img = Image::from_bytes(ATTENTION_PNG).map_err(|e| e.to_string())?;
        w.set_overlay_icon(Some(img)).map_err(|e| e.to_string())?;
        if flash {
            let _ = w.request_user_attention(Some(UserAttentionType::Informational));
        }
    } else {
        w.set_overlay_icon(None).map_err(|e| e.to_string())?;
        let _ = w.request_user_attention(None);
    }
    Ok(())
}
