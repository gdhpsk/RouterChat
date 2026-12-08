//! Provider API keys: Windows Credential Manager (via `keyring` 3.6.3) with origin binding.
//!
//! - Service `dev.routerchat.desktop`, user/target `provider:<id>` (Windows target name
//!   `provider:<id>.dev.routerchat.desktop`), secret = JSON `{"v":1,"origin":"https://…","key":"…"}`.
//! - An in-memory `RwLock` cache is filled on first use; every store call runs in
//!   `spawn_blocking` and is serialised by a mutex (the Windows store does not serialise
//!   concurrent calls).
//! - Plaintext fallback `secrets.json` in the app config dir, used **only** when the keyring call
//!   fails and only after [`init`] has been called. Keys held there report `backend: "file"`.
//! - Keys are injected by [`auth_header`] only when the request origin equals the stored origin.
//!   Moving a key to a new origin ([`secret_rebind`]) always passes a native confirm dialog.
//! - Nothing here logs keys, headers or bodies.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, RwLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{AuthSpec, AuthStyle};

pub const SERVICE: &str = "dev.routerchat.desktop";
const FILE_NAME: &str = "secrets.json";
/// Credential Manager blobs are limited to 2560 bytes (stored as UTF-16 by keyring), so keep
/// the JSON payload comfortably below 1280 characters.
const MAX_KEY_LEN: usize = 1000;

pub type ConfirmHook = Box<dyn Fn(&str, &str) -> bool + Send + Sync>;

/// Decision hook for `secret_rebind` (provider id, new origin) → allow. When unset, the native
/// dialog is shown. Tests install a hook; production never does.
pub static CONFIRM: OnceLock<ConfirmHook> = OnceLock::new();

/// Installs the rebind decision hook (first call wins). Returns false if one was already set.
#[allow(dead_code)]
pub fn set_confirm_hook(hook: ConfirmHook) -> bool {
    CONFIRM.set(hook).is_ok()
}

static CONFIG_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Enables the plaintext fallback file in `config_dir` (P99 calls this in `setup` with
/// `app.path().app_config_dir()`). Until called, a failing keyring is reported as an error.
/// Does no I/O.
#[allow(dead_code)]
pub fn init(config_dir: PathBuf) {
    let _ = CONFIG_DIR.set(config_dir);
}

// ───────────────────────── backing store abstraction

/// Minimal credential store. Production uses Windows Credential Manager; tests install an
/// in-memory store.
pub trait SecretStore: Send + Sync {
    /// `Ok(None)` when no entry exists.
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn set(&self, account: &str, value: &str) -> Result<(), String>;
    /// `Ok(())` when the entry did not exist.
    fn delete(&self, account: &str) -> Result<(), String>;
}

struct KeyringStore;

#[cfg(windows)]
impl SecretStore for KeyringStore {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        let entry = keyring::Entry::new(SERVICE, account).map_err(|e| e.to_string())?;
        match entry.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    fn set(&self, account: &str, value: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(SERVICE, account).map_err(|e| e.to_string())?;
        entry.set_password(value).map_err(|e| e.to_string())
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(SERVICE, account).map_err(|e| e.to_string())?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(not(windows))]
impl SecretStore for KeyringStore {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Err("No credential store is available on this platform".into())
    }
    fn set(&self, _account: &str, _value: &str) -> Result<(), String> {
        Err("No credential store is available on this platform".into())
    }
    fn delete(&self, _account: &str) -> Result<(), String> {
        Err("No credential store is available on this platform".into())
    }
}

static STORE: OnceLock<Box<dyn SecretStore>> = OnceLock::new();

fn store() -> &'static dyn SecretStore {
    STORE.get_or_init(|| Box::new(KeyringStore)).as_ref()
}

/// Replaces the backing store (tests only; must run before the first secrets call).
#[cfg(test)]
pub(crate) fn install_store(s: Box<dyn SecretStore>) -> bool {
    STORE.set(s).is_ok()
}

/// Serialises store + fallback-file operations.
static OP_LOCK: Mutex<()> = Mutex::new(());
/// Set when the last keyring operation failed; used to report the backend of absent keys.
static KEYRING_FAILED: AtomicBool = AtomicBool::new(false);

// ───────────────────────── cache

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Backend {
    CredentialManager,
    File,
}

