//! Remote control: an embedded LAN server (axum + WebSocket) that relays an authenticated phone
//! or browser to the desktop webview (the single source of truth), plus the phone web client.
//!
//! Design: docs/design/remote-control.md §2–§4, §6, §8, §9 with the spec deltas (SPEC.md §3.7,
//! §3.8, §3.9, §4.9). This module tree is self-contained (no `crate::` paths).
//!
//! Public surface for the app: [`init`], [`shutdown_blocking`] and the `remote_*` Tauri commands.

pub mod auth;
pub mod http;
pub mod hub;
pub mod netif;
#[doc(hidden)]
pub mod testing;
pub mod ws;

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{Emitter, Manager};
use tokio::sync::oneshot;

use auth::Shared;
use hub::{Bridge, BridgeRequest, ByeReason, Hub, HubOptions, Notice, RemoteError};

pub use hub::RemoteError as RemoteErrorDto;

// ---------------------------------------------------------------------------------------------
// Public types (remote-control.md §4.2; camelCase on the wire)
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteConfig {
    /// IPs to listen on, e.g. ["192.168.0.194", "127.0.0.1"]. "0.0.0.0" only for "All interfaces".
    pub bind: Vec<String>,
    /// default 47823; if busy, port+1..=port+10 are tried and the actual port is reported
    pub port: u16,
    pub require_confirm: bool,
    pub allow_always: bool,
    pub allow_escalation: bool,
    pub read_only_can_stop: bool,
    pub keep_awake: bool,
    pub extra_hosts: Vec<String>,
    pub behind_proxy: bool,
    /// sliding idle expiry of paired devices (default 7)
    pub idle_expiry_days: u32,
    pub max_devices: usize,
}

impl Default for RemoteConfig {
    fn default() -> Self {
        Self {
            bind: vec!["127.0.0.1".into()],
            port: 47823,
            require_confirm: true,
            allow_always: false,
            allow_escalation: false,
            read_only_can_stop: true,
            keep_awake: true,
            extra_hosts: Vec::new(),
            behind_proxy: false,
            idle_expiry_days: 7,
            max_devices: 10,
        }
    }
}

