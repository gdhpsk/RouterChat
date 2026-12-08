# RouterChat Remote Control: Design

Status: proposal for v0.4. Author role: systems architect. Scope: use the desktop app from a phone or another computer, with the desktop doing all the work.

---

## 0. Key decisions at a glance

| Topic | Decision |
|---|---|
| Server | Embedded **axum 0.8.9** server (`http1`, `json`, `query`, `tokio`, `ws` features, no defaults) on Tauri's existing tokio runtime. One WebSocket per client. No SSE. |
| Toolchain | Checked on this machine: a scratch crate with exactly the dependencies below **builds and runs on Rust 1.92.0** (axum 0.8.9 MSRV 1.80, qrcode 0.15 MSRV 1.85, tokio-tungstenite 0.29 brought in by axum). |
| Source of truth | The React app stays the only owner of conversation state. Rust is an authenticated **relay**: it forwards client requests to the webview (Tauri event) and broadcasts webview-emitted events to clients (Tauri command). |
| Off by default | The server only runs when the user turns it on. It binds to a chosen LAN IP plus `127.0.0.1`, never `0.0.0.0` unless the user picks "All interfaces". |
| Pairing | Pairing is open only while the "Pair a device" dialog is showing (10 min). It uses a 256-bit secret in the QR URL **fragment** or an 8-character short code. By default the desktop must confirm each new device. Pairing returns an **HttpOnly SameSite=Strict cookie**, and only the token's SHA-256 is stored. |
| Hardening | Host allowlist (blocks DNS rebinding), Origin check on every WebSocket upgrade and POST, per-IP and global rate limits, size limits, nonce-based CSP, an escape-first Markdown renderer (model output is untrusted), per-device revoke and read-only, and caps on what a remote device may do (no "Always allow", no escalation to Full access or computer use unless the user enables it). |
| Secrets | The OpenRouter API key, extra headers and MCP env/headers **never** leave the desktop. Remote clients get a whitelisted `PublicSettings`. |
| Beyond LAN | No built-in relay. The docs and UI cover Tailscale (direct 100.x IP, or `tailscale serve` for HTTPS) and Cloudflare Tunnel with Cloudflare Access. Both work through a loopback listener, an "extra allowed hosts" list and a "behind proxy" toggle. |
| Client | One self-contained, mobile-first `src-tauri/remote/index.html` (vanilla JS/CSS, about 60 to 80 KB) embedded with `include_str!`. It uses a two-pane layout at 900 px and wider, so it also works from another computer. |
| Robustness | Events carry a server `epoch` plus a monotonic `seq`. A 4096-event ring buffer lets a phone that was asleep **resume**. Streaming deltas carry `offset` and messages carry `rev`, so the stream doesn't depend on event order. |
| Testability | `Hub<B: Bridge>` is generic over the bridge. Tests use a `MockBridge` with reqwest (already a dependency) and tokio-tungstenite (dev-dependency). `cargo run --example remote_mock` serves the real web client with fake data for Playwright or a real phone. |

---

## 1. Goals and non-goals

**Goals (v1)**
- From a phone or browser on the LAN (or tailnet) you can:
  - list chats, open one and read history (paginated)
  - continue a chat or start a new one in **Chat** or **Workspace** mode
  - watch assistant text, reasoning and tool calls **stream live**
  - see pending approvals across all chats and **approve or deny** them
  - **stop** a run or kill a running command, undo a file change, regenerate or continue
  - change model and permission mode (within caps)
  - browse the workspace **file tree** and preview files read-only
  - attach photos and files.
- Nothing runs on the phone except UI. Models, tools, MCP and files all stay on the desktop.
- Zero cost when off. Near-zero cost when on with no clients connected.
- Safe defaults that a non-security-minded user can't easily get wrong.

**Non-goals (v1)**
- A cloud relay or accounts. Reaching the desktop from outside goes through the user's Tailscale or Cloudflare.
- Running RouterChat logic headless without the desktop window. The webview must be alive (minimized or in the tray is fine).
- Editing settings, API keys or MCP servers remotely. Deleting chats remotely is phase 2, and only as "move to trash".
- Live screen streaming of the desktop. Phase 3, behind its own off-by-default switch.
- Web Push notifications. These need HTTPS plus a service worker, so they're possible only via `tailscale serve`. Phase 3.

---

## 2. Architecture

### 2.1 Components

```
 Phone / other PC (browser)                       Windows desktop (RouterChat.exe)
┌──────────────────────────┐        LAN /        ┌───────────────────────────────────────────────────────────┐
│ remote/index.html        │      tailnet /      │ Rust (src-tauri)                                          │
│  - pair screen           │      tunnel         │  remote.rs  ── Tauri commands, TauriBridge, global state  │
│  - chat list / chat view │  HTTP + WebSocket   │  remote/http.rs  axum router: /, /api/*, /ws, /api/blob   │
│  - approvals, files      │ <=================> │  remote/ws.rs    per-client loop (auth'd, rate-limited)   │
│  - store + reducers      │  cookie rc_sid_PORT │  remote/hub.rs   Hub<B>: seq/epoch, ring buffer,          │
│  - safe md renderer      │                     │                  subscriptions, permission table          │
└──────────────────────────┘                     │  remote/auth.rs  pairing, DeviceStore, RateLimiter         │
                                                 │  remote/net.rs   interfaces, QR SVG, keep-awake           │
                                                 │        │  emit "remote:request"      ▲ invoke remote_reply │
                                                 │        ▼  (Tauri event)              │ invoke remote_emit  │
                                                 │ ┌───────────────────────────────────────────────────────┐ │
                                                 │ │ WebView2 (React)                                       │ │
                                                 │ │  src/remote.ts useRemote(host)  ← single source of     │ │
                                                 │ │   - handles requests via RemoteHost (App actions)        truth │
                                                 │ │   - diffs convs → events (only subscribed convs)       │ │
                                                 │ │   - taps generateOnce onDelta for low-latency deltas   │ │
                                                 │ │  App.tsx (runTurn, approvals, convs state)             │ │
                                                 │ └───────────────────────────────────────────────────────┘ │
                                                 └───────────────────────────────────────────────────────────┘
```

Why the webview stays the source of truth:
- All agent logic is in TypeScript: `runTurn`, `runToolCall`, approval resolvers, slash commands, MCP registry, compaction. Porting it to Rust would duplicate the harness.
- With a relay, a remote "send" is exactly the desktop's own `send` path. That gives the same approvals, the same permission modes, the same undo, and the desktop UI updates live.
- The cost is that the desktop window must exist. §2.6 covers keeping it responsive while minimized or hidden.

### 2.2 Request path (client → desktop)

1. The client sends `{"id":7,"type":"chat.send","convId":"…","text":"…"}` over the WebSocket.
2. `ws.rs` parses the envelope as `{id, type, ...rest}`. It enforces the frame size limit and the rate limit, then looks `type` up in the **permission table** (`hub.rs`):
   - `Local`: handled in Rust. Covers `ping`, `resume`, `subscribe`, `unsubscribe`.
   - `Forward{write: bool}`: if `write` and the device is read-only, Rust replies with error `read_only` without involving the webview.
   - Unknown type: Rust replies with `bad_request`.
3. `Hub::forward()` assigns `req_id`, stores a `oneshot::Sender` in `TauriBridge.pending`, and emits Tauri event `remote:request` to window `main` with `{reqId, device:{id,name,readOnly}, kind, payload}`.
4. `useRemote` handles the request through the `RemoteHost` interface (App actions), then calls `invoke("remote_reply", {reqId, ok, data, error})`.
5. Rust resolves the oneshot. `ws.rs` sends `{"type":"res","id":7,"ok":true,"data":{...}}`.
6. If there's no reply within the timeout (15 s by default, 30 s for `files.*`), the client gets `timeout`. If the bridge isn't ready (the webview is reloading), it gets `desktop_unavailable`.

### 2.3 Event path (desktop → clients)

1. `useRemote` produces events from two sources:
   - **Diff engine**: a `useEffect` on `[convs, streamingIds, approvals]` compares by object identity, which is cheap because every update is immutable. It emits `conv.upsert`, `conv.remove`, `run.state`, `approval.add` and `approval.remove` for all chats. It emits `msg.upsert`, `msg.reset`, `conv.detail` and `todos` only for chats in the **subscribed set**, which Rust pushes to the webview with Tauri event `remote:subscriptions`.
   - **Delta tap**: `generateOnce`'s `onDelta` calls `remoteTap.delta(convId, msgId, d)`. That's a no-op unless at least one client is subscribed to `convId`. The tap batches text and flushes when 60 ms or more have passed, checked on each delta (no timer). On completion, the regular `msg.upsert` carries the final state.
2. The hook batches events into `invoke("remote_emit", {events})`. `remote_emit` is a **synchronous** Tauri command, so it runs on the main thread in call order and stays ordered relative to `remote_reply`.
3. Rust stamps each event with `seq`, appends it to the ring buffer and sends it over a `tokio::sync::broadcast` channel. Each `ws.rs` loop filters conv-scoped events (`msg.*`, `conv.detail`, `todos`) by its subscription set, then writes `{"type":"evt","seq":N,"event":{...}}`.

### 2.4 Streaming correctness without strict ordering

- `msg.delta` carries `offset`, the length of `content` (or `reasoning`) **before** the append.
  - `offset == local length`: the client appends.
  - `offset < local length`: the client drops the overlapping prefix.
  - `offset > local length`: there's a gap. The client marks the message stale and requests `msg.full`, or waits for the next `msg.upsert`.
- `msg.upsert` carries `rev`, a per-message counter kept by the hook. The client ignores an upsert whose `rev` isn't newer than what it has.
- `conv.get` returns a snapshot with `seq` set by Rust when the reply passes through. Clients ignore buffered events with a lower `seq` for that conversation.

### 2.5 Resume after sleep or network change

- `hello` contains `epoch`, which is random per server start, plus the current `seq`.
- On reconnect, the client sends `resume {epoch, lastSeq}`:
  - If the epoch matches and `lastSeq` is still in the ring (4096 events or 8 MiB, whichever comes first), Rust replays the missed events, filtered by the client's subscriptions. The reply is `{replayed: n}`.
  - Otherwise Rust replies with error `resync`. The client re-runs `sync` and `conv.get` for the open chat.
- Mobile Safari and Chrome kill sockets in the background. The client reconnects right away on `visibilitychange` → visible, and with backoff of 0.5 s, 1 s, 2 s, 4 s and then 8 s (cap 10 s) otherwise.

### 2.6 Keeping the desktop side alive