impl Backend {
    pub fn as_str(self) -> &'static str {
        match self {
            Backend::CredentialManager => "credential-manager",
            Backend::File => "file",
        }
    }
}

#[derive(Clone)]
pub(crate) struct Stored {
    pub origin: String,
    pub key: String,
    pub backend: Backend,
}

fn cache() -> &'static RwLock<HashMap<String, Option<Stored>>> {
    static C: OnceLock<RwLock<HashMap<String, Option<Stored>>>> = OnceLock::new();
    C.get_or_init(|| RwLock::new(HashMap::new()))
}

fn cache_get(id: &str) -> Option<Option<Stored>> {
    cache().read().unwrap_or_else(|e| e.into_inner()).get(id).cloned()
}

fn cache_put(id: &str, v: Option<Stored>) {
    cache().write().unwrap_or_else(|e| e.into_inner()).insert(id.to_string(), v);
}

fn cache_forget(id: &str) {
    cache().write().unwrap_or_else(|e| e.into_inner()).remove(id);
}

// ───────────────────────── public types

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecretStatus {
    pub provider_id: String,
    pub present: bool,
    /// last 4 characters of the key (keys of 8+ characters only)
    pub hint: Option<String>,
    pub origin: Option<String>,
    /// "credential-manager" | "file"
    pub backend: &'static str,
}

// ───────────────────────── validation helpers

pub fn validate_provider_id(id: &str) -> Result<(), String> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'));
    if ok {
        Ok(())
    } else {
        Err(format!("Invalid provider id '{}'", id.chars().take(64).collect::<String>()))
    }
}

/// Normalises an origin or URL to `scheme://host[:port]` (lower-case host, IDN as punycode,
/// default port omitted, path/query/trailing slash dropped). Only http/https.
pub fn normalize_origin(s: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(s.trim()).map_err(|e| format!("Invalid address '{}': {e}", s.trim()))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!("Only http and https addresses are supported (got '{}')", url.scheme()));
    }
    if url.host_str().map(|h| h.is_empty()).unwrap_or(true) {
        return Err(format!("Address '{}' has no host", s.trim()));
    }
    Ok(url_origin(&url))
}

/// Origin of a parsed URL in ASCII serialisation (`https://xn--bcher-kva.example:8443`).
pub fn url_origin(url: &reqwest::Url) -> String {
    url.origin().ascii_serialization()
}

fn hint_of(key: &str) -> Option<String> {
    let n = key.chars().count();
    if n >= 8 {
        Some(key.chars().skip(n - 4).collect())
    } else {
        None
    }
}

fn account(id: &str) -> String {
    format!("provider:{id}")
}

fn absent_backend() -> &'static str {
    if KEYRING_FAILED.load(Ordering::SeqCst) && CONFIG_DIR.get().is_some() {
        Backend::File.as_str()
    } else {
        Backend::CredentialManager.as_str()
    }
}

pub(crate) fn status_of(id: &str, s: Option<&Stored>) -> SecretStatus {
    match s {
        Some(s) => SecretStatus {
            provider_id: id.to_string(),
            present: true,
            hint: hint_of(&s.key),
            origin: Some(s.origin.clone()),
            backend: s.backend.as_str(),
        },
        None => SecretStatus { provider_id: id.to_string(), present: false, hint: None, origin: None, backend: absent_backend() },
    }
}

// ───────────────────────── keyring payload and fallback file

#[derive(Deserialize)]
struct Payload {
    #[allow(dead_code)]
    v: Option<u32>,
    origin: String,
    key: String,
}

fn parse_payload(s: &str) -> Option<(String, String)> {
    let p: Payload = serde_json::from_str(s).ok()?;
    let origin = normalize_origin(&p.origin).ok()?;
    if p.key.is_empty() {
        return None;
    }
    Some((origin, p.key))
}

#[derive(Serialize, Deserialize, Default)]
struct FileData {
    #[serde(default)]
    v: u32,
    #[serde(default)]
    secrets: HashMap<String, FileEntry>,
}

#[derive(Serialize, Deserialize, Clone)]
struct FileEntry {
    origin: String,
    key: String,
}

fn file_path() -> Option<PathBuf> {
    CONFIG_DIR.get().map(|d| d.join(FILE_NAME))
}