#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub running: bool,
    pub listening: Vec<String>,
    pub urls: Vec<RemoteUrl>,
    pub clients: Vec<ClientInfo>,
    pub bridge_ready: bool,
    pub pairing_open_until: Option<u64>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUrl {
    pub label: String,
    pub url: String,
    pub kind: IfaceKind,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientInfo {
    pub conn_id: u64,
    pub device_id: String,
    pub device_name: String,
    pub ip: String,
    pub since: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub user_agent: String,
    pub created_at: u64,
    pub last_seen_at: u64,
    pub last_ip: String,
    pub read_only: bool,
    pub trust_any_ip: bool,
    pub online: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub url: String,
    pub code: String,
    pub qr_svg: String,
    pub expires_at: u64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum IfaceKind {
    Lan,
    Tailscale,
    Virtual,
    Loopback,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetIface {
    pub name: String,
    pub ip: String,
    pub kind: IfaceKind,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub ts: u64,
    pub device: String,
    pub ip: String,
    pub action: String,
    pub detail: String,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// ---------------------------------------------------------------------------------------------
// Binding (shared by the app and the mock server)
// ---------------------------------------------------------------------------------------------

/// Parses and validates the bind list. Each IP must be loopback, unspecified ("All interfaces")
/// or present in `known` (current interface IPs).
pub fn parse_bind(bind: &[String], known: &[NetIface]) -> Result<Vec<IpAddr>, String> {
    let mut out: Vec<IpAddr> = Vec::new();
    for b in bind {
        let ip: IpAddr = b.trim().parse().map_err(|_| format!("\"{b}\" is not an IP address"))?;
        let ok = ip.is_loopback() || ip.is_unspecified() || known.iter().any(|k| k.ip.parse::<IpAddr>().ok() == Some(ip));
        if !ok {
            return Err(format!("{ip} is not an address of this PC (the network may have changed)"));
        }
        if !out.contains(&ip) {
            out.push(ip);
        }
    }
    if out.is_empty() {
        return Err("Choose at least one address to listen on".into());
    }
    // "All interfaces" covers everything else of the same family
    if out.iter().any(|i| i.is_unspecified()) {
        let v4_all = out.iter().any(|i| i.is_unspecified() && i.is_ipv4());
        let v6_all = out.iter().any(|i| i.is_unspecified() && i.is_ipv6());
        out.retain(|i| i.is_unspecified() || (i.is_ipv4() && !v4_all) || (i.is_ipv6() && !v6_all));
    }
    Ok(out)
}

/// Binds every address on the same port, trying `port..=port+10` (port 0 = any free port).
pub async fn bind_listeners(addrs: &[IpAddr], port: u16) -> Result<(Vec<tokio::net::TcpListener>, u16), String> {
    let candidates: Vec<u16> = if port == 0 { vec![0] } else { (port..=port.saturating_add(10)).collect() };
    let mut last_err = String::new();
    'ports: for p in candidates {
        let mut ls = Vec::new();
        let mut actual = p;
        for ip in addrs {
            match tokio::net::TcpListener::bind(SocketAddr::new(*ip, actual)).await {
                Ok(l) => {
                    if actual == 0 {
                        actual = l.local_addr().map(|a| a.port()).unwrap_or(0);
                    }
                    ls.push(l);
                }
                Err(e) => {
                    last_err = format!("{ip}:{actual}: {e}");
                    continue 'ports;
                }
            }
        }
        return Ok((ls, actual));
    }
    Err(if port == 0 {
        format!("Could not listen: {last_err}")
    } else {
        format!("Ports {}–{} are all in use ({last_err})", port, port.saturating_add(10))
    })
}

/// Candidate URLs to show in the pair dialog: LAN, Tailscale, virtual, extra hosts, loopback.
pub fn candidate_urls(cfg: &RemoteConfig, bound: &[IpAddr], port: u16, ifaces: &[NetIface]) -> Vec<RemoteUrl> {
    let mut out: Vec<RemoteUrl> = Vec::new();
    let all = bound.iter().any(|b| b.is_unspecified());
    let fmt = |ip: &str| if ip.contains(':') { format!("http://[{ip}]:{port}/") } else { format!("http://{ip}:{port}/") };
    for i in ifaces {
        let Ok(ip) = i.ip.parse::<IpAddr>() else { continue };
        let included = bound.contains(&ip) || (all && bound.iter().any(|b| b.is_unspecified() && b.is_ipv4() == ip.is_ipv4()));
        if !included || ip.is_loopback() {
            continue;
        }
        let label = match i.kind {
            IfaceKind::Tailscale => format!("Tailscale · {}", i.ip),
            IfaceKind::Virtual => format!("{} · {} (virtual adapter: phones can't reach this)", i.name, i.ip),
            _ => format!("{} · {}", i.name, i.ip),
        };
        out.push(RemoteUrl { label, url: fmt(&i.ip), kind: i.kind });
    }
    out.sort_by_key(|u| match u.kind {
        IfaceKind::Lan => 0,
        IfaceKind::Tailscale => 1,
        IfaceKind::Virtual => 2,
        IfaceKind::Loopback => 3,
    });
    for h in &cfg.extra_hosts {
        let h = h.trim().trim_end_matches('/');
        if h.is_empty() {
            continue;
        }
        let has_port = http::split_host_port(h).map(|(_, p)| p.is_some()).unwrap_or(false);
        let url = if cfg.behind_proxy {
            format!("https://{h}/")
        } else if has_port {
            format!("http://{h}/")
        } else {
            format!("http://{h}:{port}/")
        };
        let kind = if h.to_ascii_lowercase().contains(".ts.net") { IfaceKind::Tailscale } else { IfaceKind::Lan };
        out.push(RemoteUrl { label: h.to_string(), url, kind });
    }
    if bound.iter().any(|b| b.is_loopback() || b.is_unspecified()) {
        out.push(RemoteUrl { label: "This PC".into(), url: format!("http://127.0.0.1:{port}/"), kind: IfaceKind::Loopback });
    }
    out
}

// ---------------------------------------------------------------------------------------------
// Tauri bridge and global state
// ---------------------------------------------------------------------------------------------

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static SHARED: OnceLock<Arc<Shared>> = OnceLock::new();
static BRIDGE_READY: AtomicBool = AtomicBool::new(false);
static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);

type Pending = Mutex<HashMap<u64, oneshot::Sender<Result<Value, RemoteError>>>>;

fn pending() -> &'static Pending {
    static P: OnceLock<Pending> = OnceLock::new();
    P.get_or_init(|| Mutex::new(HashMap::new()))
}

struct Running {
    hub: Arc<Hub<TauriBridge>>,
    tasks: Vec<tauri::async_runtime::JoinHandle<()>>,
    listening: Vec<SocketAddr>,
    urls: Vec<RemoteUrl>,
}

fn running() -> &'static Mutex<Option<Running>> {
    static R: OnceLock<Mutex<Option<Running>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(None))
}