The relay is only as live as the webview. Windows-specific risks:
- **Timer throttling when the window is minimized or hidden.** Chromium (WebView2) clamps timers on hidden pages to 1 s and, after 5 minutes, "intensive throttling" can clamp chained timers to 1 minute. Tauri's `backgroundThrottling` window option is documented as unsupported on Windows. Mitigations, all in `src/remote.ts`:
  1. The delta tap and event batching don't use timers. They flush on incoming network chunks, which are I/O callbacks, and on React commits (React 18 schedules with `MessageChannel`, not `setTimeout`).
  2. While the server runs, the hook holds a Web Lock: `navigator.locks.request("routerchat-remote", () => new Promise(() => {}))`. Pages holding a Web Lock are exempt from Chromium's intensive throttling.
  3. The existing `setTimeout(flush, 33)` in `generateOnce` and the 400 ms save debounce may degrade to 1 s on the desktop's own view. That's harmless, because remote deltas come from the tap.
  4. **Verify on real hardware** (§12.4): minimize the window, stream from the phone, and confirm the cadence. If WebView2 freezes the page outright, which shouldn't happen unless the host calls `TrySuspend`, fall back to "hide to tray without minimizing" (point 6).
- **Sleep.** The "Keep this PC awake while remote is on" setting is on by default. When remote is on and (a client is connected or a run is active), a dedicated `std::thread` calls `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` and parks. The request is tied to that thread, so stopping means unparking it, and the thread clears the request and exits. This needs `windows-sys` feature `Win32_System_Power`. The display may still turn off.
- **Close-to-tray (phase 2).** When remote is on, closing the window hides it to a tray icon instead of quitting. This uses the `tauri` feature `tray-icon` and `on_window_event(CloseRequested → api.prevent_close(); window.hide())`. Tray menu: Show, Stop remote, Quit.
- **Computer use.** `hideWindow()` minimizes the window during computer-use steps. The remote keeps working, because only the window is minimized.

---

## 3. Crates and Cargo changes

Verified: a scratch crate with exactly these dependencies compiled and ran on `rustc 1.92.0`. It built an axum router with a WebSocket route, `into_make_service_with_connect_info::<SocketAddr>()`, a QR SVG, `getrandom::fill` and `if_addrs::get_if_addrs()`. The resolved graph: axum 0.8.9, tokio 1.54.1, tokio-tungstenite 0.29.0, qrcode 0.15.0, if-addrs 0.15.0, getrandom 0.3.4, sha2 0.10.9, subtle 2.6.1, futures-util 0.3.34. hyper 1.x, http 1.x, tower 0.5 and tower-http 0.6 were already in the lockfile.

```toml
[package]
# add: makes cargo's resolver pick dependency versions that build on 1.92
rust-version = "1.92"
resolver = "3"          # MSRV-aware resolution (cargo ≥ 1.84), valid with edition 2021

[dependencies]
# change: add "net" (axum's tokio feature also enables it; be explicit)
tokio = { version = "1", features = ["process", "time", "io-util", "rt", "macros", "sync", "net"] }
# new
axum = { version = "0.8.9", default-features = false, features = ["http1", "json", "query", "tokio", "ws"] }
qrcode = { version = "0.15", default-features = false, features = ["std", "svg"] }   # no `image` dep
if-addrs = "0.15"
getrandom = "0.3"
sha2 = "0.10"
subtle = "2.6"
futures-util = { version = "0.3", default-features = false, features = ["sink", "std"] }
# base64 0.22 and serde/serde_json are already present

[target.'cfg(windows)'.dependencies]
# change: add Win32_System_Power for SetThreadExecutionState
windows-sys = { version = "0.61", features = ["Win32_Foundation", "Win32_Graphics_Gdi", "Win32_UI_WindowsAndMessaging", "Win32_UI_Input_KeyboardAndMouse", "Win32_UI_HiDpi", "Win32_System_Power"] }

[dev-dependencies]
tokio-tungstenite = "0.29"   # same version axum uses → no duplicate build
```

Notes:
- axum 0.8 path syntax is `/{param}`. The 0.7 `:param` form panics at startup.
- `Message::Text` holds `Utf8Bytes`, so use `Message::Text(json.into())`.
- No `tower-http`: CSP and security headers are added in a hand-written `middleware::from_fn` layer. No `governor`: the rate limiter is about 60 lines. No `async-trait`: the `Bridge` trait uses return-position `impl Future + Send`, which has been stable since Rust 1.75, with a generic `Hub<B>`.
- Binary size: roughly 400 to 600 KB more in release with `lto` and `opt-level="s"`. hyper is already linked through reqwest.

---

## 4. Rust design

### 4.1 File layout

```
src-tauri/
  Cargo.toml                    + deps above
  src/lib.rs                    + `pub mod remote;` + commands + .setup() + RunEvent::Exit shutdown
  src/remote.rs                 module root: RemoteConfig/RemoteStatus DTOs, TauriBridge, global RUNNING, Tauri commands
  src/remote/hub.rs             Hub<B>, Outbound, EventRing, subscriptions, permission table, forward()
  src/remote/http.rs            router(), security-header middleware, index/pair/pair_wait/whoami/logout/blob handlers
  src/remote/ws.rs              ws_upgrade(), client_loop()
  src/remote/auth.rs            tokens, PairingTicket, PendingDevice, DeviceStore (+ persistence), cookies, RateLimiter
  src/remote/net.rs             interfaces(), qr_svg(), KeepAwake
  src/remote/tests.rs           #[cfg(test)] unit + integration tests with MockBridge
  remote/index.html             the web client (include_str! from http.rs: "../../remote/index.html")
  remote/icon.svg               include_bytes!: favicon + apple-touch-icon + manifest icon
  examples/remote_mock.rs       headless server with MockBridge + fake data (for Playwright / manual phone tests)
```

The asset folder `src-tauri/remote/` sits outside `src/` on purpose. It's data, not Rust source.

### 4.2 Public types (remote.rs)

```rust
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfig {
    /// IPs to listen on, e.g. ["192.168.0.194", "127.0.0.1"]. "0.0.0.0" only if user picks "All interfaces".
    pub bind: Vec<String>,
    pub port: u16,                    // default 47823; if busy, try port+1..=port+10 and report the actual port
    pub require_confirm: bool,        // default true: desktop must approve each new device
    pub allow_always: bool,           // default false: remote may use "Always allow" on approvals
    pub allow_escalation: bool,       // default false: remote may set Full access / turn on computer use
    pub read_only_can_stop: bool,     // default true: read-only devices may still press Stop
    pub keep_awake: bool,             // default true
    pub extra_hosts: Vec<String>,     // allowed Host values, e.g. "desk.tail1234.ts.net", "rc.example.com"
    pub behind_proxy: bool,           // trust X-Forwarded-{Proto,Host,For} / CF-Connecting-IP from loopback only
    pub idle_expiry_days: u32,        // default 30, sliding
    pub max_devices: usize,           // default 10
}

#[derive(Serialize)] #[serde(rename_all = "camelCase")]
pub struct RemoteStatus {
    pub running: bool,
    pub listening: Vec<String>,       // "192.168.0.194:47823", "127.0.0.1:47823"
    pub urls: Vec<RemoteUrl>,         // candidate URLs to show/QR (LAN, Tailscale IP, extra hosts)
    pub clients: Vec<ClientInfo>,     // live connections
    pub bridge_ready: bool,
    pub pairing_open_until: Option<u64>,
    pub error: Option<String>,
}
#[derive(Serialize)] pub struct RemoteUrl { pub label: String, pub url: String, pub kind: IfaceKind }
#[derive(Serialize)] pub struct ClientInfo { pub conn_id: u64, pub device_id: String, pub device_name: String, pub ip: String, pub since: u64 }
#[derive(Serialize)] pub struct DeviceInfo { pub id: String, pub name: String, pub user_agent: String, pub created_at: u64,
                                             pub last_seen_at: u64, pub last_ip: String, pub read_only: bool, pub online: bool }
#[derive(Serialize)] pub struct Pairing { pub url: String, pub code: String, pub qr_svg: String, pub expires_at: u64 }
#[derive(Serialize, Clone, Copy)] #[serde(rename_all = "lowercase")]
pub enum IfaceKind { Lan, Tailscale, Virtual, Loopback }
#[derive(Serialize)] pub struct NetIface { pub name: String, pub ip: String, pub kind: IfaceKind }
#[derive(Serialize, Deserialize, Clone)] pub struct AuditEntry { pub ts: u64, pub device: String, pub ip: String, pub action: String, pub detail: String }
```

### 4.3 Tauri commands (all registered in `lib.rs`)

```rust
#[tauri::command] pub async fn remote_start(app: tauri::AppHandle, config: RemoteConfig) -> Result<RemoteStatus, String>;
#[tauri::command] pub async fn remote_stop() -> Result<(), String>;               // closes sockets with bye{server_stopping}
#[tauri::command] pub fn remote_status() -> RemoteStatus;
#[tauri::command] pub fn remote_update_config(config: RemoteConfig) -> Result<RemoteStatus, String>; // non-bind fields live; bind/port → restart
#[tauri::command] pub fn remote_interfaces() -> Vec<NetIface>;
#[tauri::command] pub fn remote_open_pairing(url_base: String, ttl_secs: Option<u64>, read_only: bool) -> Result<Pairing, String>;
#[tauri::command] pub fn remote_close_pairing();
#[tauri::command] pub fn remote_confirm_device(pending_id: String, allow: bool, read_only: bool) -> Result<(), String>;
#[tauri::command] pub fn remote_devices() -> Vec<DeviceInfo>;
#[tauri::command] pub fn remote_set_device(device_id: String, name: Option<String>, read_only: Option<bool>) -> Result<(), String>;
#[tauri::command] pub fn remote_revoke(device_id: String) -> Result<(), String>;  // deletes + kicks live sockets (bye{revoked})
#[tauri::command] pub fn remote_revoke_all() -> Result<(), String>;
#[tauri::command] pub fn remote_audit(limit: Option<usize>) -> Vec<AuditEntry>;
// bridge (webview → Rust)
#[tauri::command] pub fn remote_bridge_ready(ready: bool);                       // hook mount/unmount; also on HMR
#[tauri::command] pub fn remote_reply(req_id: u64, ok: bool, data: Option<serde_json::Value>, error: Option<RemoteErrorDto>);
#[tauri::command] pub fn remote_emit(events: Vec<serde_json::Value>);            // sync on purpose: ordered on main thread
```

Tauri events (Rust → webview, `app.emit_to("main", …)`, needs `use tauri::Emitter`):

| Event | Payload | Purpose |
|---|---|---|
| `remote:request` | `BridgeRequest {reqId, device:{id,name,readOnly}, kind, payload}` | forwarded client request |
| `remote:subscriptions` | `{convIds: string[], clients: number}` | union of subscribed chats; `clients==0` turns the hook's diffing off |
| `remote:status` | `RemoteStatus` | badge and settings panel refresh (connect, disconnect, device change) |
| `remote:pair-request` | `{pendingId, deviceName, userAgent, ip, readOnly}` | shows the desktop confirmation dialog |
| `remote:audit` | `AuditEntry` | live activity log |

No capability changes are needed. App-defined commands are allowed by default, and `core:default` already includes event listen and emit.

### 4.4 Global state and lifecycle (remote.rs)

Following the `OnceLock` pattern in `mcp.rs`:

