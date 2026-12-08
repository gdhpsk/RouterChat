//! System tray (SPEC §2.16): left-click shows the main window; menu New chat · Quick ask · Show RouterChat ·
//! Remote control: On/Off · Quit. Menu actions are forwarded to the main webview as `tray:action`.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Wry};

pub const TRAY_ID: &str = "main";
const TRAY_PNG: &[u8] = include_bytes!("../../icons/tray.png");

static REMOTE_ENABLED: AtomicBool = AtomicBool::new(false);
static ATTENTION_COUNT: AtomicU32 = AtomicU32::new(0);
static REMOTE_ITEM: Mutex<Option<MenuItem<Wry>>> = Mutex::new(None);

/// Tray menu entries, in menu order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    NewChat,
    QuickAsk,
    Show,
    RemoteToggle,
    Quit,
}

impl TrayAction {
    pub const ALL: [TrayAction; 5] = [Self::NewChat, Self::QuickAsk, Self::Show, Self::RemoteToggle, Self::Quit];

    /// Menu item id.
    pub fn id(self) -> &'static str {
        match self {
            Self::NewChat => "new-chat",
            Self::QuickAsk => "quick-ask",
            Self::Show => "show",
            Self::RemoteToggle => "remote-toggle",
            Self::Quit => "quit",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|a| a.id() == id)
    }

    /// `tray:action` payload value (§3.9). Quit is a request: JS flushes, then calls `desktop_quit`.
    pub fn event_action(self) -> &'static str {
        match self {
            Self::Quit => "quit-requested",
            other => other.id(),
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::NewChat => "New chat",
            Self::QuickAsk => "Quick ask",
            Self::Show => "Show RouterChat",
            Self::RemoteToggle => remote_label(REMOTE_ENABLED.load(Ordering::Relaxed)),
            Self::Quit => "Quit",
        }
    }
}

pub fn remote_label(enabled: bool) -> &'static str {
    if enabled {
        "Remote control: On"
    } else {
        "Remote control: Off"
    }
}

/// Tray tooltip for a number of pending approvals.
pub fn tooltip_text(attention: u32) -> String {
    match attention {
        0 => "RouterChat".to_string(),
        1 => "RouterChat · 1 approval waiting".to_string(),
        n => format!("RouterChat · {n} approvals waiting"),
    }
}

/// Builds the tray. `on_action` handles menu clicks (mod.rs routes them).
pub fn build(app: &tauri::App, on_action: fn(&AppHandle, TrayAction)) -> tauri::Result<()> {
    let item = |a: TrayAction| MenuItem::with_id(app, a.id(), a.label(), true, None::<&str>);
    let new_chat = item(TrayAction::NewChat)?;
    let quick = item(TrayAction::QuickAsk)?;
    let show = item(TrayAction::Show)?;
    let remote = item(TrayAction::RemoteToggle)?;
    let quit = item(TrayAction::Quit)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&new_chat, &quick, &show, &sep1, &remote, &sep2, &quit])?;

    *REMOTE_ITEM.lock().unwrap_or_else(|p| p.into_inner()) = Some(remote);

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(Image::from_bytes(TRAY_PNG)?)
        .tooltip(tooltip_text(ATTENTION_COUNT.load(Ordering::Relaxed)))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| {
            if let Some(action) = TrayAction::from_id(event.id().as_ref()) {
                on_action(app, action);
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                super::show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// In-memory remote flag (the label used when the tray is built or updated).
pub fn set_remote_flag(enabled: bool) {
    REMOTE_ENABLED.store(enabled, Ordering::Relaxed);
}

/// `desktop_set_tray_state`: flag + menu label (dispatched to the main thread, never blocks).
pub fn set_remote_state(app: &AppHandle, enabled: bool) {
    set_remote_flag(enabled);
    let item = REMOTE_ITEM.lock().unwrap_or_else(|p| p.into_inner()).clone();
    if let Some(item) = item {
        let _ = app.run_on_main_thread(move || {
            let _ = item.set_text(remote_label(enabled));
        });
    }
}

pub fn remote_enabled() -> bool {
    REMOTE_ENABLED.load(Ordering::Relaxed)
}

/// Updates the tooltip with the number of pending approvals.
pub fn set_attention(app: &AppHandle, count: u32) {
    ATTENTION_COUNT.store(count, Ordering::Relaxed);
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip_text(count)));
    }
}