/// Serializes start/stop/restart.
fn lifecycle() -> &'static tokio::sync::Mutex<()> {
    static L: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    L.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn shared() -> Arc<Shared> {
    SHARED.get_or_init(|| Shared::new(None)).clone()
}

fn current_hub() -> Option<Arc<Hub<TauriBridge>>> {
    running().lock().unwrap().as_ref().map(|r| r.hub.clone())
}

fn set_error(e: Option<String>) {
    *LAST_ERROR.lock().unwrap() = e;
}

pub struct TauriBridge {
    app: tauri::AppHandle,
}

impl Bridge for TauriBridge {
    fn request(&self, req: BridgeRequest, timeout: Duration) -> impl std::future::Future<Output = Result<Value, RemoteError>> + Send {
        let app = self.app.clone();
        async move {
            let id = req.req_id;
            let (tx, rx) = oneshot::channel();
            pending().lock().unwrap().insert(id, tx);
            if app.emit_to("main", "remote:request", &req).is_err() {
                pending().lock().unwrap().remove(&id);
                return Err(RemoteError::desktop_unavailable());
            }
            match tokio::time::timeout(timeout, rx).await {
                Ok(Ok(r)) => r,
                Ok(Err(_)) => Err(RemoteError::desktop_unavailable()),
                Err(_) => {
                    pending().lock().unwrap().remove(&id);
                    Err(RemoteError::timeout())
                }
            }
        }
    }

    fn notify(&self, n: Notice) {
        let app = &self.app;
        let r = match n {
            Notice::Subscriptions { conv_ids, clients } => {
                app.emit_to("main", "remote:subscriptions", json!({ "convIds": conv_ids, "clients": clients }))
            }
            Notice::Status => {
                // computed off the caller's stack so no hub lock is held while reading status
                tauri::async_runtime::spawn(async { emit_status() });
                Ok(())
            }
            Notice::PairRequest(p) => app.emit_to("main", "remote:pair-request", p),
            Notice::Audit(e) => app.emit_to("main", "remote:audit", e),
            Notice::ReconnectRequest(r) => app.emit_to("main", "remote:reconnect-request", r),
        };
        if let Err(e) = r {
            eprintln!("[remote] emit failed: {e}");
        }
    }

    fn ready(&self) -> bool {
        BRIDGE_READY.load(Ordering::SeqCst)
    }
}

fn status() -> RemoteStatus {
    let r = running().lock().unwrap();
    let error = LAST_ERROR.lock().unwrap().clone();
    match r.as_ref() {
        Some(run) => RemoteStatus {
            running: true,
            listening: run.listening.iter().map(|a| a.to_string()).collect(),
            urls: run.urls.clone(),
            clients: run.hub.client_infos(),
            bridge_ready: BRIDGE_READY.load(Ordering::SeqCst),
            pairing_open_until: run.hub.pairing_open_until(),
            error,
        },
        None => RemoteStatus { bridge_ready: BRIDGE_READY.load(Ordering::SeqCst), error, ..Default::default() },
    }
}

fn emit_status() {
    if let Some(app) = APP.get() {
        let _ = app.emit_to("main", "remote:status", status());
    }
}

fn hub_options() -> HubOptions {
    let mut o = HubOptions::default();
    if let Some(app) = APP.get() {
        o.version = app.package_info().version.to_string();
    }
    o
}

/// Called in `Builder::setup`: loads the device store and audit log from `app_data_dir/remote`.
/// Errors are logged and reported through `remote:status`.
pub fn init(app: &tauri::AppHandle) {
    let _ = APP.set(app.clone());
    match app.path().app_data_dir() {
        Ok(dir) => {
            let dir = dir.join("remote");
            if SHARED.set(Shared::new(Some(dir.clone()))).is_err() {
                eprintln!("[remote] init called after the device store was first used; devices stay in memory");
            }
        }
        Err(e) => {
            let msg = format!("Remote control storage unavailable: {e}");
            eprintln!("[remote] {msg}");
            set_error(Some(msg));
            let _ = SHARED.set(Shared::new(None));
        }
    }
}