```rust
struct Running { hub: Arc<Hub<TauriBridge>>, shutdown: tokio::sync::watch::Sender<bool>, tasks: Vec<tauri::async_runtime::JoinHandle<()>> }
fn running() -> &'static std::sync::Mutex<Option<Running>>;   // OnceLock-initialised

pub struct TauriBridge {
    app: tauri::AppHandle,
    pending: std::sync::Mutex<HashMap<u64, oneshot::Sender<Result<Value, RemoteError>>>>,
    next_id: AtomicU64,
    ready: AtomicBool,
}
impl Bridge for TauriBridge { /* emit remote:request, await oneshot with timeout */ }

pub fn init(app: &tauri::AppHandle);          // called in Builder::setup; loads DeviceStore path (app_data_dir/remote)
pub fn shutdown_blocking();                   // RunEvent::Exit: send shutdown, clear keep-awake, flush device store
```

`remote_start` does the following:
1. Validates the config: the port isn't 0, and each bind IP parses and belongs to a current interface or is loopback.
2. Binds a `tokio::net::TcpListener` for each address. If the port is busy, it tries the next 10 ports.
3. Builds `Hub::new(cfg, devices_path, bridge)`.
4. Spawns, on `tauri::async_runtime`, `axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(watch_rx)` for each listener.
5. Starts `KeepAwake` if configured and emits `remote:status`.

### 4.5 Hub (hub.rs)

```rust
pub trait Bridge: Send + Sync + 'static {
    fn request(&self, req: BridgeRequest, timeout: Duration) -> impl Future<Output = Result<Value, RemoteError>> + Send;
    fn notify(&self, n: Notice);              // Subscriptions / Status / PairRequest / Audit
    fn ready(&self) -> bool;
}

pub struct Hub<B: Bridge> {
    pub cfg: std::sync::RwLock<RemoteConfig>,
    pub epoch: String,                                  // random 64-bit hex per start
    seq: AtomicU64,
    ring: std::sync::Mutex<EventRing>,                  // VecDeque<Arc<Outbound>>, caps 4096 events / 8 MiB
    tx: tokio::sync::broadcast::Sender<Arc<Outbound>>,  // capacity 1024; a lagging client gets `resync`
    pub devices: std::sync::Mutex<DeviceStore>,
    pub pairing: std::sync::Mutex<Option<PairingTicket>>,
    pub pending: std::sync::Mutex<HashMap<String, PendingDevice>>,
    pub limiter: RateLimiter,
    clients: std::sync::Mutex<HashMap<u64 /*conn*/, ClientEntry>>,   // device_id, ip, subs, kick: oneshot
    next_conn: AtomicU64,
    pub bridge: B,
}

pub struct Outbound { pub seq: u64, pub conv_id: Option<String>, pub json: Utf8Bytes /* pre-serialized evt frame */ }

impl<B: Bridge> Hub<B> {
    pub fn new(cfg: RemoteConfig, store_dir: PathBuf, bridge: B) -> Arc<Self>;
    pub fn publish(&self, events: Vec<Value>);                                  // stamp seq, ring, broadcast
    pub fn replay_since(&self, last_seq: u64, subs: &HashSet<String>) -> Option<Vec<Arc<Outbound>>>; // None → resync
    pub async fn forward(&self, dev: &Device, kind: &str, payload: Value) -> Result<Value, RemoteError>;
    pub fn register_client(&self, dev: &Device, ip: IpAddr) -> (u64, oneshot::Receiver<ByeReason>);
    pub fn unregister_client(&self, conn: u64);
    pub fn set_subscriptions(&self, conn: u64, conv_ids: Vec<String>);         // recompute union → bridge.notify
    pub fn kick_device(&self, device_id: &str, why: ByeReason);
    pub fn audit(&self, dev: &Device, ip: IpAddr, action: &str, detail: &str);
}

/// Permission table: the single place that says what a message type is.
pub enum Route { Local, Forward { write: bool, timeout: Duration } }
pub fn route(kind: &str, cfg: &RemoteConfig) -> Option<Route>;
```

Each event is serialized once (`Outbound.json`), so fan-out to N clients doesn't re-serialize. The filter key is `conv_id`, extracted at publish time from the event's `convId` for conv-scoped types.

### 4.6 HTTP surface (http.rs)

```rust
pub fn router<B: Bridge>(hub: Arc<Hub<B>>) -> axum::Router;
async fn guard<B: Bridge>(State(hub), ConnectInfo(addr), req: Request, next: Next) -> Response; // host check, headers, CSP nonce
async fn index<B: Bridge>(State(hub), Extension(nonce): Extension<Nonce>, headers: HeaderMap) -> Response;
async fn icon() -> Response;          async fn manifest() -> Response;
async fn pair<B: Bridge>(State(hub), ConnectInfo(addr), headers: HeaderMap, Json(req): Json<PairReq>) -> Response;
async fn pair_wait<B: Bridge>(State(hub), ConnectInfo(addr), headers: HeaderMap, Query(q): Query<PairWaitQ>) -> Response;
async fn whoami<B: Bridge>(State(hub), headers: HeaderMap) -> Response;
async fn logout<B: Bridge>(State(hub), ConnectInfo(addr), headers: HeaderMap) -> Response;
async fn blob<B: Bridge>(State(hub), Path((conv, msg, slot, idx)): Path<(String, String, String, u32)>, headers: HeaderMap) -> Response;
fn check_host(cfg: &RemoteConfig, local: SocketAddr, headers: &HeaderMap) -> Result<String /*host*/, StatusCode>;
fn check_origin(host: &str, headers: &HeaderMap) -> Result<(), StatusCode>;
fn client_ip(cfg: &RemoteConfig, peer: SocketAddr, headers: &HeaderMap) -> IpAddr; // proxy headers only from loopback + behind_proxy
```

| Method and path | Auth | Purpose and responses |
|---|---|---|
| `GET /` | none | Web client, served from `include_str!` with the `__NONCE__` placeholder filled in per response. `Cache-Control: no-store`. |
| `GET /icon.svg`, `GET /manifest.webmanifest` | none | Icon and manifest for "Add to Home Screen". |
| `POST /api/pair` | none, pairing must be open | Body `{secret?:string, code?:string, deviceName:string}` (max 4 KiB). Returns **200** `{status:"approved", device}` with Set-Cookie. Returns **202** `{status:"pending", pendingId, pollToken}` when desktop confirmation is required. Errors: **401** `bad_code`, **403** `pairing_closed`, **429** `rate_limited` (with `Retry-After`). |
| `GET /api/pair/wait?pending=…&poll=…` | poll token | Long-poll for up to 25 s. Returns 200 approved (Set-Cookie), 202 still pending, 403 denied, or 410 expired. |
| `GET /api/whoami` | cookie | 200 `{device:{id,name,readOnly}, desktop:{hostname, version}}` or 401. |
| `POST /api/logout` | cookie + Origin | Revokes this device and clears the cookie. 204. |
| `GET /ws` | cookie + Origin | WebSocket upgrade: `max_message_size` 8 MiB, `max_frame_size` 1 MiB. |
| `GET /api/blob/{conv}/{msg}/{slot}/{idx}` | cookie | `slot` ∈ `img`, `tool`, `att`. Forwards `blob.get` to the webview, decodes the data URL and serves the bytes with the right `Content-Type`, `Cache-Control: private, max-age=31536000, immutable` and `Content-Disposition: inline`. SVG gets `Content-Security-Policy: sandbox`. |

Security headers on every response:
- `Content-Security-Policy: default-src 'none'; script-src 'nonce-N'; style-src 'nonce-N'; img-src 'self' data: blob:; connect-src 'self' ws://HOST wss://HOST; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Resource-Policy: same-origin`
- `Permissions-Policy: camera=(), geolocation=(), microphone=(self)`
- `Cache-Control: no-store` on everything except blobs.

### 4.7 WebSocket loop (ws.rs)

```rust
pub async fn ws_upgrade<B: Bridge>(State(hub): State<Arc<Hub<B>>>, ConnectInfo(peer): ConnectInfo<SocketAddr>,
                                   headers: HeaderMap, ws: WebSocketUpgrade) -> Response;
async fn client_loop<B: Bridge>(hub: Arc<Hub<B>>, socket: WebSocket, dev: Device, ip: IpAddr);
```

`ws_upgrade` checks Host, then Origin, then the cookie, then the per-device connection count (4 at most) and the total (16 at most). It rejects with 403, 401 or 429 before upgrading.

`client_loop` works like this:
- It splits the socket and sends `hello`.
- It `select!`s over:
  1. Inbound frames. Each is parsed, rate-limited, routed, and forwarded in a spawned task so slow bridge calls don't block the loop. Replies go out through an `mpsc` to the writer.
  2. Broadcast receive. Conv-scoped events are filtered by subscription. On `RecvError::Lagged`, the loop sends `{"type":"resync"}`.
  3. The kick oneshot, which sends `bye` and closes.
  4. The shutdown watch.
  5. A 25 s ping interval. Two missed pongs close the connection.

Every 60 s at most, the loop updates the device's `last_seen_at`. The store is flushed on a 5 s debounce.

### 4.8 Auth primitives (auth.rs)

```rust
pub fn random_token() -> String;                         // 32 bytes getrandom → base64url (43 chars)
pub fn short_code() -> String;                           // 8 chars Crockford base32 (40 bits), shown "K7QM-4XPD"
pub fn normalize_code(input: &str) -> String;            // uppercase, strip -/space, map O→0, I/L→1
pub fn hash_token(t: &str) -> [u8; 32];                  // SHA-256
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool;                // subtle::ConstantTimeEq
pub fn cookie_name(port: u16) -> String;                 // "rc_sid_47823": cookies ignore ports; avoid collisions
pub fn session_cookie(name: &str, token: &str, secure: bool, max_age_days: u32) -> HeaderValue;
                                                         // HttpOnly; SameSite=Strict; Path=/; Max-Age=…; [Secure]
pub fn read_cookie(headers: &HeaderMap, name: &str) -> Option<String>;
pub fn sanitize_name(s: &str) -> String;                 // ≤40 chars, no control chars, fallback from UA ("iPhone · Safari")

pub struct PairingTicket { secret_hash: [u8;32], code: String, expires_at: u64, read_only: bool, attempts_left: u8, url_base: String }
pub struct PendingDevice { id: String, poll_hash: [u8;32], name: String, ua: String, ip: IpAddr, read_only: bool,
                           expires_at: u64, decision: Option<bool>, waker: tokio::sync::Notify }
pub struct Device { pub id: String, pub name: String, pub token_hash: [u8;32], pub created_at: u64, pub last_seen_at: u64,
                    pub last_ip: String, pub user_agent: String, pub read_only: bool }

pub struct DeviceStore { path: PathBuf, devices: Vec<Device>, dirty: bool }
impl DeviceStore {
    pub fn load(path: PathBuf) -> Self;                  // app_data_dir/remote/devices.json (token hashes only, hex)
    pub fn save(&mut self) -> io::Result<()>;            // write tmp + rename (atomic)
    pub fn authenticate(&mut self, token: &str, idle_days: u32) -> Option<Device>; // ct compare over all; expire idle
    pub fn add(&mut self, d: Device, max: usize) -> Result<(), &'static str>;
    pub fn revoke(&mut self, id: &str) -> bool;
    pub fn set(&mut self, id: &str, name: Option<String>, read_only: Option<bool>) -> bool;
}

pub struct RateLimiter { buckets: std::sync::Mutex<HashMap<(IpAddr, Bucket), TokenBucket>> }
pub enum Bucket { Pair, PairGlobal, WsConnect, Blob }
impl RateLimiter { pub fn check(&self, ip: IpAddr, b: Bucket) -> Result<(), Duration /*retry after*/>; pub fn sweep(&self); }
```

