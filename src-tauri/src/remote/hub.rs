//! Hub<B>: event sequencing (epoch + seq), the replay ring, client registry and subscriptions,
//! the permission table, request forwarding to the bridge, pairing state and authentication.

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use axum::extract::ws::Utf8Bytes;
use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, mpsc, watch};

use super::auth::{
    cookie_name, ct_eq, hash_token, ip_text, random_token, read_cookie, sanitize_name, Device, PairingTicket,
    PendingDevice, RateLimiter, Shared, TicketCheck,
};
use super::netif::{qr_svg, KeepAwake};
use super::{now_ms, AuditEntry, ClientInfo, Pairing, RemoteConfig};

// ---------------------------------------------------------------------------------------------
// Errors, requests, notices
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteError {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

impl RemoteError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into(), retry_after_ms: None }
    }
    pub fn bad_request(m: impl Into<String>) -> Self {
        Self::new("bad_request", m)
    }
    pub fn read_only() -> Self {
        Self::new("read_only", "This device is view-only")
    }
    pub fn desktop_unavailable() -> Self {
        Self::new("desktop_unavailable", "The RouterChat window is not ready")
    }
    pub fn timeout() -> Self {
        Self::new("timeout", "The desktop did not answer in time")
    }
    pub fn rate_limited(retry: Duration) -> Self {
        Self { retry_after_ms: Some(retry.as_millis() as u64), ..Self::new("rate_limited", "Too many requests") }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceRef {
    pub id: String,
    pub name: String,
    pub read_only: bool,
}

impl From<&Device> for DeviceRef {
    fn from(d: &Device) -> Self {
        Self { id: d.id.clone(), name: d.name.clone(), read_only: d.read_only }
    }
}

/// Payload of the `remote:request` Tauri event.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeRequest {
    pub req_id: u64,
    pub device: DeviceRef,
    pub kind: String,
    pub payload: Value,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequestInfo {
    pub pending_id: String,
    pub device_name: String,
    pub user_agent: String,
    pub ip: String,
    pub read_only: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconnectInfo {
    pub device_id: String,
    pub device_name: String,
    pub old_ip: String,
    pub new_ip: String,
}

#[derive(Clone, Debug)]
pub enum Notice {
    /// `remote:subscriptions` `{convIds, clients}`
    Subscriptions { conv_ids: Vec<String>, clients: usize },
    /// `remote:status` (the receiver computes the status)
    Status,
    /// `remote:pair-request`
    PairRequest(PairRequestInfo),
    /// `remote:audit`
    Audit(AuditEntry),
    /// `remote:reconnect-request`
    ReconnectRequest(ReconnectInfo),
}

pub trait Bridge: Send + Sync + 'static {
    fn request(&self, req: BridgeRequest, timeout: Duration) -> impl Future<Output = Result<Value, RemoteError>> + Send;
    fn notify(&self, n: Notice);
    fn ready(&self) -> bool;
}

// ---------------------------------------------------------------------------------------------
// Permission table
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Route {
    Local,
    Forward { write: bool, timeout: Duration },
}

pub const READ_TIMEOUT: Duration = Duration::from_secs(15);
pub const FILES_TIMEOUT: Duration = Duration::from_secs(30);

/// Every client message type (remote-control.md §9.3 + spec §4.9).
pub const CLIENT_TYPES: &[&str] = &[
    "ping", "resume", "subscribe", "unsubscribe", "sync", "conv.get", "msg.full", "models.list", "files.list",
    "files.read", "files.search", "chat.send", "chat.new", "chat.stop", "chat.regenerate", "chat.continue",
    "chat.compact", "approval.decide", "question.answer", "tool.kill", "tool.undo", "conv.update", "chat.version", "plan.decide",
];

/// The single place that says what a message type is. `None` = unknown (→ `bad_request`).
/// `blob.get` is not routable over the WebSocket; it is only issued by the HTTP blob route.
pub fn route(kind: &str, cfg: &RemoteConfig) -> Option<Route> {
    let fwd = |write: bool, timeout: Duration| Some(Route::Forward { write, timeout });
    match kind {
        "ping" | "resume" | "subscribe" | "unsubscribe" => Some(Route::Local),
        "sync" | "conv.get" | "msg.full" | "models.list" | "files.search" => fwd(false, READ_TIMEOUT),
        "files.list" | "files.read" => fwd(false, FILES_TIMEOUT),
        "chat.stop" | "tool.kill" => fwd(!cfg.read_only_can_stop, READ_TIMEOUT),
        "chat.send" | "chat.new" | "chat.regenerate" | "chat.continue" | "chat.compact" | "approval.decide"
        | "question.answer" | "tool.undo" | "conv.update" | "chat.version" | "plan.decide" => fwd(true, READ_TIMEOUT),
        _ => None,
    }
}

/// Event types filtered by subscription.
pub const CONV_SCOPED: &[&str] = &["msg.upsert", "msg.delta", "msg.reset", "conv.detail", "todos"];

// ---------------------------------------------------------------------------------------------
// Events and the replay ring
// ---------------------------------------------------------------------------------------------

#[derive(Debug)]
pub struct Outbound {
    pub seq: u64,
    pub conv_id: Option<String>,
    /// only this device receives the event (e.g. `device.update`)
    pub target: Option<String>,
    /// pre-serialized `{"type":"evt","seq":N,"event":{...}}`
    pub json: Utf8Bytes,
}

impl Outbound {
    pub fn visible_to(&self, subs: &HashSet<String>, device_id: &str) -> bool {
        if let Some(t) = &self.target {
            if t != device_id {
                return false;
            }
        }
        match &self.conv_id {
            Some(c) => subs.contains(c),
            None => true,
        }
    }
}

pub struct EventRing {
    buf: VecDeque<Arc<Outbound>>,
    bytes: usize,
    max_events: usize,
    max_bytes: usize,
}

impl EventRing {
    pub fn new(max_events: usize, max_bytes: usize) -> Self {
        Self { buf: VecDeque::new(), bytes: 0, max_events: max_events.max(1), max_bytes: max_bytes.max(1) }
    }
    pub fn push(&mut self, o: Arc<Outbound>) {
        self.bytes += o.json.len();
        self.buf.push_back(o);
        while self.buf.len() > self.max_events || (self.bytes > self.max_bytes && self.buf.len() > 1) {
            if let Some(old) = self.buf.pop_front() {
                self.bytes -= old.json.len();
            }
        }
    }
    pub fn len(&self) -> usize {
        self.buf.len()
    }
    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }
    /// Events with `seq > last_seq`, or `None` if some of them were evicted (→ resync).
    /// `current` is the latest assigned seq.
    pub fn since(&self, last_seq: u64, current: u64) -> Option<Vec<Arc<Outbound>>> {
        if last_seq > current {
            return None;
        }
        if last_seq == current {
            return Some(Vec::new());
        }
        let first = self.buf.front()?.seq;
        if last_seq + 1 < first {
            return None;
        }
        Some(self.buf.iter().filter(|o| o.seq > last_seq).cloned().collect())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ByeReason {
    Revoked,
    ServerStopping,
    Expired,
    RateLimited,
    Reconfirm,
}

impl ByeReason {
    pub fn as_str(self) -> &'static str {
        match self {
            ByeReason::Revoked => "revoked",
            ByeReason::ServerStopping => "server_stopping",
            ByeReason::Expired => "expired",
            ByeReason::RateLimited => "rate_limited",
            ByeReason::Reconfirm => "reconfirm",
        }
    }
}

#[derive(Debug)]
pub enum Control {
    Bye(ByeReason),
}

struct ClientEntry {
    device_id: String,
    device_name: String,
    ip: IpAddr,
    since: u64,
    subs: HashSet<String>,
    ctl: mpsc::UnboundedSender<Control>,
}

// ---------------------------------------------------------------------------------------------
// Hub
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct HubOptions {
    pub ring_events: usize,
    pub ring_bytes: usize,
    pub broadcast_capacity: usize,
    /// replaces every route timeout (tests)
    pub timeout_override: Option<Duration>,
    pub hostname: String,
    pub version: String,
    pub max_conns_per_device: usize,
    pub max_conns_total: usize,
    /// how long `/api/pair/wait` holds a request
    pub pair_wait: Duration,
    /// a pending (unconfirmed) device expires after this
    pub pending_ttl: Duration,
}

impl Default for HubOptions {
    fn default() -> Self {
        Self {
            ring_events: 4096,
            ring_bytes: 8 * 1024 * 1024,
            broadcast_capacity: 1024,
            timeout_override: None,
            hostname: hostname(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            max_conns_per_device: 4,
            max_conns_total: 16,
            pair_wait: Duration::from_secs(25),
            pending_ttl: Duration::from_secs(600),
        }
    }
}

pub fn hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "This PC".to_string())
}