/// `RunEvent::Exit`: signals shutdown (clients get `bye{server_stopping}`), clears keep-awake,
/// flushes the device store and the audit log. Bounded wait (≤ ~0.5 s).
pub fn shutdown_blocking() {
    let run = running().lock().unwrap().take();
    if let Some(run) = run {
        run.hub.close_pairing();
        run.hub.shutdown();
        let deadline = std::time::Instant::now() + Duration::from_millis(300);
        while run.hub.client_count() > 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        for t in run.tasks {
            t.abort();
        }
    }
    for (_, tx) in pending().lock().unwrap().drain() {
        let _ = tx.send(Err(RemoteError::desktop_unavailable()));
    }
    let sh = shared();
    if let Err(e) = sh.save_devices() {
        eprintln!("[remote] saving devices failed: {e}");
    }
    sh.audit.flush_blocking(Duration::from_millis(200));
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| format!("Background task failed: {e}"))
}

async fn start_inner(app: tauri::AppHandle, config: RemoteConfig) -> Result<RemoteStatus, String> {
    if config.port == 0 {
        return Err("Port 0 is not allowed".into());
    }
    let ifaces = blocking(netif::interfaces).await?;
    let addrs = parse_bind(&config.bind, &ifaces)?;
    let (listeners, port) = bind_listeners(&addrs, config.port).await?;
    let listening: Vec<SocketAddr> = listeners.iter().filter_map(|l| l.local_addr().ok()).collect();
    let urls = candidate_urls(&config, &addrs, port, &ifaces);
    let hub = Hub::with_shared(config, shared(), TauriBridge { app }, hub_options());
    hub.set_port(port);
    let mut tasks = Vec::new();
    for l in listeners {
        tasks.push(tauri::async_runtime::spawn(http::serve(hub.clone(), l)));
    }
    // debounced device-store flush (last-seen updates) and rate-limiter sweep
    {
        let hub2 = hub.clone();
        tasks.push(tauri::async_runtime::spawn(async move {
            let mut stop = hub2.shutdown_rx();
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                    _ = stop.changed() => break,
                }
                hub2.limiter.sweep();
                let sh = hub2.shared.clone();
                let _ = tauri::async_runtime::spawn_blocking(move || sh.save_if_dirty()).await;
            }
        }));
    }
    hub.update_keep_awake();
    *running().lock().unwrap() = Some(Running { hub: hub.clone(), tasks, listening, urls });
    set_error(None);
    hub.audit("desktop", "", "server-start", &format!("port {port}"));
    Ok(status())
}

async fn stop_inner() {
    let run = running().lock().unwrap().take();
    if let Some(run) = run {
        run.hub.close_pairing();
        run.hub.shutdown();
        for t in run.tasks {
            let _ = tokio::time::timeout(Duration::from_secs(3), t).await;
        }
        let sh = run.hub.shared.clone();
        let _ = blocking(move || sh.save_devices()).await;
        run.hub.audit("desktop", "", "server-stop", "");
    }
}

// ---------------------------------------------------------------------------------------------
// Tauri commands (§3.8; sync only for O(1) in-memory operations, §3.7)
// ---------------------------------------------------------------------------------------------

#[tauri::command]
pub async fn remote_start(app: tauri::AppHandle, config: RemoteConfig) -> Result<RemoteStatus, String> {
    let _ = APP.set(app.clone());
    let _g = lifecycle().lock().await;
    stop_inner().await;
    let r = start_inner(app, config).await;
    if let Err(e) = &r {
        set_error(Some(e.clone()));
    }
    emit_status();
    r
}

#[tauri::command]
pub async fn remote_stop() -> Result<(), String> {
    let _g = lifecycle().lock().await;
    stop_inner().await;
    set_error(None);
    emit_status();
    Ok(())
}

#[tauri::command]
pub fn remote_status() -> RemoteStatus {
    status()
}