Per-connection message limiting is a `TokenBucket` local to `client_loop`.

### 4.9 Network helpers (net.rs)

```rust
pub fn interfaces() -> Vec<NetIface>;           // if_addrs; IPv4 first; classify; drop link-local 169.254/16, fe80::/10
fn classify(name: &str, ip: IpAddr) -> IfaceKind;
    // loopback → Loopback; 100.64.0.0/10 or fd7a:115c:a1e0::/48 or name "Tailscale" → Tailscale;
    // name starts with "vEthernet" / contains "WSL", "Hyper-V", "VirtualBox", "VMware", "Docker" → Virtual; else Lan
pub fn default_bind() -> Vec<String>;           // first Lan IPv4 (prefer "Wi-Fi"/"Ethernet" names) + "127.0.0.1"
pub fn qr_svg(url: &str) -> String;             // QrCode::with_error_correction_level(url, EcLevel::M), quiet zone,
                                                // min 240×240, dark "#111", light "#fff" (always light bg for scanners)
pub struct KeepAwake { stop: Arc<(Mutex<bool>, Condvar)>, thread: Option<JoinHandle<()>> }
impl KeepAwake { pub fn start() -> Self; pub fn stop(self); }   // SetThreadExecutionState on its own thread (Windows only)
```

The `if-addrs` output on this machine shows why classification matters: Tailscale (100.64.0.2), a second WireGuard overlay (`wt0` 100.105.x), WSL `vEthernet` (172.18.x) and Wi-Fi (192.168.0.194) all show up. The default must pick Wi-Fi. The UI labels the others ("Tailscale", "Virtual adapter: phones can't reach this").

---

## 5. Bridge on the React side

### 5.1 Files

```
src/remoteProtocol.ts          normative TS types for every frame (§9). Imported by remote.ts and the settings UI.
src/remoteDiff.ts              pure functions: summarize(conv), sanitizeMessage(msg, rev), diffConvs(prev, next, subs) → events
src/remote.ts                  useRemote(host, settings) hook + remoteTap (module-level, zero-cost when idle)
src/components/RemotePanel.tsx Settings → "Remote" section: switch, address, devices, permissions, activity, help
src/components/PairDialog.tsx  QR + URL + short code + countdown; incoming device confirmation
src/components/RemoteBadge.tsx title-bar pill "Remote · 2" (green when clients connected, amber when pairing open)
```

### 5.2 The `RemoteHost` interface

App.tsx is a 1400-line monolith that's likely to be split up in this release. So the hook depends only on an interface, which App.tsx (or a future store) provides:

```ts
export interface RemoteHost {
  getConversations(): Conversation[];                 // convsRef.current
  getStreaming(): ReadonlySet<string>;                // streamingIdsRef.current
  getApprovals(): Record<string, PendingApproval>;    // approvalsRef.current (see 5.4)
  getSettings(): Settings;                            // settingsRef.current
  getModels(): ModelInfo[];
  sendTo(convId: string, text: string, atts: Attachment[], opts: { via: RemoteVia }): Promise<{ messageId: string }>;
  createConversation(init: Partial<Conversation>, opts: { activate: false }): Conversation;
  stop(convId: string): void;
  decide(callId: string, d: "once" | "always" | "deny"): boolean;   // false if no longer pending
  regenerate(convId: string, messageId?: string): void;
  continueRun(convId: string): void;                  // generateFromHistory for a specific conv
  compact(convId: string, focus: string): void;
  updateConv(id: string, fn: (c: Conversation) => Conversation, touch?: boolean): void;
  killCommand(callId: string): void;
  undo(convId: string, messageId: string): Promise<void>;
  call<T>(cmd: string, args: Record<string, unknown>): Promise<T>;   // agent.ts `call` (list_dir_entries, read_file, list_files_json, view_image)
  toast(text: string): void;
}
export function useRemote(host: RemoteHost, cfg: RemoteSettings): RemoteUiState;
export const remoteTap: { delta(convId: string, msgId: string, d: StreamDelta): void; active(convId: string): boolean };
```

### 5.3 Required App.tsx changes (small and local)

1. **`sendTo(convId, …)`**: extract the body of `send` so it takes an explicit conversation id and an optional `via`. `send` becomes `sendTo(activeId, …)`. Remote sends must not change the desktop's `activeId`.
   - If `controllers.current.has(convId)`, a remote send is refused with `busy`. Today `runTurn` silently returns in that case, which would leave an orphan user message.
2. **`newConversation(init, {activate})`**: with `activate:false`, skip `setActiveId`, the composer focus and the reuse of an empty chat.
3. **Approvals carry context.** In `runToolCall`, `setApprovals` stores `{reason, outside, convId, toolName, args: tc.function.arguments, createdAt}`. Add an `approvalsRef`. `PendingApproval` extends the existing `Approval` type, so `ToolCard` keeps working.
4. **`ChatMessage.via?: { deviceId: string; deviceName: string }`**: stamped on user messages sent remotely. `MessageView` shows a small "from Pixel 8" label.
5. **Tap**: one line in `generateOnce`'s `onDelta`: `remoteTap.delta(conv.id, asst.id, d);`.
6. **`Settings.remote: RemoteSettings`**, in `DEFAULT_SETTINGS`, a camelCase mirror of `RemoteConfig` plus `enabled`. If `enabled` is true at launch, the hook calls `remote_start`.
7. **`streamingIdsRef`** next to the existing refs. Mount `useRemote(host, settings.remote)` once in `App`.
8. **Slash commands from remote.** Only the safe subset runs: `compact`, `clear`, `new`, `mode` (subject to the escalation cap), `cost`, `init`, `review`, `summarize`. `model`, `folder`, `params`, `mcp` and `computer` open desktop UI or escalate, so the reply is "Not available remotely". The remote client offers native controls for model and mode instead.

### 5.4 Request handlers in the hook (by `kind`)

| kind | Handler |
|---|---|
| `sync` | `{conversations: summarize(all, sorted by pinned and updatedAt), streaming, approvals, settings: publicSettings(s), workspaces: s.recentFolders}` |
| `conv.get` | Finds the conversation and slices `limit` messages before `before`. Returns `{conv: detail(c), messages: sanitizeMessage(...)[], hasMore}`. |
| `msg.full` | Full message, untruncated, capped at 2 MiB |
| `chat.send` | Validates and converts attachments, then `host.sendTo` |
| `chat.new` | Checks the mode, workspace (must be in `recentFolders`) and `agentMode` cap. Then `createConversation`, and optionally `sendTo` with the initial text. |
| `chat.stop` | `host.stop` |
| `chat.regenerate` | `host.regenerate` |
| `chat.continue` | `host.continueRun` |
| `chat.compact` | `host.compact` |
| `approval.decide` | Refuses `"always"` unless `cfg.allowAlways`. Then `host.decide`, plus an audit entry. |
| `tool.kill` | `host.killCommand` (only if the callId belongs to a running tool in a conversation) |
| `tool.undo` | `host.undo` |
| `conv.update` | Whitelisted patch: `title`, `model`, `agentMode`, `pinned`, `mcpOff`, `computerUse`. `agentMode:"full"` and `computerUse:true` require `cfg.allowEscalation`. |
| `models.list` | Favorites, models recently used in conversations, and `query` matches (top 30), each as `ModelLite` |
| `files.list` | `call("list_dir_entries", {root: conv.workspace, path})` |
| `files.read` | `call("read_file", {root, path, offset: null, limit: 2000, allowOutside: false})`, capped at 512 KiB. Images go through `view_image`, which returns a blob reference. |
| `files.search` | `call("list_files_json", {root, query, limit: 30})`, for @-mention autocomplete |
| `blob.get` | Returns the data URL for (conv, msg, slot, idx) |

All file operations use the conversation's own workspace with `allowOutside:false`. The backend's `checked()` already rejects `..` escapes.

### 5.5 Sanitizing for the wire (`sanitizeMessage`)

- **Dropped:** `debug`, `logprobs`, `reasoningDetails`.
- **Attachments:** become `{name, kind, size, blob?: "/api/blob/c/m/att/i"}`. Text attachments are cut to a 2 KB preview.
- **`images` and `toolImages`:** become blob URL lists, so base64 never goes over the WebSocket.
- **Tool messages:** `content` is capped at 16 KB, with `truncated:true` when cut.
- **Tool calls:** `toolCalls[].function.arguments` is capped at 8 KB.
- **`toolMeta`:** reduced to `{path, from, to, created}`, enough to show a diff label and offer Undo. Diffs are rendered client-side from the tool call arguments.
- **Stats:** reduced to `{model, provider, promptTokens, completionTokens, reasoningTokens, cost, durationMs, ttftMs, finishReason}`.

### 5.6 Diff engine (`diffConvs`)

- The engine keeps `prev: Map<convId, Conversation>` and, for subscribed chats, `prevMsgs: Map<msgId, ChatMessage>` plus `rev: Map<msgId, number>`.
- For each conversation in `next`, a reference-equal object is skipped. Otherwise:
  - **Summary:** if the summary fields changed, it emits `conv.upsert`.
  - **Subscribed chats:** if message ids changed in a way other than appending (because of edit, branch, `/clear`, compaction or delete), it emits `msg.reset`. Otherwise it emits `msg.upsert` for each new message or message whose object changed, with `rev+1`.
  - **Streaming messages:** for a message that is `pending` and changed only in `content` or `reasoning`, `msg.upsert` is **suppressed**. The tap already streamed those deltas. A final upsert is sent when `pending` flips to false. This stops 30 Hz full-content upserts, which would be O(n²) in bytes.
- Conversations removed from `next` produce `conv.remove`.
- `streamingIds` drives `run.state`. Approval map changes drive `approval.add` and `approval.remove`, with `outcome` and `by`.
- Cost: the work is proportional to the number of changed conversations plus the messages in subscribed conversations, all reference compares. When `clients == 0`, the effect returns immediately.

---

## 6. Security

### 6.1 Threat model

| Adversary | Capability | Main defenses |
|---|---|---|
| Other device on the same Wi-Fi (guest, roommate, coffee shop) | Can reach the port and sniff plaintext HTTP | Off by default; pairing open only while the dialog shows; desktop confirmation; 256-bit secrets; rate limits; a **plaintext warning** that recommends Tailscale (WireGuard) on untrusted networks; strong advice not to enable on Public networks |
| Malicious website in a browser on the LAN or the desktop | Cross-origin requests, DNS rebinding to 192.168.x.x or 127.0.0.1 | Host allowlist (421 otherwise); Origin check on POST and WS (403); SameSite=Strict cookie; no CORS headers at all |
| Prompt-injected model output or tool output rendered on the phone | HTML or JS in the content | Escape-first Markdown renderer; nonce CSP (no inline handlers, no remote scripts, `img-src 'self' data: blob:` so no exfiltration through images); links limited to `http:`/`https:` with `rel="noopener noreferrer"`; SVG blobs sandboxed |
| Stolen or lost phone | Has a valid cookie | Per-device revoke on the desktop; sliding idle expiry; read-only devices; caps on remote actions; audit log |
| Leaked `devices.json` | File contents | Only SHA-256 hashes of tokens are stored |
| Shoulder-surfed QR or code | Pairing secret | Single-use; 10-minute TTL; desktop confirmation shows device name and IP |