pub enum AuthError {
    Unauthorized,
    Reconfirm,
}

pub enum PairOutcome {
    Approved { device: Device, token: String },
    Pending { pending_id: String, poll_token: String },
    BadCode { attempts_left: u8 },
    TooManyAttempts,
    Closed,
    TooManyDevices,
    BadRequest,
}

pub enum WaitOutcome {
    Approved { device: Device, token: String },
    Pending,
    Denied,
    Expired,
}

pub struct Hub<B: Bridge> {
    pub cfg: RwLock<RemoteConfig>,
    pub epoch: String,
    pub opts: HubOptions,
    port: AtomicU16,
    seq: AtomicU64,
    ring: Mutex<EventRing>,
    tx: broadcast::Sender<Arc<Outbound>>,
    pub shared: Arc<Shared>,
    pub pairing: Mutex<Option<PairingTicket>>,
    pub pending: Mutex<HashMap<String, PendingDevice>>,
    pub limiter: RateLimiter,
    clients: Mutex<HashMap<u64, ClientEntry>>,
    next_conn: AtomicU64,
    next_req: AtomicU64,
    running_convs: Mutex<HashSet<String>>,
    awake: Mutex<Option<KeepAwake>>,
    last_union: Mutex<(Vec<String>, usize)>,
    shutdown: watch::Sender<bool>,
    pub bridge: B,
}