fn file_read() -> Result<FileData, String> {
    let Some(p) = file_path() else { return Ok(FileData::default()) };
    match std::fs::read_to_string(&p) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("{} is damaged: {e}", p.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(FileData::default()),
        Err(e) => Err(format!("Could not read {}: {e}", p.display())),
    }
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

fn file_write(data: &FileData) -> Result<(), String> {
    let Some(p) = file_path() else { return Err("The fallback key file is not available".into()) };
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    }
    let text = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("Could not write {}: {e}", tmp.display()))?;
    rename_with_retry(&tmp, &p).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Could not write {}: {e}", p.display())
    })
}

fn file_get(id: &str) -> Result<Option<Stored>, String> {
    if file_path().is_none() {
        return Ok(None);
    }
    let data = file_read()?;
    Ok(data.secrets.get(id).and_then(|e| {
        let origin = normalize_origin(&e.origin).ok()?;
        (!e.key.is_empty()).then(|| Stored { origin, key: e.key.clone(), backend: Backend::File })
    }))
}

fn file_put(id: &str, origin: &str, key: &str) -> Result<(), String> {
    let mut data = file_read().unwrap_or_default();
    data.v = 1;
    data.secrets.insert(id.to_string(), FileEntry { origin: origin.to_string(), key: key.to_string() });
    file_write(&data)
}

fn file_remove(id: &str) -> Result<(), String> {
    let Some(p) = file_path() else { return Ok(()) };
    if !p.exists() {
        return Ok(());
    }
    let mut data = file_read()?;
    if data.secrets.remove(id).is_none() {
        return Ok(());
    }
    if data.secrets.is_empty() {
        return std::fs::remove_file(&p).map_err(|e| format!("Could not remove {}: {e}", p.display()));
    }
    file_write(&data)
}

// ───────────────────────── blocking operations (call inside spawn_blocking)

/// Loads a provider's key (cache first). `Err` only when the keyring failed and the fallback
/// file has no entry (the key may exist but cannot be read right now; not cached).
pub(crate) fn load_blocking(id: &str) -> Result<Option<Stored>, String> {
    if let Some(c) = cache_get(id) {
        return Ok(c);
    }
    let _g = OP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(c) = cache_get(id) {
        return Ok(c);
    }
    let res = match store().get(&account(id)) {
        Ok(Some(payload)) => {
            KEYRING_FAILED.store(false, Ordering::SeqCst);
            match parse_payload(&payload) {
                Some((origin, key)) => Some(Stored { origin, key, backend: Backend::CredentialManager }),
                None => file_get(id).unwrap_or(None),
            }
        }
        Ok(None) => {
            KEYRING_FAILED.store(false, Ordering::SeqCst);
            file_get(id).unwrap_or(None)
        }
        Err(e) => {
            KEYRING_FAILED.store(true, Ordering::SeqCst);
            match file_get(id) {
                Ok(Some(s)) => Some(s),
                _ => return Err(format!("Windows Credential Manager is unavailable: {e}")),
            }
        }
    };
    cache_put(id, res.clone());
    Ok(res)
}

pub(crate) fn set_blocking(id: &str, origin: &str, key: &str) -> Result<Stored, String> {
    let _g = OP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let payload = json!({ "v": 1, "origin": origin, "key": key }).to_string();
    let stored = match store().set(&account(id), &payload) {
        Ok(()) => {
            KEYRING_FAILED.store(false, Ordering::SeqCst);
            // never leave a plaintext copy behind once the protected store works
            let _ = file_remove(id);
            Stored { origin: origin.to_string(), key: key.to_string(), backend: Backend::CredentialManager }
        }
        Err(e) => {
            KEYRING_FAILED.store(true, Ordering::SeqCst);
            if file_path().is_none() {
                cache_forget(id);
                return Err(format!("Could not save the key in Windows Credential Manager: {e}"));
            }
            // a stale protected entry would shadow the new one on the next load
            let _ = store().delete(&account(id));
            file_put(id, origin, key).map_err(|fe| format!("Could not save the key in Windows Credential Manager ({e}) or in the fallback file ({fe})"))?;
            Stored { origin: origin.to_string(), key: key.to_string(), backend: Backend::File }
        }
    };
    cache_put(id, Some(stored.clone()));
    Ok(stored)
}