### 6.2 Pairing flow

```mermaid
sequenceDiagram
  participant U as User (desktop)
  participant W as Webview
  participant R as Rust server
  participant P as Phone browser
  U->>W: Settings → Remote → "Pair a device"
  W->>R: remote_open_pairing(urlBase, ttl=600, readOnly)
  R-->>W: {url: "http://192.168.0.194:47823/#p=<43ch>", code: "K7QM-4XPD", qrSvg, expiresAt}
  P->>R: GET / (scanned URL; fragment stays in browser)
  R-->>P: index.html (CSP nonce)
  P->>P: read location.hash, history.replaceState(null,"","/")
  P->>R: POST /api/pair {secret, deviceName:"Pixel 8 · Chrome"} (Origin checked)
  R->>R: ticket open? ct_eq(sha256(secret), ticket.secret_hash) → consume ticket
  alt requireConfirm
    R-->>P: 202 {pending, pendingId, pollToken}
    R->>W: event remote:pair-request {pendingId, name, ua, ip}
    W->>U: "Allow Pixel 8 · Chrome (192.168.0.31)?" [Allow] [Allow read-only] [Deny]
    U->>W: Allow
    W->>R: remote_confirm_device(pendingId, true, false)
    P->>R: GET /api/pair/wait (long-poll) → 200 + Set-Cookie rc_sid_47823
  else no confirm
    R-->>P: 200 + Set-Cookie rc_sid_47823
  end
  P->>R: GET /ws (cookie + Origin) → hello
```

Rules:
- **Pairing is closed by default.** It opens only through `remote_open_pairing`, which the dialog calls, and closes when the dialog closes, when the TTL runs out (10 minutes), or after one device pairs successfully. To pair another device, open the dialog again.
- The **secret** is 32 random bytes, base64url-encoded, and sent only in the URL **fragment**, so it's never in server logs, the `Referer` header or proxy logs. It's single-use.
- The **short code** is 8 Crockford-base32 characters (40 bits), typed into the pair screen when the camera can't scan. A ticket allows 5 failed attempts in total, after which it's burned and the dialog shows "Too many wrong codes: new code generated". Odds of guessing the code are about 5/2^40.
- **Rate limits:** `/api/pair` allows 5 per minute per IP and 20 per minute globally. Failures are written to the audit log.
- **Session tokens:**
  - 32 random bytes in cookie `rc_sid_<port>` with `HttpOnly; SameSite=Strict; Path=/; Max-Age=<idle days>`.
  - `Secure` is set when the request came through a trusted proxy with `X-Forwarded-Proto: https`.
  - The device record stores `sha256(token)`. Authentication compares in constant time.
  - `last_seen_at` slides the idle expiry (default 30 days).
- The client never sees or stores the token in JS: the cookie is HttpOnly. localStorage keeps only the device name and per-chat drafts.
- Cookies are per host, not per port. That's why the port is in the cookie name. Changing the LAN IP (DHCP) changes the origin and needs re-pairing. The help text suggests a DHCP reservation, or the Tailscale MagicDNS name, which is stable.

### 6.3 Request validation

- **Host allowlist:** the Host header (or `X-Forwarded-Host` from a trusted loopback proxy) must be one of:
  - `{bound IP}:{port}` for each bound IP
  - `localhost:{port}` or `127.0.0.1:{port}` when loopback is bound
  - the configured `extra_hosts`, with or without a port.

  Anything else gets **421 Misdirected Request** before routing. This is the DNS-rebinding defense.
- **Origin:** POST and `/ws` require `Origin` == `http://{host}` or `https://{host}` for the validated host. A missing Origin on these routes is rejected; browsers always send it there. No `Access-Control-*` headers are ever sent.
- **Size limits:**
  - `DefaultBodyLimit::max(4096)` on `/api/pair`
  - WebSocket messages up to 8 MiB (enough for 2 to 3 downscaled photos)
  - per-attachment caps: images 4 MiB after client downscaling, PDFs 6 MiB, text 512 KiB
  - at most 8 attachments per message.
- **Rate limits per connection:** 30 frames per second burst and 10 per second sustained. Above that, Rust replies `rate_limited`, and after 5 strikes it closes with 1008. Per device: at most 4 sockets. In total: at most 16 sockets and 10 devices.
- **Input hygiene:** Rust only inspects `id` and `type`. The webview validates payloads with small hand-written guards in `remote.ts`. Strings are length-capped: text 200 KB, title 200, model id 200, path 1024.

### 6.4 What a remote device can do (permission table)

| Message | Normal device | Read-only device |
|---|---|---|
| `ping`, `resume`, `subscribe`, `unsubscribe`, `sync`, `conv.get`, `msg.full`, `models.list`, `files.list`, `files.read`, `files.search` | ✓ | ✓ |
| `chat.stop`, `tool.kill` | ✓ | ✓ if `readOnlyCanStop` (default on). Stopping only reduces activity. |
| `chat.send`, `chat.new`, `chat.regenerate`, `chat.continue`, `chat.compact`, `tool.undo`, `conv.update` | ✓ | ✗ `read_only` |
| `approval.decide` once/deny | ✓ | ✗ |
| `approval.decide` always | only if `allowAlways` | ✗ |
| `conv.update agentMode:"full"`, `computerUse:true`; `chat.new` with those | only if `allowEscalation` | ✗ |
| Workspace selection | only from desktop `recentFolders` | ✗ |
| Settings, API key, MCP config, chat deletion | never (v1) | never |

The read-only flag is enforced in **Rust** (by route) and again in the hook (defense in depth). The caps are enforced in the hook, because it understands the payload.

### 6.5 Visibility and audit

- **Title-bar badge:**
  - "Remote · N" when N devices are connected, with a tooltip listing them.
  - Amber "Pairing open 9:41" while a pairing ticket is live.
  - A **one-click Stop remote**.
- **Toasts:** "Pixel 8 connected" and "Pixel 8 approved run_command".
- **Messages sent remotely** show "from Pixel 8".
- **Audit log:** `app_data_dir/remote/audit.jsonl`, rotated at 1 MiB, shown in Settings → Remote → Activity. It records pairing attempts and results, connects, disconnects, sends (first 80 chars), approvals with tool name and decision, stops, mode changes, revocations and rate-limit hits.

### 6.6 Warnings shown in the UI (exact copy)

- When enabling: "Remote access lets paired devices read your chats and run the agent on this PC, including approving commands. Only pair devices you own. Traffic on your local network is **not encrypted**. On networks you don't fully trust, use Tailscale instead."
- When Windows Firewall prompts (first start): "Windows will ask whether RouterChat can use the network. Choose **Private networks** only." Dev builds (`target\debug\routerchat.exe`) trigger their own prompt.
- When binding "All interfaces": "This also listens on virtual and VPN adapters."
- `allowAlways` / `allowEscalation` toggles: "A paired device could then let the agent run commands or control your screen without asking."
- When `extra_hosts` contains a public hostname and `behind_proxy` is on: "Anyone on the internet can reach the pairing page. Protect it with Cloudflare Access or keep pairing closed." Pairing still needs the secret.

### 6.7 What is deliberately NOT done

- No built-in TLS on LAN. Self-signed certificates give scary browser warnings and can't be pinned from a QR code in mobile browsers. Encrypted transport is delegated to Tailscale (WireGuard) or to `tailscale serve` / Cloudflare (real certificates).
- No CORS and no JSON API for third-party tools in v1. The only client is the embedded page.
- No remote access to settings or secrets.

---

## 7. Reaching the desktop beyond the LAN (no built-in relay)

Settings → Remote → "Access from anywhere" explains the options and offers buttons such as "Copy command".

### 7.1 Tailscale (recommended)

1. Install Tailscale on the PC and the phone, signed in to the same tailnet.
2. **Option A, direct (simplest).** In Remote settings, tick the "Tailscale 100.x.y.z" address. RouterChat binds it in addition to Wi-Fi. Pair through the QR's Tailscale URL. The address dropdown in the pair dialog lists every reachable URL. Traffic is encrypted by WireGuard end to end, even though the URL is `http://`.
3. **Option B, HTTPS with a real certificate (enables Web Push, PWA install and `crypto.subtle`).**
   1. Keep `127.0.0.1` bound and run `tailscale serve --bg --https=443 http://127.0.0.1:47823`.
   2. Add `desktop-name.tailnet-xxxx.ts.net` to **extra allowed hosts** and turn on **Behind proxy**.
   3. Pair through `https://desktop-name.tailnet-xxxx.ts.net/`. The cookie is then `Secure`.
   - Optional helper: if `tailscale.exe` is on PATH, `remote_interfaces` can run `tailscale status --json` and read `Self.DNSName` to pre-fill the hostname.
4. **Never** use `tailscale funnel`. It publishes the server to the whole internet. The UI says so.
5. The tailnet ACLs are an extra layer of protection.

### 7.2 Cloudflare Tunnel

1. Use a named tunnel: `cloudflared tunnel create routerchat` then `cloudflared tunnel route dns routerchat rc.example.com`. Its config has `ingress: - hostname: rc.example.com service: http://127.0.0.1:47823`.
2. **Required:** put a **Cloudflare Access** application (Zero Trust, free tier) in front of the hostname, with an email OTP or SSO policy, so the pairing page isn't open to the internet.
3. Add `rc.example.com` to extra hosts and turn on Behind proxy. RouterChat then uses `CF-Connecting-IP` for the client IP and `X-Forwarded-Proto` for the Secure cookie. Both are trusted only when the TCP peer is loopback.
4. WebSockets go through Cloudflare by default. Idle sockets are cut after about 100 s, so the 25 s ping keeps them alive.
5. Quick tunnels (`cloudflared tunnel --url …` → `*.trycloudflare.com`) are **discouraged**: the URL is public and random, and there's no Access. If used, RouterChat still requires the 256-bit secret, the code path is rate-limited, and pairing is closed by default. The UI shows the public-exposure warning.

### 7.3 Other options

ZeroTier and plain WireGuard work like Tailscale option A: bind the adapter's IP, and `classify` labels it Virtual or Lan. ngrok works like Cloudflare, and needs ngrok's OAuth or IP policy for equivalent protection. Port forwarding on the router is **not supported** and gets a strong warning in the docs.

---

## 8. The remote web client (`src-tauri/remote/index.html`)

### 8.1 Constraints

- One file with inline `<style nonce>` and `<script nonce>`. No external requests and no frameworks. Budget about 80 KB uncompressed. Served `no-store`, so it always matches the binary's protocol.
- **Insecure-context limits on plain `http://` LAN:**
  - `crypto.randomUUID`, `crypto.subtle`, service workers, Notifications, Web Push, the async Clipboard API write, and possibly Web Speech are **unavailable**.
  - The client uses `crypto.getRandomValues` for ids, falls back to `document.execCommand('copy')`, and relies on the phone keyboard's dictation for voice.
  - These features light up automatically over HTTPS (§7.1 option B).
