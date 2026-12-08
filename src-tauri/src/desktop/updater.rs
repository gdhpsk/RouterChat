//! Updater (tauri-plugin-updater). JS decides when to check (startup when `settings.desktop.checkUpdates`,
//! and the "Check for updates" command); installing always follows the JS flush (SPEC §3.12).

use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const NOT_CONFIGURED: &str = "Updates are not configured for this build";

/// SPEC §4.8
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub date: Option<String>,
}

/// The update found by the last successful check (installed by `desktop_install_update`).
static PENDING: Mutex<Option<Update>> = Mutex::new(None);

fn is_placeholder(s: &str) -> bool {
    let t = s.trim();
    t.is_empty() || t.to_ascii_uppercase().contains("REPLACE")
}

/// Checks `plugins.updater` from tauri.conf.json: a real public key and at least one real endpoint.
pub fn check_configured(updater_config: Option<&serde_json::Value>) -> Result<(), String> {
    let cfg = updater_config.ok_or_else(|| NOT_CONFIGURED.to_string())?;
    let pubkey = cfg.get("pubkey").and_then(|v| v.as_str()).unwrap_or("");
    if is_placeholder(pubkey) {
        return Err(NOT_CONFIGURED.into());
    }
    let endpoints: Vec<&str> = cfg
        .get("endpoints")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|e| e.as_str()).collect())
        .unwrap_or_default();
    if endpoints.is_empty() || endpoints.iter().any(|e| is_placeholder(e)) {
        return Err(NOT_CONFIGURED.into());
    }
    Ok(())
}

pub fn info_of(update: &Update) -> UpdateInfo {
    UpdateInfo {
        version: update.version.clone(),
        current_version: update.current_version.clone(),
        notes: update.body.clone().filter(|b| !b.trim().is_empty()),
        date: update.raw_json.get("pub_date").and_then(|v| v.as_str()).map(str::to_string),
    }
}

fn updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    check_configured(app.config().plugins.0.get("updater"))?;
    // `updater()` panics when the plugin isn't registered; report that as "not configured" instead
    let app2 = app.clone();
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || app2.updater())) {
        Ok(Ok(u)) => Ok(u),
        Ok(Err(e)) => Err(format!("Couldn't start the updater: {e}")),
        Err(_) => Err(NOT_CONFIGURED.into()),
    }
}

fn friendly(e: tauri_plugin_updater::Error) -> String {
    let text = e.to_string();
    let lower = text.to_ascii_lowercase();
    if lower.contains("dns") || lower.contains("connect") || lower.contains("timed out") || lower.contains("network") {
        format!("Couldn't reach the update server: {text}")
    } else {
        format!("Update check failed: {text}")
    }
}

/// `desktop_check_update`: `Ok(None)` when up to date. Emits `update:available` when one is found.
pub async fn check(app: &AppHandle) -> Result<Option<UpdateInfo>, String> {
    let u = updater(app)?;
    let found = u.check().await.map_err(friendly)?;
    let info = found.as_ref().map(info_of);
    *PENDING.lock().unwrap_or_else(|p| p.into_inner()) = found;
    if let Some(i) = &info {
        let _ = app.emit_to("main", "update:available", i.clone());
    }
    Ok(info)
}

/// `desktop_install_update`: download, verify, install, restart. On Windows the installer exits the
/// process as soon as it starts.
pub async fn install(app: &AppHandle) -> Result<(), String> {
    let pending = PENDING.lock().unwrap_or_else(|p| p.into_inner()).take();
    let update = match pending {
        Some(u) => u,
        None => updater(app)?
            .check()
            .await
            .map_err(friendly)?
            .ok_or_else(|| "RouterChat is up to date".to_string())?,
    };
    if let Err(e) = update.download_and_install(|_, _| {}, || {}).await {
        // keep it so "Restart to update" can be retried without another check
        *PENDING.lock().unwrap_or_else(|p| p.into_inner()) = Some(update);
        return Err(format!("Couldn't install the update: {e}"));
    }
    app.restart()
}