impl<B: Bridge> Hub<B> {
    /// Loads (or creates) the device store under `store_dir`.
    pub fn new(cfg: RemoteConfig, store_dir: std::path::PathBuf, bridge: B) -> Arc<Self> {
        Self::with_shared(cfg, Shared::new(Some(store_dir)), bridge, HubOptions::default())
    }

    pub fn with_shared(cfg: RemoteConfig, shared: Arc<Shared>, bridge: B, opts: HubOptions) -> Arc<Self> {
        let (tx, _) = broadcast::channel(opts.broadcast_capacity.max(1));
        let (shutdown, _) = watch::channel(false);
        let epoch = format!("{:016x}", u64::from_le_bytes(super::auth::random_bytes::<8>()));
        let port = cfg.port;
        Arc::new(Self {
            cfg: RwLock::new(cfg),
            epoch,
            ring: Mutex::new(EventRing::new(opts.ring_events, opts.ring_bytes)),
            opts,
            port: AtomicU16::new(port),
            seq: AtomicU64::new(0),
            tx,
            shared,
            pairing: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            limiter: RateLimiter::new(),
            clients: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            next_req: AtomicU64::new(1),
            running_convs: Mutex::new(HashSet::new()),
            awake: Mutex::new(None),
            last_union: Mutex::new((Vec::new(), 0)),
            shutdown,
            bridge,
        })
    }

    pub fn config(&self) -> RemoteConfig {
        self.cfg.read().unwrap().clone()
    }

    /// Applies live (non-bind) settings.
    pub fn set_config(&self, cfg: RemoteConfig) {
        *self.cfg.write().unwrap() = cfg;
        self.update_keep_awake();
    }

    /// The port actually bound (may differ from `cfg.port` when the configured one was busy).
    pub fn port(&self) -> u16 {
        self.port.load(Ordering::Relaxed)
    }

    pub fn set_port(&self, p: u16) {
        self.port.store(p, Ordering::Relaxed);
    }