- Mobile first:
  - `viewport-fit=cover`, safe-area insets, 44 px touch targets, `100dvh` layout.
  - The composer stays above the keyboard using the `visualViewport` API.
  - `prefers-color-scheme` plus the desktop's theme as the default, and `prefers-reduced-motion`.
- At 900 px and wider: two panes (chat list | conversation) with the file tree as a right drawer. This is the "another computer" experience.
- Accessibility: semantic buttons, `aria-live="polite"` on the streaming message (throttled), focus management for sheets.

### 8.2 Internal structure (one `<script>`)

| Part | What it does |
|---|---|
| `net` | WebSocket lifecycle: connecting → hello → resume or sync → live → backoff. `request(type, payload): Promise` with an id→resolver map and a 20 s client timeout. Reconnects immediately on `online` and `visibilitychange`. |
| `store` | Plain object state, reducers per event type, and a subscriber list. Per conversation: `messages[]`, `byId`, `hasMore`, `lastSeq`. |
| `view` | Small keyed DOM helpers: no virtual DOM, render functions per screen. A streaming message updates only its own body element, and Markdown re-renders at most once per animation frame (falls back to 100 ms). |
| `md` | Escape-first Markdown subset: fenced code with a copy button, inline code, bold and italic, headings, lists, blockquotes, tables, links (`http`/`https` only) and autolinks. Never `innerHTML` with unescaped input. Built with `textContent` and `createElement`, or a string builder that escapes `& < > " '` before any markup is added. Math and syntax highlighting are out of scope: code blocks are monospace with a horizontal scroll. |
| `diff` | Renders `edit_file` / `write_file` arguments as a unified diff, like the desktop `ToolCard`. |
| `upload` | Gets files from an `<input type=file accept="image/*,application/pdf,text/*" multiple>`. Images are downscaled with canvas to a 2048 px long edge as JPEG at 0.85; others are read as data URL or text. Size caps match §6.3. |

### 8.3 Screens

1. **Pair**
   - With `#p=` in the URL: it auto-submits, showing "Waiting for approval on your PC…" and polling.
   - Without it: a code field (auto-formats `XXXX-XXXX`) plus a device-name field prefilled from the user agent.
   - States: wrong code, too many attempts, pairing closed ("Open Settings → Remote → Pair a device on your PC"), denied.
2. **Chats (home)**
   - Top bar: connection dot (green live, amber reconnecting, red offline with retry), desktop hostname, ⋯ menu.
   - **Approvals banner** when any are pending: "2 actions need approval →".
   - Search field, then Pinned and Recent lists. Each row shows the title, a model short name, a **Workspace** badge with the folder name (or "Chat"), a running spinner, an approval count badge and a relative time.
   - A FAB for **New**. Pull-to-refresh runs `sync`.
3. **New chat sheet**
   - A segmented **Chat | Workspace** control.
   - Workspace: a folder picker from recent folders, plus a permission mode (Read-only, Ask, Auto-edit; Full only if allowed).
   - Model chip opening the model picker: favorites, then recent, then search through `models.list`.
   - First message box. Start.
4. **Conversation**
   - Header: back, title (tap to rename), a model chip, a mode chip (workspace chats), and ⋯ (Files, Plan, Regenerate, Continue, Compact, Copy link).
   - Message list:
     - user bubbles with "from Pixel 8" labels and attachment thumbnails
     - assistant Markdown with a collapsible "Thinking" section for reasoning, and a streaming caret
     - tool calls as compact one-line cards (icon, title, status, duration) that expand to arguments or diff, output (truncated, "Load full"), images, and an **Undo** button for file changes
     - error rows with Retry
     - stats footer (tokens and cost) in small text.
   - **Plan strip:** collapsible todo list with progress, e.g. "3/7".
   - **Approval card**, docked above the composer while a call in this chat waits:
     - tool name and reason
     - the command, or the diff, or the outside-workspace paths, shown prominently
     - big **Allow** and **Deny** buttons; **Always allow** only if permitted
     - when several are pending, a stack ("1 of 3").
   - **Composer:** an auto-growing textarea, attach, and Send. While running it becomes **Stop** (red). There's @-mention autocomplete through `files.search` in workspace chats. Enter is newline on mobile, and Ctrl+Enter or the button sends. The desktop's `sendOnEnter` applies at 900 px and wider.
   - Lazy-load older messages on scroll-up with `before`. "Jump to latest" pill.
5. **Files (sheet or drawer)**
   - A lazy tree from `files.list` with gitignored entries dimmed.
   - Tapping a file opens a read-only viewer: line numbers, wrap toggle, text extracted from PDF/Word/Excel by the existing `read_file`, images inline.
   - Actions: "Mention in message", which inserts `@path`, and "Copy path".
6. **Approvals inbox**: every pending approval across chats, grouped by chat, each with Allow and Deny. Tapping one opens the chat.
7. **Device sheet** (⋯): device name, a read-only notice, connection details, the "Plaintext connection" notice when `location.protocol` is `http:` and the host isn't a 100.x address, and **Forget this device** (`POST /api/logout`).

Attention cues while the page is open:
- When `approval.add` arrives for a chat the phone isn't viewing: a top toast, `navigator.vibrate(200)` on Android, a flashing `document.title` ("(1) Approval needed"), and an optional short WebAudio beep (off by default).
- Over HTTPS (phase 3): Notifications and Web Push.

---

## 9. Protocol (v1)

All frames are UTF-8 JSON text frames. `src/remoteProtocol.ts` is normative, and the web client mirrors it in JSDoc typedefs. Field names are camelCase. Times are epoch milliseconds.

### 9.1 Envelope

```ts
// client → server
type ClientFrame = ClientMsg & { id?: number };       // id present ⇒ server replies with exactly one `res`

// server → client
type ServerFrame =
  | { type: "hello"; protocol: 1; app: { name: "RouterChat"; version: string }; desktop: { hostname: string };
      epoch: string; seq: number; device: { id: string; name: string; readOnly: boolean };
      bridgeReady: boolean; caps: RemoteCaps; limits: { maxMessageBytes: number; maxAttachments: number } }
  | { type: "res"; id: number; ok: true; data?: unknown; seq?: number }
  | { type: "res"; id: number; ok: false; error: RemoteError }
  | { type: "evt"; seq: number; event: RemoteEvent }
  | { type: "resync"; reason: "lagged" | "epoch" | "gap" }
  | { type: "bye"; reason: "revoked" | "server_stopping" | "expired" | "rate_limited" };

interface RemoteError { code: ErrorCode; message: string; retryAfterMs?: number }
type ErrorCode = "bad_request" | "unauthorized" | "forbidden" | "read_only" | "not_found" | "busy" | "conflict"
               | "rate_limited" | "too_large" | "desktop_unavailable" | "timeout" | "resync" | "internal";
interface RemoteCaps { allowAlways: boolean; allowEscalation: boolean; readOnlyCanStop: boolean }
```

### 9.2 Shared data types

```ts
type AgentMode = "read-only" | "ask" | "auto-edit" | "full";
interface ConvSummary {
  id: string; title: string; model: string; createdAt: number; updatedAt: number; pinned: boolean;
  kind: "chat" | "workspace"; workspace?: { path: string; name: string }; agentMode?: AgentMode;
  computerUse: boolean; mcpOff: boolean; messageCount: number; running: boolean; pendingApprovals: number;
  preview: string /* ≤140 chars of last user/assistant text */; cost: number;
}
interface ConvDetail extends ConvSummary { hasSystemPrompt: boolean; todos: Todo[]; alwaysAllow: string[] }
interface Todo { content: string; status: "pending" | "in_progress" | "completed" }
interface RMessage {
  id: string; rev: number; role: "system" | "user" | "assistant" | "tool"; createdAt: number;
  content: string; reasoning?: string; truncated?: boolean; pending?: boolean; error?: string;
  toolCalls?: { id: string; name: string; arguments: string; truncated?: boolean }[];
  toolCallId?: string; toolName?: string; toolStatus?: "running" | "ok" | "error" | "denied" | "cancelled";
  toolDurationMs?: number; toolMeta?: { path?: string; from?: string; to?: string; created?: boolean };
  undone?: boolean; summary?: boolean;
  attachments?: { kind: "image" | "pdf" | "audio" | "text"; name: string; size: number; blob?: string; preview?: string }[];
  images?: string[];      // "/api/blob/{conv}/{msg}/img/{i}"
  toolImages?: string[];  // "/api/blob/{conv}/{msg}/tool/{i}"
  annotations?: { url: string; title?: string }[];
  stats?: { model?: string; provider?: string; promptTokens?: number; completionTokens?: number;
            reasoningTokens?: number; cost?: number; durationMs?: number; ttftMs?: number; finishReason?: string };
  via?: { deviceId: string; deviceName: string };
}
interface ApprovalInfo {
  callId: string; convId: string; convTitle: string; toolName: string; reason: string; outside: string[];
  args: string /* raw JSON, ≤16 KB */; argsTruncated?: boolean; createdAt: number;
}
interface PublicSettings {
  defaultModel: string; favorites: string[]; defaultAgentMode: AgentMode; theme: "dark" | "light";
  sendOnEnter: boolean; maxAgentSteps: number; agentModes: { id: AgentMode; label: string; hint: string }[];
}
interface ModelLite { id: string; name: string; contextLength?: number; promptPrice?: string; completionPrice?: string;
                      vision: boolean; tools: boolean; reasoning: boolean }
interface UploadAttachment { kind: "image" | "pdf" | "audio" | "text"; name: string; mime: string; dataUrl?: string; text?: string }
interface DirEntry { name: string; path: string; is_dir: boolean; size: number; ignored: boolean }  // as list_dir_entries
```

### 9.3 Client → server messages