/// Non-bind fields apply live; a change of `bind` or `port` restarts the listeners.
#[tauri::command]
pub async fn remote_update_config(config: RemoteConfig) -> Result<RemoteStatus, String> {
    let _g = lifecycle().lock().await;
    let Some(hub) = current_hub() else { return Ok(status()) };
    let old = hub.config();
    if old.bind != config.bind || old.port != config.port {
        let app = APP.get().cloned().ok_or("Remote control is not initialised")?;
        stop_inner().await;
        let r = start_inner(app, config).await;
        if let Err(e) = &r {
            set_error(Some(e.clone()));
        }
        emit_status();
        return r;
    }
    let ifaces = blocking(netif::interfaces).await?;
    let addrs = parse_bind(&config.bind, &ifaces).unwrap_or_default();
    let urls = candidate_urls(&config, &addrs, hub.port(), &ifaces);
    hub.set_config(config);
    if let Some(r) = running().lock().unwrap().as_mut() {
        r.urls = urls;
    }
    emit_status();
    Ok(status())
}

#[tauri::command]
pub async fn remote_interfaces() -> Vec<NetIface> {
    blocking(netif::interfaces).await.unwrap_or_default()
}

#[tauri::command]
pub async fn remote_open_pairing(url_base: String, ttl_secs: Option<u64>, read_only: bool) -> Result<Pairing, String> {
    let hub = current_hub().ok_or("Remote control is off")?;
    blocking(move || hub.open_pairing(&url_base, ttl_secs, read_only)).await?
}

#[tauri::command]
pub fn remote_close_pairing() {
    if let Some(hub) = current_hub() {
        hub.close_pairing();
    }
}

#[tauri::command]
pub async fn remote_confirm_device(pending_id: String, allow: bool, read_only: bool) -> Result<(), String> {
    let hub = current_hub().ok_or("Remote control is off")?;
    blocking(move || {
        hub.confirm(&pending_id, allow, read_only)?;
        hub.shared.save_devices().map_err(|e| format!("Could not save the device list: {e}"))
    })
    .await?
}

fn device_infos() -> Vec<DeviceInfo> {
    let online = current_hub().map(|h| h.online_devices()).unwrap_or_default();
    let sh = shared();
    let store = sh.devices.lock().unwrap();
    let mut v: Vec<DeviceInfo> = store
        .list()
        .iter()
        .map(|d| DeviceInfo {
            id: d.id.clone(),
            name: d.name.clone(),
            user_agent: d.user_agent.clone(),
            created_at: d.created_at,
            last_seen_at: d.last_seen_at,
            last_ip: d.last_ip.clone(),
            read_only: d.read_only,
            trust_any_ip: d.trust_any_ip,
            online: online.contains(&d.id),
        })
        .collect();
    v.sort_by(|a, b| b.last_seen_at.cmp(&a.last_seen_at));
    v
}

#[tauri::command]
pub fn remote_devices() -> Vec<DeviceInfo> {
    device_infos()
}

#[tauri::command]
pub async fn remote_set_device(
    device_id: String,
    name: Option<String>,
    read_only: Option<bool>,
    trust_any_ip: Option<bool>,
) -> Result<(), String> {
    let sh = shared();
    let hub = current_hub();
    blocking(move || {
        let updated = {
            let mut store = sh.devices.lock().unwrap();
            if !store.set(&device_id, name, read_only, trust_any_ip) {
                return Err("Unknown device".to_string());
            }
            store.get(&device_id)
        };
        if trust_any_ip == Some(true) {
            sh.reconfirm.lock().unwrap().remove(&device_id);
        }
        sh.save_devices().map_err(|e| format!("Could not save the device list: {e}"))?;
        if let (Some(hub), Some(d)) = (hub, updated) {
            hub.rename_clients(&d.id, &d.name);
            hub.publish_to_device(&d.id, json!({ "type": "device.update", "readOnly": d.read_only, "name": d.name }));
            hub.audit(&d.name, &d.last_ip, "device-update", if d.read_only { "view-only" } else { "full" });
            hub.bridge.notify(Notice::Status);
        }
        Ok(())
    })
    .await?
}