    pub fn current_seq(&self) -> u64 {
        self.seq.load(Ordering::SeqCst)
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<Arc<Outbound>> {
        self.tx.subscribe()
    }

    // ---- shutdown -------------------------------------------------------------------------

    pub fn shutdown_rx(&self) -> watch::Receiver<bool> {
        self.shutdown.subscribe()
    }

    pub fn is_shutting_down(&self) -> bool {
        *self.shutdown.borrow()
    }

    /// Signals every server task and client loop (clients get `bye{server_stopping}`).
    pub fn shutdown(&self) {
        let _ = self.shutdown.send(true);
        if let Some(k) = self.awake.lock().unwrap().take() {
            k.stop();
        }
    }

    /// Resolves when shutdown is signalled (for `with_graceful_shutdown`).
    pub fn shutdown_signal(&self) -> impl Future<Output = ()> + Send + 'static {
        let mut rx = self.shutdown.subscribe();
        async move {
            while !*rx.borrow() {
                if rx.changed().await.is_err() {
                    break;
                }
            }
        }
    }

    // ---- events -----------------------------------------------------------------------------

    /// Stamps each event with the next seq, stores it in the ring and broadcasts it.
    pub fn publish(&self, events: Vec<Value>) {
        let mut run_changed = false;
        for ev in events {
            if self.publish_one(ev, None) {
                run_changed = true;
            }
        }
        if run_changed {
            self.update_keep_awake();
        }
    }

    /// Event for one device only (e.g. `device.update`).
    pub fn publish_to_device(&self, device_id: &str, ev: Value) {
        self.publish_one(ev, Some(device_id.to_string()));
    }

    fn publish_one(&self, ev: Value, target: Option<String>) -> bool {
        let Some(kind) = ev.get("type").and_then(Value::as_str) else { return false };
        let mut run_changed = false;
        let conv_id = if CONV_SCOPED.contains(&kind) {
            match ev.get("convId").and_then(Value::as_str) {
                Some(c) => Some(c.to_string()),
                None => return false,
            }
        } else {
            None
        };
        if kind == "run.state" {
            if let (Some(c), Some(r)) = (ev.get("convId").and_then(Value::as_str), ev.get("running").and_then(Value::as_bool)) {
                let mut rc = self.running_convs.lock().unwrap();
                run_changed = if r { rc.insert(c.to_string()) } else { rc.remove(c) };
            }
        }
        let body = match serde_json::to_string(&ev) {
            Ok(s) => s,
            Err(_) => return run_changed,
        };
        let mut ring = self.ring.lock().unwrap();
        let seq = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let json = format!("{{\"type\":\"evt\",\"seq\":{seq},\"event\":{body}}}");
        let o = Arc::new(Outbound { seq, conv_id, target, json: json.into() });
        ring.push(o.clone());
        let _ = self.tx.send(o);
        run_changed
    }

    /// `None` → the client must resync.
    pub fn replay_since(&self, last_seq: u64, subs: &HashSet<String>, device_id: &str) -> Option<Vec<Arc<Outbound>>> {
        let ring = self.ring.lock().unwrap();
        let current = self.seq.load(Ordering::SeqCst);
        ring.since(last_seq, current).map(|v| v.into_iter().filter(|o| o.visible_to(subs, device_id)).collect())
    }

    // ---- forwarding -------------------------------------------------------------------------

    pub async fn forward(&self, dev: &Device, kind: &str, payload: Value) -> Result<Value, RemoteError> {
        let timeout = {
            let cfg = self.cfg.read().unwrap();
            match route(kind, &cfg) {
                Some(Route::Forward { timeout, .. }) => timeout,
                _ if kind == "blob.get" => READ_TIMEOUT,
                _ => return Err(RemoteError::bad_request("Unknown message type")),
            }
        };
        let timeout = self.opts.timeout_override.unwrap_or(timeout);
        if !self.bridge.ready() {
            return Err(RemoteError::desktop_unavailable());
        }
        let req = BridgeRequest {
            req_id: self.next_req.fetch_add(1, Ordering::Relaxed),
            device: DeviceRef::from(dev),
            kind: kind.to_string(),
            payload,
        };
        self.bridge.request(req, timeout).await
    }