| type | Payload | `res.data` | Route |
|---|---|---|---|
| `ping` | `{t: number}` | `{t, serverTime}` | Local |
| `resume` | `{epoch: string, lastSeq: number}` | `{replayed: number}` or error `resync` | Local |
| `subscribe` | `{convIds: string[]}` (replaces the set; max 8) | `{}` | Local |
| `unsubscribe` | `{convIds: string[]}` | `{}` | Local |
| `sync` | `{}` | `{conversations: ConvSummary[], streaming: string[], approvals: ApprovalInfo[], settings: PublicSettings, workspaces: string[]}` | Forward (read) |
| `conv.get` | `{convId, limit?: number /*60, ≤200*/, before?: string}` | `{conv: ConvDetail, messages: RMessage[], hasMore: boolean}`, with `res.seq` set | Forward (read) |
| `msg.full` | `{convId, msgId}` | `{message: RMessage}` | Forward (read) |
| `models.list` | `{query?: string, limit?: number}` | `{favorites: ModelLite[], recent: ModelLite[], results: ModelLite[]}` | Forward (read) |
| `files.list` | `{convId, path: string /* "" = root */}` | `{entries: DirEntry[]}` | Forward (read, 30 s) |
| `files.read` | `{convId, path}` | `{path, text, truncated: boolean, size: number, image?: string /* blob url */}` | Forward (read, 30 s) |
| `files.search` | `{convId, query}` | `{paths: string[]}` | Forward (read) |
| `chat.send` | `{convId, text, attachments?: UploadAttachment[], clientMsgId?: string}` | `{messageId}`; error `busy` if a run is active | Forward (write) |
| `chat.new` | `{mode: "chat"\|"workspace", model?, workspace?, agentMode?, text?, attachments?}` | `{convId, messageId?}` | Forward (write) |
| `chat.stop` | `{convId}` | `{}` | Forward (stop) |
| `chat.regenerate` | `{convId, messageId?}` | `{}` | Forward (write) |
| `chat.continue` | `{convId}` | `{}` | Forward (write) |
| `chat.compact` | `{convId, focus?: string}` | `{}` | Forward (write) |
| `approval.decide` | `{callId, decision: "once"\|"always"\|"deny"}` | `{applied: boolean}` (false if already decided) | Forward (write) |
| `tool.kill` | `{convId, callId}` | `{}` | Forward (stop) |
| `tool.undo` | `{convId, messageId}` | `{}` | Forward (write) |
| `conv.update` | `{convId, patch: {title?, model?, agentMode?, pinned?, mcpOff?, computerUse?}}` | `{conv: ConvSummary}` | Forward (write) |

Rust answers `blob.get` from the HTTP blob route, not over the WebSocket. It reaches the hook as `remote:request` with `kind:"blob.get"` and payload `{convId, msgId, slot, index}`, and the reply data is `{dataUrl}`.

### 9.4 Server → client events (`evt.event`)

| type | Payload | Scope |
|---|---|---|
| `conv.upsert` | `{conv: ConvSummary}` | all |
| `conv.remove` | `{convId}` | all |
| `run.state` | `{convId, running: boolean}` | all |
| `approval.add` | `{approval: ApprovalInfo}` | all |
| `approval.remove` | `{callId, convId, outcome: "once"\|"always"\|"deny"\|"cancelled", by?: string /* "desktop" or device name */}` | all |
| `toast` | `{text, level: "info"\|"warn"\|"error"}` | all |
| `bridge.state` | `{ready: boolean}` (Rust-generated when the webview reloads) | all |
| `device.update` | `{readOnly: boolean, name: string}` (Rust-generated, this device only) | self |
| `conv.detail` | `{convId, conv: ConvDetail}` (mode, model, todos and similar changed) | subscribed |
| `todos` | `{convId, todos: Todo[]}` | subscribed |
| `msg.upsert` | `{convId, message: RMessage, afterId?: string /* insertion point */}` | subscribed |
| `msg.delta` | `{convId, msgId, field: "content"\|"reasoning", offset: number, text: string}` or `{convId, msgId, toolCalls: RMessage["toolCalls"]}` | subscribed |
| `msg.reset` | `{convId}`: refetch with `conv.get` | subscribed |

Client rules:
- Apply an event only if `seq > lastSeq`.
- Apply `msg.upsert` only if `rev` is newer.
- Apply `msg.delta` according to the offset rules in §2.4.
- On `resync`, run `sync` again and `conv.get` for the open chat.
- On `bye: revoked`, clear local state and show the Pair screen.

### 9.5 Examples

```json
{"id":1,"type":"resume","epoch":"9f2c41d0a7b3e611","lastSeq":1842}
{"type":"res","id":1,"ok":false,"error":{"code":"resync","message":"Too far behind"}}
{"id":2,"type":"sync"}
{"id":3,"type":"subscribe","convIds":["c0f3…"]}
{"id":4,"type":"conv.get","convId":"c0f3…","limit":60}
{"id":5,"type":"chat.send","convId":"c0f3…","text":"Run the tests and fix failures","clientMsgId":"r-8a1f"}
{"type":"evt","seq":1901,"event":{"type":"msg.upsert","convId":"c0f3…","message":{"id":"m1","rev":1,"role":"assistant","createdAt":1765012345678,"content":"","pending":true}}}
{"type":"evt","seq":1902,"event":{"type":"msg.delta","convId":"c0f3…","msgId":"m1","field":"content","offset":0,"text":"I'll run "}}
{"type":"evt","seq":1910,"event":{"type":"approval.add","approval":{"callId":"call_9","convId":"c0f3…","convTitle":"Fix tests","toolName":"run_command","reason":"Runs a shell command","outside":[],"args":"{\"command\":\"npm test\"}","createdAt":1765012349000}}}
{"id":6,"type":"approval.decide","callId":"call_9","decision":"once"}
{"type":"evt","seq":1911,"event":{"type":"approval.remove","callId":"call_9","convId":"c0f3…","outcome":"once","by":"Pixel 8 · Chrome"}}
{"id":7,"type":"chat.send","convId":"c0f3…","text":"hi"}
{"type":"res","id":7,"ok":false,"error":{"code":"read_only","message":"This device is view-only"}}
```

### 9.6 JSON Schema for client frames (validated by the hook; Rust checks only `type` and `id`)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "routerchat-remote/client-frame/v1",
  "type": "object",
  "required": ["type"],
  "properties": { "id": { "type": "integer", "minimum": 0 }, "type": { "type": "string", "maxLength": 32 } },
  "oneOf": [
    { "properties": { "type": { "const": "ping" }, "t": { "type": "number" } } },
    { "properties": { "type": { "const": "resume" }, "epoch": { "type": "string" }, "lastSeq": { "type": "integer" } }, "required": ["epoch", "lastSeq"] },
    { "properties": { "type": { "enum": ["subscribe", "unsubscribe"] }, "convIds": { "type": "array", "maxItems": 8, "items": { "$ref": "#/$defs/id" } } }, "required": ["convIds"] },
    { "properties": { "type": { "const": "sync" } } },
    { "properties": { "type": { "const": "conv.get" }, "convId": { "$ref": "#/$defs/id" }, "limit": { "type": "integer", "minimum": 1, "maximum": 200 }, "before": { "$ref": "#/$defs/id" } }, "required": ["convId"] },
    { "properties": { "type": { "const": "msg.full" }, "convId": { "$ref": "#/$defs/id" }, "msgId": { "$ref": "#/$defs/id" } }, "required": ["convId", "msgId"] },
    { "properties": { "type": { "const": "models.list" }, "query": { "type": "string", "maxLength": 200 }, "limit": { "type": "integer", "maximum": 100 } } },
    { "properties": { "type": { "enum": ["files.list", "files.read"] }, "convId": { "$ref": "#/$defs/id" }, "path": { "type": "string", "maxLength": 1024 } }, "required": ["convId", "path"] },
    { "properties": { "type": { "const": "files.search" }, "convId": { "$ref": "#/$defs/id" }, "query": { "type": "string", "maxLength": 200 } }, "required": ["convId", "query"] },
    { "properties": { "type": { "const": "chat.send" }, "convId": { "$ref": "#/$defs/id" }, "text": { "type": "string", "maxLength": 200000 }, "attachments": { "$ref": "#/$defs/atts" }, "clientMsgId": { "type": "string", "maxLength": 64 } }, "required": ["convId", "text"] },
    { "properties": { "type": { "const": "chat.new" }, "mode": { "enum": ["chat", "workspace"] }, "model": { "type": "string", "maxLength": 200 }, "workspace": { "type": "string", "maxLength": 1024 }, "agentMode": { "$ref": "#/$defs/mode" }, "text": { "type": "string", "maxLength": 200000 }, "attachments": { "$ref": "#/$defs/atts" } }, "required": ["mode"] },
    { "properties": { "type": { "enum": ["chat.stop", "chat.continue"] }, "convId": { "$ref": "#/$defs/id" } }, "required": ["convId"] },
    { "properties": { "type": { "const": "chat.regenerate" }, "convId": { "$ref": "#/$defs/id" }, "messageId": { "$ref": "#/$defs/id" } }, "required": ["convId"] },
    { "properties": { "type": { "const": "chat.compact" }, "convId": { "$ref": "#/$defs/id" }, "focus": { "type": "string", "maxLength": 2000 } }, "required": ["convId"] },
    { "properties": { "type": { "const": "approval.decide" }, "callId": { "type": "string", "maxLength": 128 }, "decision": { "enum": ["once", "always", "deny"] } }, "required": ["callId", "decision"] },
    { "properties": { "type": { "const": "tool.kill" }, "convId": { "$ref": "#/$defs/id" }, "callId": { "type": "string", "maxLength": 128 } }, "required": ["convId", "callId"] },
    { "properties": { "type": { "const": "tool.undo" }, "convId": { "$ref": "#/$defs/id" }, "messageId": { "$ref": "#/$defs/id" } }, "required": ["convId", "messageId"] },
    { "properties": { "type": { "const": "conv.update" }, "convId": { "$ref": "#/$defs/id" }, "patch": { "type": "object", "additionalProperties": false, "properties": {
        "title": { "type": "string", "maxLength": 200 }, "model": { "type": "string", "maxLength": 200 }, "agentMode": { "$ref": "#/$defs/mode" },
        "pinned": { "type": "boolean" }, "mcpOff": { "type": "boolean" }, "computerUse": { "type": "boolean" } } } }, "required": ["convId", "patch"] }
  ],
  "$defs": {
    "id": { "type": "string", "maxLength": 64 },
    "mode": { "enum": ["read-only", "ask", "auto-edit", "full"] },
    "atts": { "type": "array", "maxItems": 8, "items": { "type": "object", "required": ["kind", "name", "mime"], "properties": {
      "kind": { "enum": ["image", "pdf", "audio", "text"] }, "name": { "type": "string", "maxLength": 255 }, "mime": { "type": "string", "maxLength": 100 },
      "dataUrl": { "type": "string", "maxLength": 8388608 }, "text": { "type": "string", "maxLength": 524288 } } } }
  }
}
```

---

## 10. Desktop UI

The design aims to be easy to find without being intrusive.
- **Title bar:** a `RemoteBadge` appears only when remote is on: grey "Remote" when idle, green "Remote · 2" when devices are connected, amber "Pairing 9:41" while pairing is open. Clicking it opens a popover with connected devices, **Pair a device**, **Stop remote** and **Settings…**.
- **Command palette and slash commands:** "Remote: Pair a device", "Remote: Turn on/off". The `/remote` slash command opens the panel.
- **Settings → Remote** (`RemotePanel.tsx`), in order:
  1. Big switch **Remote access** with the warning paragraph (§6.6) and a status line ("Listening on 192.168.0.194:47823 and 127.0.0.1:47823").
  2. **Pair a device** button, which opens `PairDialog`.
  3. **Devices** list: name (editable), last seen, last IP, online dot, a **View only** toggle and **Revoke**. Below it, **Revoke all**.
  4. **Permissions for remote devices:** "Allow 'Always allow'" (off), "Allow Full access and computer use" (off), "View-only devices can press Stop" (on), "Ask me before a new device connects" (on).
  5. **Network:** address checkboxes from `remote_interfaces()`, labelled by kind, with Wi-Fi preselected and Tailscale offered. Then port, and "Keep this PC awake while remote is on".
  6. **Access from anywhere** (collapsed): the Tailscale and Cloudflare guidance from §7 with copyable commands, plus **Extra allowed hostnames** and **Behind a reverse proxy**.
  7. **Activity:** the last 200 audit entries.
- **PairDialog:**
  - A large QR from the SVG returned by Rust, inserted as an `<img src="data:image/svg+xml;utf8,…">` so no markup is injected. The URL appears below the QR.
  - An **Address** dropdown for LAN, Tailscale and custom hostnames, which regenerates the ticket.
  - The short code in big monospace (`K7QM-4XPD`), a countdown, "Pair as view-only", and Close.
  - When `remote:pair-request` arrives, the dialog switches to the confirmation view with device name, browser, IP and the three buttons. A confirmation request arriving while the dialog is closed (it can't, because pairing is closed then) is denied automatically.

---

## 11. Implementation plan and size estimates

| Phase | Contents | Size |
|---|---|---|
| **1 (MVP)** | Cargo deps; `remote.rs`, `hub.rs`, `http.rs`, `ws.rs`, `auth.rs`, `net.rs`; device persistence; pairing with QR and confirmation; `useRemote` with sync, conv.get, send, stop, approvals, deltas and resume; read-only; RemotePanel, PairDialog, RemoteBadge; web client screens 1, 2, 4, 6, 7; Rust tests | about 1,500 Rust lines, 700 TS, 1,800 HTML/JS/CSS |
| **2** | New chat sheet (Chat/Workspace), models list, files browser and viewer, blobs and uploads, undo, regenerate, continue, compact, conv.update; keep-awake; close-to-tray; audit UI; Playwright e2e; `remote_mock` example | about 1,200 lines |
| **3** | Tailscale DNS-name detection; HTTPS-only extras (PWA install, Notifications, Web Push with a service worker); optional view-only "screen" tab using `computer_screenshot` (separate off-by-default permission); trash-based delete | — |

---

## 12. Testing headlessly

### 12.1 Rust unit tests (`src-tauri/src/remote/tests.rs`, `cargo test --lib remote`)

- `auth`:
  - `random_token` is 43 base64url characters and unique over 10k draws
  - `short_code` uses only the Crockford alphabet; `normalize_code("k7qm-4xpo")` == `"K7QM4XP0"`
  - `ct_eq`
  - cookie building and parsing (quoted values, multiple cookies, the right name per port)
  - `sanitize_name` strips control characters and truncates
  - `DeviceStore` round-trips through a temp dir: tokens are never stored in plaintext (grep the file for the token), idle expiry, `max_devices`, revoke.
- `PairingTicket`: expiry; single use; 5 bad codes burn it; a secret works only while open.
- `RateLimiter`: burst then refill (time is injected via an `Instant` parameter in a `check_at` variant).
- `check_host`:
  - accepted: bound-IP:port, `localhost` when loopback is bound, extra hosts with and without port, `X-Forwarded-Host` only from loopback with `behind_proxy`
  - rejected: `evil.example`, `192.168.0.194.nip.io`, a wrong port.
- `check_origin`: exact `http`/`https` match only; `null` and missing Origin are rejected.
- `EventRing`: replay since seq, eviction by count and bytes, `None` when evicted, subscription filtering.
- `route()` table: every `ClientMsg` type in the schema has a route; read-only refusals; `chat.stop` depends on `read_only_can_stop`.
- `net::classify`: the adapter names seen on this machine ("Tailscale", "wt0" 100.105.x, "vEthernet (WSL (Hyper-V firewall))", "Wi-Fi").

### 12.2 Integration tests without Tauri (same file, `#[tokio::test]`)