pub(crate) fn delete_blocking(id: &str) -> Result<(), String> {
    let _g = OP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let was_file = matches!(cache_get(id), Some(Some(ref s)) if s.backend == Backend::File);
    let kr = store().delete(&account(id));
    let fr = file_remove(id);
    match (&kr, &fr) {
        (Ok(()), Ok(())) => {
            KEYRING_FAILED.store(false, Ordering::SeqCst);
            cache_put(id, None);
            Ok(())
        }
        // the key lived only in the fallback file (keyring broken) and that copy is gone
        (Err(_), Ok(())) if was_file => {
            KEYRING_FAILED.store(true, Ordering::SeqCst);
            cache_put(id, None);
            Ok(())
        }
        _ => {
            if kr.is_err() {
                KEYRING_FAILED.store(true, Ordering::SeqCst);
            }
            cache_forget(id);
            Err([kr.err(), fr.err()].into_iter().flatten().collect::<Vec<_>>().join("; "))
        }
    }
}

/// Rebinds a stored key to `origin` (already normalised). Same origin → no confirmation.
/// Otherwise `confirm(provider_id, origin)` must return true, else `Err("cancelled")`.
pub(crate) fn rebind_blocking(id: &str, origin: &str, confirm: &dyn Fn(&str, &str) -> bool) -> Result<Stored, String> {
    let current = load_blocking(id)?.ok_or_else(|| format!("No API key is stored for {id}"))?;
    if current.origin == origin {
        return Ok(current);
    }
    if !confirm(id, origin) {
        return Err("cancelled".into());
    }
    set_blocking(id, origin, &current.key)
}

// ───────────────────────── auth injection (used by net)

/// Header names that carry credentials; user-supplied copies are stripped when `auth` is set,
/// and all of them are dropped on cross-origin redirects.
pub const AUTH_HEADER_NAMES: &[&str] = &["authorization", "proxy-authorization", "x-api-key", "x-goog-api-key", "api-key", "cookie"];

/// The header the key goes into for this auth style (lower-case), if any.
pub fn auth_header_name(auth: &AuthSpec) -> Option<String> {
    match &auth.style {
        AuthStyle::Bearer => Some("authorization".into()),
        AuthStyle::Header { name } => Some(name.trim().to_ascii_lowercase()),
        AuthStyle::None => None,
    }
}

/// `Some((header_name, value))` when a key exists for `auth.provider_id` **and** the URL's origin
/// equals the stored origin; `Ok(None)` for `AuthStyle::None` or when no key is stored;
/// `Err` on an origin mismatch. Reads the cache only (see [`load_blocking`] / [`ensure_loaded`]).
pub fn auth_header(auth: &AuthSpec, url: &reqwest::Url) -> Result<Option<(String, String)>, String> {
    let Some(name) = auth_header_name(auth) else { return Ok(None) };
    let Some(Some(stored)) = cache_get(&auth.provider_id) else { return Ok(None) };
    let origin = url_origin(url);
    if origin != stored.origin {
        return Err(format!(
            "The {} key is bound to {} and was not sent to {}. Confirm the new address in Settings ▸ Providers to move it.",
            auth.provider_id, stored.origin, origin
        ));
    }
    let value = match &auth.style {
        AuthStyle::Bearer => format!("Bearer {}", stored.key),
        _ => stored.key.clone(),
    };
    Ok(Some((name, value)))
}

/// Makes sure the provider's key is in the cache (keyring read in `spawn_blocking`).
pub async fn ensure_loaded(provider_id: &str) -> Result<(), String> {
    if cache_get(provider_id).is_some() {
        return Ok(());
    }
    let id = provider_id.to_string();
    tokio::task::spawn_blocking(move || load_blocking(&id).map(|_| ())).await.map_err(|e| format!("Key lookup failed: {e}"))?
}

fn join_err(e: tokio::task::JoinError) -> String {
    format!("Key store task failed: {e}")
}

fn validate_key(key: &str) -> Result<String, String> {
    let k = key.trim();
    if k.is_empty() {
        return Err("The key is empty".into());
    }
    if k.chars().count() > MAX_KEY_LEN {
        return Err(format!("The key is longer than {MAX_KEY_LEN} characters"));
    }
    if k.chars().any(|c| c.is_control()) {
        return Err("The key contains control characters".into());
    }
    Ok(k.to_string())
}

// ───────────────────────── async API shared by commands and tests