    // ---- clients ----------------------------------------------------------------------------

    pub fn register_client(&self, dev: &Device, ip: IpAddr) -> (u64, mpsc::UnboundedReceiver<Control>) {
        let conn = self.next_conn.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::unbounded_channel();
        self.clients.lock().unwrap().insert(
            conn,
            ClientEntry {
                device_id: dev.id.clone(),
                device_name: dev.name.clone(),
                ip,
                since: now_ms(),
                subs: HashSet::new(),
                ctl: tx,
            },
        );
        self.after_clients_changed();
        (conn, rx)
    }

    pub fn unregister_client(&self, conn: u64) {
        let removed = self.clients.lock().unwrap().remove(&conn).is_some();
        if removed {
            self.after_clients_changed();
        }
    }

    fn after_clients_changed(&self) {
        self.recompute_subscriptions(true);
        self.update_keep_awake();
        self.bridge.notify(Notice::Status);
    }

    pub fn set_subscriptions(&self, conn: u64, conv_ids: Vec<String>) {
        if let Some(c) = self.clients.lock().unwrap().get_mut(&conn) {
            c.subs = conv_ids.into_iter().collect();
        }
        self.recompute_subscriptions(false);
    }

    fn recompute_subscriptions(&self, force: bool) {
        let (union, n) = {
            let clients = self.clients.lock().unwrap();
            let mut u: Vec<String> = clients.values().flat_map(|c| c.subs.iter().cloned()).collect::<HashSet<_>>().into_iter().collect();
            u.sort();
            (u, clients.len())
        };
        let mut last = self.last_union.lock().unwrap();
        if force || last.0 != union || last.1 != n {
            *last = (union.clone(), n);
            drop(last);
            self.bridge.notify(Notice::Subscriptions { conv_ids: union, clients: n });
        }
    }

    pub fn client_count(&self) -> usize {
        self.clients.lock().unwrap().len()
    }

    pub fn connections_for(&self, device_id: &str) -> usize {
        self.clients.lock().unwrap().values().filter(|c| c.device_id == device_id).count()
    }

    pub fn online_devices(&self) -> HashSet<String> {
        self.clients.lock().unwrap().values().map(|c| c.device_id.clone()).collect()
    }

    pub fn client_infos(&self) -> Vec<ClientInfo> {
        let mut v: Vec<ClientInfo> = self
            .clients
            .lock()
            .unwrap()
            .iter()
            .map(|(id, c)| ClientInfo {
                conn_id: *id,
                device_id: c.device_id.clone(),
                device_name: c.device_name.clone(),
                ip: ip_text(c.ip),
                since: c.since,
            })
            .collect();
        v.sort_by_key(|c| c.conn_id);
        v
    }

    /// Sends `bye` to every live socket of the device.
    pub fn kick_device(&self, device_id: &str, why: ByeReason) {
        for c in self.clients.lock().unwrap().values() {
            if c.device_id == device_id {
                let _ = c.ctl.send(Control::Bye(why));
            }
        }
    }

    pub fn rename_clients(&self, device_id: &str, name: &str) {
        for c in self.clients.lock().unwrap().values_mut() {
            if c.device_id == device_id {
                c.device_name = name.to_string();
            }
        }
    }

    // ---- keep-awake -------------------------------------------------------------------------

    /// Holds the system awake while enabled and (a client is connected or a run is active).
    pub fn update_keep_awake(&self) {
        if self.is_shutting_down() {
            return;
        }
        let want = self.cfg.read().unwrap().keep_awake
            && (self.client_count() > 0 || !self.running_convs.lock().unwrap().is_empty());
        let mut a = self.awake.lock().unwrap();
        match (want, a.is_some()) {
            (true, false) => *a = Some(KeepAwake::start()),
            (false, true) => {
                if let Some(k) = a.take() {
                    k.stop();
                }
            }
            _ => {}
        }
    }

    pub fn keep_awake_active(&self) -> bool {
        self.awake.lock().unwrap().is_some()
    }