`MockBridge` implements `Bridge` with an in-memory `Vec<ConvSummary>` and messages. On `chat.send` it spawns a task that publishes `msg.upsert`, five `msg.delta`s, an `approval.add`, and then waits for `approval.decide`. On `blob.get` it returns a 1×1 PNG data URL. A `delay` knob tests timeouts.

```rust
async fn start(cfg: RemoteConfig) -> (Arc<Hub<MockBridge>>, SocketAddr);           // binds 127.0.0.1:0
async fn pair(addr: SocketAddr, secret: &str) -> (reqwest::Client /*cookie jar*/, String /*cookie*/);
async fn ws(addr: SocketAddr, cookie: &str, origin: &str) -> WebSocketStream<MaybeTlsStream<TcpStream>>;
// tokio_tungstenite::connect_async(req) where req = format!("ws://{addr}/ws").into_client_request()?
//   + headers Origin / Cookie / Host
```

reqwest needs its `cookies` feature for a cookie jar. To avoid adding it, the tests read `Set-Cookie` manually.

Test cases:
- `pair_closed_by_default_403`
- `pair_with_secret_sets_httponly_samesite_cookie`
- `pair_requires_confirm_then_wait_returns_cookie` (the test calls `hub.confirm(pending, true)`)
- `short_code_wrong_5_times_burns_ticket`
- `pair_rate_limited_429_with_retry_after`
- `host_header_rebinding_421`
- `ws_bad_origin_403`, `ws_no_cookie_401`
- `hello_then_sync_roundtrip`
- `read_only_device_gets_read_only_error_and_bridge_not_called`
- `subscription_filters_msg_events`
- `resume_replays_missed_events` / `resume_wrong_epoch_requires_resync`
- `lagging_client_gets_resync` (tiny broadcast capacity in the test config)
- `revoke_sends_bye_and_closes`
- `bridge_timeout_returns_timeout_error`
- `bridge_not_ready_returns_desktop_unavailable`
- `blob_served_with_content_type_and_cache_headers`
- `index_has_csp_nonce_matching_script_tags`
- `oversized_frame_closes_1009`
- `server_stop_sends_bye_server_stopping`

### 12.3 Headless mock server and browser end-to-end

- `src-tauri/examples/remote_mock.rs` calls `routerchat_lib::remote::testing::serve_mock(port)`. This uses `#[doc(hidden)] pub mod testing` in `remote.rs`, which re-exports `MockBridge`; the module is compiled always so the example can use it.
  - Run `cargo run --example remote_mock -- --port 47999 --no-confirm`. It prints `http://127.0.0.1:47999/#p=…` and a code.
  - It serves the real `index.html` with fake chats, including one that streams forever and one with a pending `run_command` approval.
  - It's also useful for UI work on the client: edit `remote/index.html` and restart the example. No Tauri build is needed.
- `e2e/remote.spec.ts` (Playwright, dev-only: `npm i -D @playwright/test`; `npx playwright install chromium webkit`):
  - **Setup:** `webServer: { command: "cargo run --example remote_mock -- --port 47999 --no-confirm --print-secret-file target/pair.txt" }`; projects `devices["iPhone 13"]` (WebKit) and `devices["Pixel 7"]` (Chromium).
  - **Pair and stream:** pair through the fragment URL and assert the fragment is stripped (`page.url()` has no `#p=`). Open a chat, send, assert the streamed text appears incrementally, approve, Stop.
  - **Resilience:** go offline and back with `context.setOffline(true/false)` and assert resume without duplicated text.
  - **Read-only:** assert Send is disabled with a notice.
  - **XSS suite:** the mock has a message containing `<img src=x onerror=alert(1)>`, `[a](javascript:alert(1))`, `<script>`, and a fenced block with `</code><b>`. Assert `page.on('dialog')` never fires, the text renders literally, and no `<img>` or `<script>` exists in the message DOM.
  - **CSP:** assert no `securitypolicyviolation` events were logged during normal use.
- Webview hook: keep `src/remoteDiff.ts` pure and test it with **vitest** (`npm i -D vitest`):
  - append-only → `msg.upsert` per new message
  - edit/branch/clear → `msg.reset`
  - pending content-only change → no upsert
  - completion → upsert with `rev+1`
  - `sanitizeMessage` strips `debug`, base64 and secrets
  - `publicSettings` never contains `apiKey`, `extraHeaders` or `mcpServers` (property test over random `Settings`).

### 12.4 Manual checklist (Windows 11 plus a phone)

1. Turn remote on. The Windows Firewall prompt appears; choose Private only.
2. Pair with the QR (camera app → browser) and with the short code. Deny once to check the denied state.
3. Minimize RouterChat. From the phone, start a workspace run that streams a long answer. The cadence should stay smooth (deltas about 15 Hz). Repeat with the window hidden to the tray (phase 2). Repeat after leaving it minimized for 10 minutes (intensive throttling check).
4. Approve `run_command` from the phone while the desktop also shows the card. Approve on the desktop: the phone card disappears ("approved on desktop").
5. Lock the phone for 2 minutes during a run, then unlock: it resumes with no duplicated text.
6. Toggle the device to view-only on the desktop: the phone updates live and Send is disabled. Revoke: the phone returns to the Pair screen.
7. Change Wi-Fi (or the IP): the old origin fails, as expected, and re-pairing works.
8. Over Tailscale (100.x) from cellular data. Then with `tailscale serve` HTTPS: the cookie is `Secure` (check in DevTools).
9. Confirm the PC doesn't sleep during a remote run with keep-awake on (`powercfg /requests` lists RouterChat).

### 12.5 curl and websocat smoke tests (PowerShell users: run under Git Bash)

```sh
curl -i http://192.168.0.194:47823/api/whoami                                # 401
curl -i -H "Host: evil.example" http://192.168.0.194:47823/                  # 421
curl -i -X POST -H "Origin: http://evil.example" -H "Content-Type: application/json" \
     -d '{"code":"AAAA-AAAA","deviceName":"x"}' http://192.168.0.194:47823/api/pair   # 403
curl -i -X POST -H "Origin: http://192.168.0.194:47823" -H "Content-Type: application/json" \
     -d '{"code":"AAAA-AAAA","deviceName":"x"}' http://192.168.0.194:47823/api/pair   # 403 pairing_closed / 401 bad_code
websocat -H "Origin: http://192.168.0.194:47823" -H "Cookie: rc_sid_47823=…" ws://192.168.0.194:47823/ws
```

---

## 13. Risks and open questions

1. **WebView2 behaviour when minimized or hidden** (§2.6) is the main unknown. The design limits the damage (no timer dependence, a Web Lock, and close-to-tray instead of minimize), but it needs a measurement early in phase 1.
2. **App.tsx refactor collision.** Other v0.4 work will probably split App.tsx into stores or hooks. The `RemoteHost` interface is the contract; whoever restructures state implements it. The changes in §5.3 are small and should land together with that refactor.
3. **Storage redesign.** Moving from one idb key to per-conversation records doesn't affect remote, which reads in-memory state only. Pagination (`conv.get` with `before`) is ready for lazily loaded histories if the store starts paging messages.
4. **Concurrent input.** A desktop send and a phone send to the same chat during a run: v1 refuses with `busy`. A queued-message feature is an obvious follow-up and could be shared with the desktop composer.
5. **Multi-provider future.** The protocol carries model ids as opaque strings and `ModelLite` is provider-neutral, so adding providers needs no protocol change.
6. **IPv6.** Supported by binding (if-addrs returns v6), but QR URLs prefer IPv4. Host checks must handle bracketed `[fd7a::2]:47823`.