#[tauri::command]
pub async fn remote_revoke(device_id: String) -> Result<(), String> {
    let sh = shared();
    let hub = current_hub();
    blocking(move || {
        let dev = sh.devices.lock().unwrap().get(&device_id);
        let Some(dev) = dev else { return Err("Unknown device".to_string()) };
        sh.devices.lock().unwrap().revoke(&device_id);
        sh.reconfirm.lock().unwrap().remove(&device_id);
        sh.save_devices().map_err(|e| format!("Could not save the device list: {e}"))?;
        match hub {
            Some(hub) => {
                hub.kick_device(&device_id, ByeReason::Revoked);
                hub.audit(&dev.name, &dev.last_ip, "revoked", "");
                hub.bridge.notify(Notice::Status);
            }
            None => sh.audit.push(AuditEntry {
                ts: now_ms(),
                device: dev.name,
                ip: dev.last_ip,
                action: "revoked".into(),
                detail: String::new(),
            }),
        }
        Ok(())
    })
    .await?
}

#[tauri::command]
pub async fn remote_revoke_all() -> Result<(), String> {
    let sh = shared();
    let hub = current_hub();
    blocking(move || {
        let ids = sh.devices.lock().unwrap().revoke_all();
        sh.reconfirm.lock().unwrap().clear();
        sh.save_devices().map_err(|e| format!("Could not save the device list: {e}"))?;
        match hub {
            Some(hub) => {
                for id in &ids {
                    hub.kick_device(id, ByeReason::Revoked);
                }
                hub.audit("desktop", "", "revoked", &format!("all devices ({})", ids.len()));
                hub.bridge.notify(Notice::Status);
            }
            None => sh.audit.push(AuditEntry {
                ts: now_ms(),
                device: "desktop".into(),
                ip: String::new(),
                action: "revoked".into(),
                detail: format!("all devices ({})", ids.len()),
            }),
        }
        Ok(())
    })
    .await?
}

#[tauri::command]
pub fn remote_audit(limit: Option<usize>) -> Vec<AuditEntry> {
    shared().audit.recent(limit.unwrap_or(200).min(auth::AUDIT_MEM))
}

/// Answers `remote:reconnect-request`: allow → the new address becomes the device's `lastIp`;
/// deny → the device is revoked.
#[tauri::command]
pub async fn remote_confirm_reconnect(device_id: String, allow: bool) -> Result<(), String> {
    let sh = shared();
    match current_hub() {
        Some(hub) => blocking(move || {
            hub.confirm_reconnect(&device_id, allow)?;
            hub.shared.save_devices().map_err(|e| format!("Could not save the device list: {e}"))
        })
        .await?,
        None => blocking(move || {
            let ip = sh.reconfirm.lock().unwrap().remove(&device_id);
            {
                let mut store = sh.devices.lock().unwrap();
                if allow {
                    let ip = ip.ok_or_else(|| "No reconnect request is pending for this device".to_string())?;
                    if !store.set_last_ip(&device_id, &ip) {
                        return Err("Unknown device".to_string());
                    }
                } else {
                    store.revoke(&device_id);
                }
            }
            sh.save_devices().map_err(|e| format!("Could not save the device list: {e}"))
        })
        .await?,
    }
}

// ---- bridge (webview → Rust) ----------------------------------------------------------------

/// Hook mount/unmount (also on HMR). When the webview goes away, pending requests fail fast.
#[tauri::command]
pub fn remote_bridge_ready(ready: bool) {
    let was = BRIDGE_READY.swap(ready, Ordering::SeqCst);
    if !ready {
        for (_, tx) in pending().lock().unwrap().drain() {
            let _ = tx.send(Err(RemoteError::desktop_unavailable()));
        }
    }
    if was != ready {
        if let Some(hub) = current_hub() {
            hub.publish(vec![json!({ "type": "bridge.state", "ready": ready })]);
        }
        emit_status();
    }
}

#[tauri::command]
pub fn remote_reply(req_id: u64, ok: bool, data: Option<Value>, error: Option<RemoteErrorDto>) {
    let tx = pending().lock().unwrap().remove(&req_id);
    if let Some(tx) = tx {
        let r = if ok {
            Ok(data.unwrap_or_else(|| json!({})))
        } else {
            Err(error.unwrap_or_else(|| RemoteError::new("internal", "The desktop failed to handle the request")))
        };
        let _ = tx.send(r);
    }
}

/// Sync on purpose: runs on the main thread in call order, ordered relative to `remote_reply`.
#[tauri::command]
pub fn remote_emit(events: Vec<Value>) {
    if let Some(hub) = current_hub() {
        hub.publish(events);
    }
}