    // ---- audit ------------------------------------------------------------------------------

    pub fn audit(&self, device: &str, ip: &str, action: &str, detail: &str) {
        let e = AuditEntry {
            ts: now_ms(),
            device: device.to_string(),
            ip: ip.to_string(),
            action: action.to_string(),
            detail: detail.chars().take(300).collect(),
        };
        self.shared.audit.push(e.clone());
        self.bridge.notify(Notice::Audit(e));
    }

    // ---- devices ----------------------------------------------------------------------------

    pub fn device(&self, id: &str) -> Option<Device> {
        self.shared.devices.lock().unwrap().get(id)
    }

    pub fn touch_device(&self, id: &str) {
        self.shared.devices.lock().unwrap().touch(id, now_ms());
    }

    /// Cookie → device. A valid cookie from an IP other than the device's `lastIp` is held for
    /// desktop re-confirmation (skipped for requests that came through a trusted local proxy).
    pub fn authenticate(&self, headers: &HeaderMap, peer: SocketAddr, ip: IpAddr) -> Result<(Device, String), AuthError> {
        let token = read_cookie(headers, &cookie_name(self.port())).ok_or(AuthError::Unauthorized)?;
        let (idle, behind_proxy) = {
            let c = self.cfg.read().unwrap();
            (c.idle_expiry_days, c.behind_proxy)
        };
        let now = now_ms();
        let (dev, expired) = {
            let mut store = self.shared.devices.lock().unwrap();
            let expired = store.expire_idle(idle, now);
            (store.authenticate_at(&token, 0, now), expired)
        };
        for id in &expired {
            self.kick_device(id, ByeReason::Expired);
        }
        if !expired.is_empty() {
            self.shared.save_devices_bg();
        }
        let dev = dev.ok_or(AuthError::Unauthorized)?;
        let ip_s = ip_text(ip);
        let via_proxy = behind_proxy && peer.ip().to_canonical().is_loopback();
        if !via_proxy && !dev.trust_any_ip && dev.last_ip != ip_s {
            let is_new = {
                let mut rc = self.shared.reconfirm.lock().unwrap();
                rc.insert(dev.id.clone(), ip_s.clone()).as_deref() != Some(ip_s.as_str())
            };
            if is_new {
                self.audit(&dev.name, &ip_s, "reconnect-held", &format!("new address (was {})", dev.last_ip));
                self.bridge.notify(Notice::ReconnectRequest(ReconnectInfo {
                    device_id: dev.id.clone(),
                    device_name: dev.name.clone(),
                    old_ip: dev.last_ip.clone(),
                    new_ip: ip_s,
                }));
            }
            return Err(AuthError::Reconfirm);
        }
        if dev.trust_any_ip && dev.last_ip != ip_s {
            self.shared.devices.lock().unwrap().set_last_ip(&dev.id, &ip_s);
        }
        if now.saturating_sub(dev.last_seen_at) > 60_000 {
            self.touch_device(&dev.id);
        }
        Ok((dev, token))
    }

    /// `remote_confirm_reconnect`: allow → the held IP becomes `lastIp`; deny → revoke.
    pub fn confirm_reconnect(&self, device_id: &str, allow: bool) -> Result<(), String> {
        let new_ip = self.shared.reconfirm.lock().unwrap().remove(device_id);
        let Some(dev) = self.device(device_id) else { return Err("Unknown device".into()) };
        if allow {
            let ip = new_ip.ok_or_else(|| "No reconnect request is pending for this device".to_string())?;
            self.shared.devices.lock().unwrap().set_last_ip(device_id, &ip);
            self.audit(&dev.name, &ip, "reconnect-allowed", "");
        } else {
            self.shared.devices.lock().unwrap().revoke(device_id);
            self.kick_device(device_id, ByeReason::Revoked);
            self.audit(&dev.name, new_ip.as_deref().unwrap_or(""), "revoked", "reconnect from a new address denied");
        }
        self.bridge.notify(Notice::Status);
        Ok(())
    }

    // ---- pairing ----------------------------------------------------------------------------