pub async fn set(provider_id: String, origin: String, key: String) -> Result<SecretStatus, String> {
    validate_provider_id(&provider_id)?;
    let origin = normalize_origin(&origin)?;
    let key = validate_key(&key)?;
    tokio::task::spawn_blocking(move || set_blocking(&provider_id, &origin, &key).map(|s| status_of(&provider_id, Some(&s))))
        .await
        .map_err(join_err)?
}

pub async fn delete(provider_id: String) -> Result<(), String> {
    validate_provider_id(&provider_id)?;
    tokio::task::spawn_blocking(move || delete_blocking(&provider_id)).await.map_err(join_err)?
}

pub async fn status(provider_ids: Vec<String>) -> Result<Vec<SecretStatus>, String> {
    for id in &provider_ids {
        validate_provider_id(id)?;
    }
    tokio::task::spawn_blocking(move || {
        provider_ids
            .iter()
            .map(|id| match load_blocking(id) {
                Ok(s) => status_of(id, s.as_ref()),
                Err(_) => SecretStatus { provider_id: id.clone(), present: false, hint: None, origin: None, backend: absent_backend() },
            })
            .collect()
    })
    .await
    .map_err(join_err)
}

/// Rebind; the decision is taken by [`CONFIRM`] if installed, else by `fallback(provider, origin)`.
/// Same origin → no decision needed.
pub async fn rebind_with<F>(provider_id: String, origin: String, fallback: F) -> Result<SecretStatus, String>
where
    F: Fn(&str, &str) -> bool + Send + 'static,
{
    validate_provider_id(&provider_id)?;
    let origin = normalize_origin(&origin)?;
    tokio::task::spawn_blocking(move || {
        let confirm = |p: &str, o: &str| -> bool {
            match CONFIRM.get() {
                Some(hook) => hook(p, o),
                None => fallback(p, o),
            }
        };
        rebind_blocking(&provider_id, &origin, &confirm).map(|s| status_of(&provider_id, Some(&s)))
    })
    .await
    .map_err(join_err)?
}

/// Rebind without a UI: allowed only through [`CONFIRM`] (or when the origin is unchanged).
#[allow(dead_code)]
pub async fn rebind(provider_id: String, origin: String) -> Result<SecretStatus, String> {
    rebind_with(provider_id, origin, |_, _| false).await
}

/// Blocking native confirm. Must not run on the main thread (we are inside `spawn_blocking`).
/// If the main window is hidden (tray) or minimised it is shown first so the dialog is visible.
/// Only reachable from the `secret_rebind` command, so test executables (which have no
/// comctl32 v6 manifest for `TaskDialogIndirect`) never link it.
fn native_confirm(app: &tauri::AppHandle, provider: &str, origin: &str) -> bool {
    use tauri::Manager;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let mut builder = app
        .dialog()
        .message(format!(
            "Send your {provider} key to {origin}?\n\nOnly continue if you changed this provider's address yourself. \
             The key will no longer be sent to its previous address."
        ))
        .title("Move API key")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Move key".into(), "Cancel".into()));
    if let Some(w) = app.get_webview_window("main") {
        if !w.is_visible().unwrap_or(true) {
            let _ = w.show();
        }
        if w.is_minimized().unwrap_or(false) {
            let _ = w.unminimize();
        }
        let _ = w.set_focus();
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            builder = builder.parent(&w);
        }
    }
    builder.blocking_show()
}

// ───────────────────────── commands

#[tauri::command]
pub async fn secret_set(provider_id: String, origin: String, key: String) -> Result<SecretStatus, String> {
    set(provider_id, origin, key).await
}

#[tauri::command]
pub async fn secret_delete(provider_id: String) -> Result<(), String> {
    delete(provider_id).await
}

#[tauri::command]
pub async fn secret_status(provider_ids: Vec<String>) -> Result<Vec<SecretStatus>, String> {
    status(provider_ids).await
}

/// Moves a key to a new origin after a native confirm ("Send your {provider} key to {origin}?").
/// Declining returns `Err("cancelled")`. No dialog when the origin is unchanged.
#[tauri::command]
pub async fn secret_rebind(app: tauri::AppHandle, provider_id: String, origin: String) -> Result<SecretStatus, String> {
    rebind_with(provider_id, origin, move |p, o| native_confirm(&app, p, o)).await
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
    fn rename_with_retry_renames_file() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("secrets.json.tmp");
        let dst = dir.path().join("secrets.json");
        std::fs::write(&src, b"{}").unwrap();
        rename_with_retry(&src, &dst).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"{}");
    }
}