    pub fn pairing_open_until(&self) -> Option<u64> {
        let now = now_ms();
        self.pairing.lock().unwrap().as_ref().filter(|t| t.is_open(now)).map(|t| t.expires_at)
    }

    /// Opens (or replaces) the pairing ticket. Renders the QR (CPU work: call off the main thread).
    pub fn open_pairing(&self, url_base: &str, ttl_secs: Option<u64>, read_only: bool) -> Result<Pairing, String> {
        let base = url_base.trim().trim_end_matches('/');
        if !(base.starts_with("http://") || base.starts_with("https://")) || base.len() > 300 {
            return Err("The pairing address must start with http:// or https://".into());
        }
        let ttl = ttl_secs.unwrap_or(600).clamp(30, 3600) * 1000;
        let (ticket, secret) = PairingTicket::new(base, ttl, read_only, now_ms());
        let url = format!("{base}/#p={secret}");
        let pairing = Pairing {
            qr_svg: qr_svg(&url),
            url,
            code: super::auth::format_code(ticket.code()),
            expires_at: ticket.expires_at,
        };
        *self.pairing.lock().unwrap() = Some(ticket);
        self.audit("desktop", "", "pairing-open", if read_only { "view-only" } else { "" });
        self.bridge.notify(Notice::Status);
        Ok(pairing)
    }

    pub fn close_pairing(&self) {
        let had = self.pairing.lock().unwrap().take().is_some();
        if had {
            self.bridge.notify(Notice::Status);
        }
    }

    fn sweep_pending(&self) {
        let now = now_ms();
        self.pending.lock().unwrap().retain(|_, p| p.expires_at > now || (p.decision.is_some() && p.expires_at + 60_000 > now));
    }

    /// `POST /api/pair` logic. The caller persists the device store after `Approved`.
    pub fn pair(&self, secret: Option<&str>, code: Option<&str>, device_name: &str, ua: &str, ip: IpAddr) -> PairOutcome {
        self.sweep_pending();
        let now = now_ms();
        let ip_s = ip_text(ip);
        let name = sanitize_name(device_name, ua);
        let check;
        let read_only;
        {
            let mut guard = self.pairing.lock().unwrap();
            let Some(t) = guard.as_mut() else {
                drop(guard);
                self.audit(&name, &ip_s, "pair-failed", "pairing closed");
                return PairOutcome::Closed;
            };
            check = match (secret, code) {
                (Some(s), _) if !s.is_empty() => t.check_secret(s, now),
                (_, Some(c)) if !c.is_empty() => t.check_code(c, now),
                _ => return PairOutcome::BadRequest,
            };
            read_only = t.read_only;
            match check {
                TicketCheck::Ok | TicketCheck::Burned | TicketCheck::Closed => *guard = None,
                TicketCheck::Wrong { .. } => {}
            }
        }
        match check {
            TicketCheck::Closed => {
                self.audit(&name, &ip_s, "pair-failed", "pairing closed");
                self.bridge.notify(Notice::Status);
                PairOutcome::Closed
            }
            TicketCheck::Wrong { attempts_left } => {
                self.audit(&name, &ip_s, "pair-failed", &format!("wrong code ({attempts_left} attempts left)"));
                PairOutcome::BadCode { attempts_left }
            }
            TicketCheck::Burned => {
                self.audit(&name, &ip_s, "pairing-burned", "too many wrong codes");
                self.bridge.notify(Notice::Status);
                PairOutcome::TooManyAttempts
            }
            TicketCheck::Ok => {
                self.bridge.notify(Notice::Status);
                let require_confirm = self.cfg.read().unwrap().require_confirm;
                if require_confirm {
                    let pending_id = super::auth::random_id();
                    let poll_token = random_token();
                    let p = PendingDevice {
                        id: pending_id.clone(),
                        poll_hash: hash_token(&poll_token),
                        name: name.clone(),
                        ua: ua.chars().take(300).collect(),
                        ip,
                        read_only,
                        expires_at: now + self.opts.pending_ttl.as_millis() as u64,
                        decision: None,
                        issued: None,
                        waker: Arc::new(tokio::sync::Notify::new()),
                    };
                    self.pending.lock().unwrap().insert(pending_id.clone(), p);
                    self.audit(&name, &ip_s, "pair-pending", "waiting for desktop confirmation");
                    self.bridge.notify(Notice::PairRequest(PairRequestInfo {
                        pending_id: pending_id.clone(),
                        device_name: name,
                        user_agent: ua.chars().take(300).collect(),
                        ip: ip_s,
                        read_only,
                    }));
                    PairOutcome::Pending { pending_id, poll_token }
                } else {
                    let max = self.cfg.read().unwrap().max_devices;
                    let (device, token) = Device::issue(&name, ua, ip, read_only, now);
                    if self.shared.devices.lock().unwrap().add(device.clone(), max).is_err() {
                        self.audit(&name, &ip_s, "pair-failed", "too many devices");
                        return PairOutcome::TooManyDevices;
                    }
                    self.audit(&name, &ip_s, "paired", if read_only { "view-only" } else { "" });
                    self.bridge.notify(Notice::Status);
                    PairOutcome::Approved { device, token }
                }
            }
        }
    }

    /// `remote_confirm_device`. The caller persists the device store.
    pub fn confirm(&self, pending_id: &str, allow: bool, read_only: bool) -> Result<(), String> {
        let now = now_ms();
        let max = self.cfg.read().unwrap().max_devices;
        let (waker, name, ip) = {
            let mut pend = self.pending.lock().unwrap();
            let p = pend.get_mut(pending_id).ok_or_else(|| "This pairing request is no longer pending".to_string())?;
            if p.decision.is_some() {
                return Err("This pairing request was already answered".into());
            }
            if p.expires_at <= now {
                return Err("This pairing request expired".into());
            }
            if allow {
                let ro = read_only || p.read_only;
                let (device, token) = Device::issue(&p.name, &p.ua, p.ip, ro, now);
                if self.shared.devices.lock().unwrap().add(device.clone(), max).is_err() {
                    p.decision = Some(false);
                    p.waker.notify_waiters();
                    return Err(format!("Too many paired devices (max {max}). Revoke one first."));
                }
                p.issued = Some((device, token));
            }
            p.decision = Some(allow);
            (p.waker.clone(), p.name.clone(), ip_text(p.ip))
        };
        waker.notify_waiters();
        self.audit(&name, &ip, if allow { "paired" } else { "pair-denied" }, if allow && read_only { "view-only" } else { "" });
        self.bridge.notify(Notice::Status);
        Ok(())
    }

    /// `GET /api/pair/wait` long-poll.
    pub async fn pair_wait(&self, pending_id: &str, poll_token: &str) -> WaitOutcome {
        let deadline = tokio::time::Instant::now() + self.opts.pair_wait;
        loop {
            let waker = {
                let mut pend = self.pending.lock().unwrap();
                let Some(p) = pend.get(pending_id) else { return WaitOutcome::Expired };
                if !ct_eq(&hash_token(poll_token), &p.poll_hash) {
                    return WaitOutcome::Expired;
                }
                match p.decision {
                    Some(true) => {
                        let p = pend.remove(pending_id).expect("present");
                        return match p.issued {
                            Some((device, token)) => WaitOutcome::Approved { device, token },
                            None => WaitOutcome::Denied,
                        };
                    }
                    Some(false) => {
                        pend.remove(pending_id);
                        return WaitOutcome::Denied;
                    }
                    None => {
                        if p.expires_at <= now_ms() {
                            pend.remove(pending_id);
                            return WaitOutcome::Expired;
                        }
                    }
                }
                p.waker.clone()
            };
            let notified = waker.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            // re-check after enabling so a decision between the check and the wait is not lost
            let decided = self.pending.lock().unwrap().get(pending_id).map(|p| p.decision.is_some()).unwrap_or(true);
            if decided {
                continue;
            }
            let mut stop = self.shutdown_rx();
            tokio::select! {
                _ = &mut notified => continue,
                _ = tokio::time::sleep_until(deadline) => return WaitOutcome::Pending,
                _ = stop.changed() => return WaitOutcome::Pending,
            }
        }
    }
}
