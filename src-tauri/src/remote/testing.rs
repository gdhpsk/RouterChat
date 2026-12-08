//! Test and demo support (doc-hidden, always compiled so `examples/remote_mock.rs` can use it):
//! [`MockBridge`] answers every request kind from in-memory fake data, and [`serve_mock`] runs the
//! real server + web client without Tauri.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::oneshot;

use super::auth::Shared;
use super::hub::{Bridge, BridgeRequest, Hub, HubOptions, Notice, RemoteError};
use super::{bind_listeners, now_ms, Pairing, RemoteConfig};

/// 1×1 transparent PNG.
pub const PNG_1X1: &str =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/// The hub type used with the mock bridge.
pub type MockHub = Hub<Arc<MockBridge>>;

const DEMO_SVG: &str = "data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='180'%3E%3Crect width='320' height='180' fill='%232b6cb0'/%3E%3Ctext x='24' y='100' font-size='28' fill='white' font-family='sans-serif'%3ERouterChat%3C/text%3E%3C/svg%3E";

#[derive(Default)]
struct MockState {
    /// ConvSummary values, newest first
    convs: Vec<Value>,
    messages: HashMap<String, Vec<Value>>,
    details: HashMap<String, Value>,
    approvals: Vec<Value>,
    streaming: Vec<String>,
    revs: HashMap<String, u64>,
}

pub struct MockBridge {
    hub: OnceLock<Weak<MockHub>>,
    pub ready: AtomicBool,
    /// artificial latency before answering (tests timeouts)
    pub delay: Mutex<Duration>,
    /// every request kind received, in order
    pub calls: Mutex<Vec<String>>,
    /// every notice received, in order
    pub notices: Mutex<Vec<Notice>>,
    state: Mutex<MockState>,
    decisions: Mutex<HashMap<String, oneshot::Sender<String>>>,
    stops: Mutex<HashMap<String, Arc<AtomicBool>>>,
    next_id: AtomicU64,
}

impl Default for MockBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl MockBridge {
    /// Empty data set with one plain chat (`c1`).
    pub fn new() -> Self {
        let me = Self {
            hub: OnceLock::new(),
            ready: AtomicBool::new(true),
            delay: Mutex::new(Duration::ZERO),
            calls: Mutex::new(Vec::new()),
            notices: Mutex::new(Vec::new()),
            state: Mutex::new(MockState::default()),
            decisions: Mutex::new(HashMap::new()),
            stops: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        };
        {
            let mut st = me.state.lock().unwrap();
            let c = summary("c1", "First chat", "chat", None, now_ms() - 60_000);
            st.convs.push(c);
            st.messages.insert(
                "c1".into(),
                vec![
                    msg("u1", "user", "Hello", None, now_ms() - 60_000),
                    msg("a1", "assistant", "Hi! How can I help?", Some("u1"), now_ms() - 59_000),
                ],
            );
        }
        me
    }

    /// Rich fake data for the example server and manual phone checks.
    pub fn demo() -> Self {
        let me = Self::new();
        me.state.lock().unwrap().fill_demo();
        me
    }

    /// Connects the bridge to its hub (needed to publish events).
    pub fn attach(hub: &Arc<MockHub>) {
        let _ = hub.bridge.hub.set(Arc::downgrade(hub));
    }

    fn hub(&self) -> Option<Arc<MockHub>> {
        self.hub.get().and_then(Weak::upgrade)
    }

    pub fn set_delay(&self, d: Duration) {
        *self.delay.lock().unwrap() = d;
    }

    pub fn call_count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }

    /// Latest `remote:pair-request` pending id.
    pub fn last_pending_id(&self) -> Option<String> {
        self.notices.lock().unwrap().iter().rev().find_map(|n| match n {
            Notice::PairRequest(p) => Some(p.pending_id.clone()),
            _ => None,
        })
    }

    pub fn reconnect_requests(&self) -> usize {
        self.notices.lock().unwrap().iter().filter(|n| matches!(n, Notice::ReconnectRequest(_))).count()
    }

    fn id(&self, prefix: &str) -> String {
        format!("{prefix}{}", self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    fn publish(&self, events: Vec<Value>) {
        if let Some(h) = self.hub() {
            h.publish(events);
        }
    }

    fn next_rev(&self, id: &str) -> u64 {
        let mut st = self.state.lock().unwrap();
        let r = st.revs.entry(id.to_string()).or_insert(1);
        *r += 1;
        *r
    }

    /// Upserts a message in the store and publishes `msg.upsert`.
    fn upsert(&self, conv: &str, mut m: Value) {
        let id = m["id"].as_str().unwrap_or("").to_string();
        let rev = self.next_rev(&id);
        m["rev"] = json!(rev);
        let after = {
            let mut st = self.state.lock().unwrap();
            let list = st.messages.entry(conv.to_string()).or_default();
            if let Some(pos) = list.iter().position(|x| x["id"] == m["id"]) {
                list[pos] = m.clone();
                None
            } else {
                let after = list.last().and_then(|x| x["id"].as_str()).map(String::from);
                list.push(m.clone());
                after
            }
        };
        let mut ev = json!({ "type": "msg.upsert", "convId": conv, "message": m });
        if let Some(a) = after {
            ev["afterId"] = json!(a);
        }
        self.publish(vec![ev]);
    }

    fn append_content(&self, conv: &str, msg_id: &str, field: &str, text: &str) {
        let offset = {
            let mut st = self.state.lock().unwrap();
            let Some(m) = st.messages.get_mut(conv).and_then(|l| l.iter_mut().find(|x| x["id"] == msg_id)) else { return };
            let cur = m[field].as_str().unwrap_or("").to_string();
            let off = cur.encode_utf16().count();
            m[field] = json!(format!("{cur}{text}"));
            off
        };
        self.publish(vec![json!({ "type": "msg.delta", "convId": conv, "msgId": msg_id, "field": field, "offset": offset, "text": text })]);
    }

    fn get_msg(&self, conv: &str, id: &str) -> Option<Value> {
        self.state.lock().unwrap().messages.get(conv)?.iter().find(|m| m["id"] == id).cloned()
    }

    fn touch_conv(&self, conv: &str, status: &str, running: bool) {
        let c = {
            let mut st = self.state.lock().unwrap();
            let n = st.messages.get(conv).map(|l| l.len()).unwrap_or(0);
            let preview = st
                .messages
                .get(conv)
                .and_then(|l| l.iter().rev().find(|m| m["role"] == "user" || m["role"] == "assistant"))
                .and_then(|m| m["content"].as_str())
                .map(|s| s.chars().take(140).collect::<String>())
                .unwrap_or_default();
            let pending = st.approvals.iter().filter(|a| a["convId"] == conv).count();
            if running {
                if !st.streaming.iter().any(|s| s == conv) {
                    st.streaming.push(conv.to_string());
                }
            } else {
                st.streaming.retain(|s| s != conv);
            }
            let Some(pos) = st.convs.iter().position(|c| c["id"] == conv) else { return };
            let mut c = st.convs.remove(pos);
            c["updatedAt"] = json!(now_ms());
            c["messageCount"] = json!(n);
            c["preview"] = json!(preview);
            c["running"] = json!(running);
            c["pendingApprovals"] = json!(pending);
            c["status"] = json!(if pending > 0 { "needs-you" } else { status });
            st.convs.insert(0, c.clone());
            c
        };
        self.publish(vec![
            json!({ "type": "conv.upsert", "conv": c }),
            json!({ "type": "run.state", "convId": conv, "running": running }),
        ]);
    }

    fn is_running(&self, conv: &str) -> bool {
        self.state.lock().unwrap().streaming.iter().any(|s| s == conv)
    }

    /// Simulated agent turn: user message, streamed assistant text, a `run_command` call that
    /// needs approval, then the result and a closing sentence.
    fn spawn_turn(self: &Arc<Self>, conv: String, user_id: Option<String>) {
        let me = self.clone();
        let stop = Arc::new(AtomicBool::new(false));
        self.stops.lock().unwrap().insert(conv.clone(), stop.clone());
        tokio::spawn(async move {
            let asst = me.id("m");
            me.touch_conv(&conv, "running", true);
            let mut m = msg(&asst, "assistant", "", user_id.as_deref(), now_ms());
            m["pending"] = json!(true);
            m["turnId"] = json!(format!("t-{asst}"));
            me.upsert(&conv, m);
            for w in ["Let me ", "run the ", "tests ", "first ", "to see what fails.\n"] {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(40)).await;
                me.append_content(&conv, &asst, "content", w);
            }
            let call_id = me.id("call_");
            let decision = if stop.load(Ordering::SeqCst) {
                "cancelled".to_string()
            } else {
                let args = json!({ "command": "npm test", "timeoutSeconds": 120 }).to_string();
                if let Some(mut a) = me.get_msg(&conv, &asst) {
                    a["toolCalls"] = json!([{ "id": call_id, "name": "run_command", "arguments": args }]);
                    me.upsert(&conv, a);
                }
                let mut t = msg(&me.id("m"), "tool", "", Some(&asst), now_ms());
                t["toolCallId"] = json!(call_id);
                t["toolName"] = json!("run_command");
                t["toolStatus"] = json!("running");
                let tool_id = t["id"].as_str().unwrap_or("").to_string();
                me.upsert(&conv, t);
                let title = me.conv_title(&conv);
                let approval = json!({
                    "callId": call_id, "convId": conv, "convTitle": title, "toolName": "run_command",
                    "reason": "Runs a shell command", "outside": [], "args": args, "createdAt": now_ms()
                });
                let (tx, rx) = oneshot::channel::<String>();
                me.decisions.lock().unwrap().insert(call_id.clone(), tx);
                me.state.lock().unwrap().approvals.push(approval.clone());
                me.publish(vec![json!({ "type": "approval.add", "approval": approval })]);
                me.touch_conv(&conv, "needs-you", true);
                let d = tokio::select! {
                    r = rx => r.unwrap_or_else(|_| "cancelled".into()),
                    _ = async { while !stop.load(Ordering::SeqCst) { tokio::time::sleep(Duration::from_millis(50)).await; } } => "cancelled".into(),
                };
                me.decisions.lock().unwrap().remove(&call_id);
                me.state.lock().unwrap().approvals.retain(|a| a["callId"] != call_id.as_str());
                me.publish(vec![json!({ "type": "approval.remove", "callId": call_id, "convId": conv, "outcome": d, "by": "phone" })]);
                if let Some(mut t) = me.get_msg(&conv, &tool_id) {
                    let ok = d == "once" || d == "always";
                    t["toolStatus"] = json!(if ok { "ok" } else if d == "deny" { "denied" } else { "cancelled" });
                    t["toolDurationMs"] = json!(1840);
                    t["content"] = json!(if ok { "> routerchat@1.0.0 test\n> vitest run\n\n ✓ 42 passed (1.8s)" } else { "Denied by the user" });
                    me.upsert(&conv, t);
                }
                d
            };
            if decision != "cancelled" {
                let asst2 = me.id("m");
                let mut m2 = msg(&asst2, "assistant", "", Some(&asst), now_ms());
                m2["pending"] = json!(true);
                me.upsert(&conv, m2);
                let text = if decision == "deny" { "OK, I won't run it. " } else { "All **42 tests** pass. " };
                for w in [text, "Anything ", "else?"] {
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    me.append_content(&conv, &asst2, "content", w);
                }
                if let Some(mut f) = me.get_msg(&conv, &asst2) {
                    f["pending"] = json!(false);
                    f["stats"] = json!({ "model": "openrouter:openai/gpt-oss-120b", "promptTokens": 1830, "completionTokens": 64, "cost": 0.00042, "durationMs": 2100, "ttftMs": 380, "finishReason": "stop" });
                    me.upsert(&conv, f);
                }
            }
            if let Some(mut a) = me.get_msg(&conv, &asst) {
                a["pending"] = json!(false);
                if decision == "cancelled" {
                    a["error"] = json!("Stopped");
                }
                me.upsert(&conv, a);
            }
            me.stops.lock().unwrap().remove(&conv);
            me.touch_conv(&conv, if decision == "cancelled" { "idle" } else { "unread" }, false);
        });
    }

    fn conv_title(&self, conv: &str) -> String {
        self.state
            .lock()
            .unwrap()
            .convs
            .iter()
            .find(|c| c["id"] == conv)
            .and_then(|c| c["title"].as_str())
            .unwrap_or("Chat")
            .to_string()
    }

    /// Demo chat `c-live` streams forever (for watching the stream on a phone).
    pub fn spawn_live_stream(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move {
            let words = "RouterChat streams this answer from your desktop. Every word arrives as a small delta with an offset, so a phone that drops off and comes back resumes without duplicated text. "
                .split_inclusive(' ')
                .collect::<Vec<_>>();
            let mut n = 0u64;
            loop {
                if me.hub().map(|h| h.is_shutting_down()).unwrap_or(true) {
                    break;
                }
                n += 1;
                let id = me.id("live");
                me.touch_conv("c-live", "running", true);
                let mut m = msg(&id, "assistant", "", None, now_ms());
                m["pending"] = json!(true);
                me.upsert("c-live", m);
                me.append_content("c-live", &id, "reasoning", "Thinking about what to say next… ");
                for w in words.iter().cycle().take(60) {
                    tokio::time::sleep(Duration::from_millis(90)).await;
                    me.append_content("c-live", &id, "content", w);
                }
                me.append_content("c-live", &id, "content", &format!("\n\n*Answer {n} done.*"));
                if let Some(mut f) = me.get_msg("c-live", &id) {
                    f["pending"] = json!(false);
                    f["stats"] = json!({ "model": "openrouter:meta-llama/llama-3.3-70b-instruct", "completionTokens": 60, "cost": 0.0001 });
                    me.upsert("c-live", f);
                }
                let too_many = {
                    let mut st = me.state.lock().unwrap();
                    let l = st.messages.entry("c-live".into()).or_default();
                    if l.len() > 30 {
                        l.drain(..l.len() - 10);
                        true
                    } else {
                        false
                    }
                };
                if too_many {
                    me.publish(vec![json!({ "type": "msg.reset", "convId": "c-live" })]);
                }
                me.touch_conv("c-live", "idle", false);
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        });
    }

    fn handle(self: &Arc<Self>, req: &BridgeRequest) -> Result<Value, RemoteError> {
        let p = &req.payload;
        let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let not_found = || RemoteError::new("not_found", "No such conversation");
        let cfg = self.hub().map(|h| h.config()).unwrap_or_default();
        match req.kind.as_str() {
            "sync" => {
                let st = self.state.lock().unwrap();
                Ok(json!({
                    "conversations": st.convs,
                    "streaming": st.streaming,
                    "approvals": st.approvals,
                    "questions": [],
                    "settings": public_settings(),
                }))
            }
            "conv.get" => {
                let conv = s("convId");
                let st = self.state.lock().unwrap();
                let c = st.convs.iter().find(|c| c["id"] == conv.as_str()).cloned().ok_or_else(not_found)?;
                let all = st.messages.get(&conv).cloned().unwrap_or_default();
                let limit = p.get("limit").and_then(Value::as_u64).unwrap_or(60).clamp(1, 200) as usize;
                let end = match p.get("before").and_then(Value::as_str) {
                    Some(b) => all.iter().position(|m| m["id"] == b).unwrap_or(all.len()),
                    None => all.len(),
                };
                let start = end.saturating_sub(limit);
                let mut detail = c.clone();
                let extra = st.details.get(&conv).cloned().unwrap_or_else(|| json!({}));
                detail["hasSystemPrompt"] = extra.get("hasSystemPrompt").cloned().unwrap_or(json!(false));
                detail["todos"] = extra.get("todos").cloned().unwrap_or(json!([]));
                detail["alwaysAllow"] = json!([]);
                if let Some(plan) = extra.get("plan") {
                    detail["plan"] = plan.clone();
                }
                let msgs: Vec<Value> = all[start..end]
                    .iter()
                    .map(|m| {
                        let mut m = m.clone();
                        let id = m["id"].as_str().unwrap_or("").to_string();
                        m["rev"] = json!(st.revs.get(&id).copied().unwrap_or(1));
                        m
                    })
                    .collect();
                Ok(json!({ "conv": detail, "messages": msgs, "hasMore": start > 0 }))
            }
            "msg.full" => {
                let m = self.get_msg(&s("convId"), &s("msgId")).ok_or_else(|| RemoteError::new("not_found", "No such message"))?;
                Ok(json!({ "message": m }))
            }
            "models.list" => {
                let q = s("query").to_ascii_lowercase();
                let all = models();
                let results: Vec<Value> = all
                    .iter()
                    .filter(|m| q.is_empty() || m["id"].as_str().unwrap_or("").contains(&q) || m["name"].as_str().unwrap_or("").to_ascii_lowercase().contains(&q))
                    .take(30)
                    .cloned()
                    .collect();
                Ok(json!({ "favorites": all[..2], "recent": all[2..4], "results": results }))
            }
            "files.list" => {
                let path = s("path");
                Ok(json!({ "entries": files_in(&path) }))
            }
            "files.read" => {
                let path = s("path");
                if path.ends_with(".png") {
                    return Ok(json!({ "path": path, "text": "", "truncated": false, "size": 68, "image": format!("/api/blob/{}/file/img/0", s("convId")) }));
                }
                let text = match path.as_str() {
                    "README.md" => "# routerchat\n\nDesktop chat and agent app.\n\n```sh\nnpm install\nnpm run tauri dev\n```\n".to_string(),
                    "package.json" => "{\n  \"name\": \"routerchat\",\n  \"version\": \"1.0.0\",\n  \"scripts\": { \"test\": \"vitest run\" }\n}\n".to_string(),
                    "src/main.ts" => (1..=120).map(|i| format!("console.log(\"line {i}\");")).collect::<Vec<_>>().join("\n"),
                    "src/xss.html" => "<script>alert(1)</script><img src=x onerror=alert(1)>".to_string(),
                    _ => return Err(RemoteError::new("not_found", "No such file")),
                };
                Ok(json!({ "path": path, "size": text.len(), "truncated": false, "text": text }))
            }
            "files.search" => {
                let q = s("query").to_ascii_lowercase();
                let paths: Vec<&str> = ["README.md", "package.json", "src/main.ts", "src/xss.html", "assets/logo.png"]
                    .into_iter()
                    .filter(|p| p.to_ascii_lowercase().contains(&q))
                    .collect();
                Ok(json!({ "paths": paths }))
            }
            "chat.send" => {
                let conv = s("convId");
                if !self.state.lock().unwrap().convs.iter().any(|c| c["id"] == conv.as_str()) {
                    return Err(not_found());
                }
                if self.is_running(&conv) {
                    return Err(RemoteError::new("busy", "A run is already active in this chat"));
                }
                let text = s("text");
                let uid = self.id("m");
                let mut u = msg(&uid, "user", &text, None, now_ms());
                u["via"] = json!({ "deviceId": req.device.id, "deviceName": req.device.name });
                if let Some(atts) = p.get("attachments").and_then(Value::as_array) {
                    let list: Vec<Value> = atts
                        .iter()
                        .enumerate()
                        .map(|(i, a)| json!({ "kind": a["kind"], "name": a["name"], "size": a["dataUrl"].as_str().map(|d| d.len()).unwrap_or(0), "blob": format!("/api/blob/{conv}/{uid}/att/{i}") }))
                        .collect();
                    u["attachments"] = json!(list);
                }
                self.upsert(&conv, u);
                self.spawn_turn(conv, Some(uid.clone()));
                Ok(json!({ "messageId": uid }))
            }
            "chat.new" => {
                let mode = s("mode");
                let id = self.id("c");
                let ws = p.get("workspace").and_then(Value::as_str).map(|w| json!({ "path": w, "name": w.rsplit(['\\', '/']).next().unwrap_or(w) }));
                let mut c = summary(&id, "New chat", if mode == "workspace" { "workspace" } else { "chat" }, ws, now_ms());
                if let Some(m) = p.get("model").and_then(Value::as_str) {
                    c["model"] = json!(m);
                }
                if mode == "workspace" {
                    let mut am = p.get("agentMode").and_then(Value::as_str).unwrap_or("ask").to_string();
                    if am == "full" && !cfg.allow_escalation {
                        am = "ask".into();
                    }
                    c["agentMode"] = json!(am);
                }
                self.state.lock().unwrap().convs.insert(0, c.clone());
                self.publish(vec![json!({ "type": "conv.upsert", "conv": c })]);
                let text = s("text");
                if text.is_empty() {
                    Ok(json!({ "convId": id }))
                } else {
                    let uid = self.id("m");
                    let mut u = msg(&uid, "user", &text, None, now_ms());
                    u["via"] = json!({ "deviceId": req.device.id, "deviceName": req.device.name });
                    self.upsert(&id, u);
                    self.spawn_turn(id.clone(), Some(uid.clone()));
                    Ok(json!({ "convId": id, "messageId": uid }))
                }
            }
            "chat.stop" => {
                if let Some(f) = self.stops.lock().unwrap().get(&s("convId")) {
                    f.store(true, Ordering::SeqCst);
                }
                Ok(json!({}))
            }
            "chat.regenerate" | "chat.continue" => {
                let conv = s("convId");
                if self.is_running(&conv) {
                    return Err(RemoteError::new("busy", "A run is already active in this chat"));
                }
                self.spawn_turn(conv, None);
                Ok(json!({}))
            }
            "chat.compact" => {
                let conv = s("convId");
                let mut m = msg(&self.id("m"), "assistant", "Earlier messages were summarized to save context.", None, now_ms());
                m["summary"] = json!(true);
                m["notice"] = json!(true);
                self.upsert(&conv, m);
                Ok(json!({}))
            }
            "approval.decide" => {
                let d = s("decision");
                if d == "always" && !cfg.allow_always {
                    return Err(RemoteError::new("forbidden", "\"Always allow\" is turned off for remote devices"));
                }
                let tx = self.decisions.lock().unwrap().remove(&s("callId"));
                Ok(json!({ "applied": tx.map(|t| t.send(d).is_ok()).unwrap_or(false) }))
            }
            "question.answer" => Ok(json!({ "applied": true })),
            "tool.kill" => Ok(json!({})),
            "tool.undo" => {
                let conv = s("convId");
                if let Some(mut m) = self.get_msg(&conv, &s("messageId")) {
                    m["undone"] = json!(true);
                    self.upsert(&conv, m);
                }
                Ok(json!({}))
            }
            "conv.update" => {
                let conv = s("convId");
                let patch = p.get("patch").cloned().unwrap_or(json!({}));
                if (patch["agentMode"] == "full" || patch["tools"]["computer"] == true) && !cfg.allow_escalation {
                    return Err(RemoteError::new("forbidden", "Full access and computer use are turned off for remote devices"));
                }
                let c = {
                    let mut st = self.state.lock().unwrap();
                    let c = st.convs.iter_mut().find(|c| c["id"] == conv.as_str()).ok_or_else(not_found)?;
                    for k in ["title", "model", "agentMode", "pinned", "archived"] {
                        if let Some(v) = patch.get(k) {
                            c[k] = v.clone();
                        }
                    }
                    if let Some(t) = patch.get("tools").and_then(Value::as_object) {
                        for (k, v) in t {
                            c["tools"][k] = v.clone();
                        }
                    }
                    c.clone()
                };
                self.publish(vec![json!({ "type": "conv.upsert", "conv": c })]);
                Ok(json!({ "conv": c }))
            }
            "chat.version" => {
                let conv = s("convId");
                {
                    let mut st = self.state.lock().unwrap();
                    if let Some(m) = st.messages.get_mut(&conv).and_then(|l| l.iter_mut().find(|m| m["id"] == s("msgId").as_str())) {
                        let count = m["siblings"]["count"].as_u64().unwrap_or(1);
                        let idx = m["siblings"]["index"].as_u64().unwrap_or(0);
                        let ni = if s("dir") == "prev" { idx.saturating_sub(1) } else { (idx + 1).min(count.saturating_sub(1)) };
                        m["siblings"]["index"] = json!(ni);
                        m["content"] = json!(format!("This is version {} of {} of this answer.", ni + 1, count));
                    }
                }
                self.publish(vec![json!({ "type": "msg.reset", "convId": conv })]);
                Ok(json!({}))
            }
            "plan.decide" => {
                let conv = s("convId");
                let status = match s("decision").as_str() {
                    "revise" => "revised",
                    _ => "approved",
                };
                let detail = {
                    let mut st = self.state.lock().unwrap();
                    let d = st.details.entry(conv.clone()).or_insert_with(|| json!({}));
                    if d.get("plan").is_some() {
                        d["plan"]["status"] = json!(status);
                    }
                    let mut c = st.convs.iter().find(|c| c["id"] == conv.as_str()).cloned().ok_or_else(not_found)?;
                    c["todos"] = st.details[&conv].get("todos").cloned().unwrap_or(json!([]));
                    if let Some(pl) = st.details[&conv].get("plan") {
                        c["plan"] = pl.clone();
                    }
                    c["hasSystemPrompt"] = json!(false);
                    c["alwaysAllow"] = json!([]);
                    c
                };
                self.publish(vec![json!({ "type": "conv.detail", "convId": conv, "conv": detail })]);
                Ok(json!({}))
            }
            "blob.get" => {
                let url = if s("msgId") == "m-img" && s("slot") == "img" { DEMO_SVG } else { PNG_1X1 };
                Ok(json!({ "dataUrl": url }))
            }
            other => Err(RemoteError::bad_request(format!("Unknown request {other}"))),
        }
    }
}

impl Bridge for Arc<MockBridge> {
    fn request(&self, req: BridgeRequest, timeout: Duration) -> impl std::future::Future<Output = Result<Value, RemoteError>> + Send {
        let me = self.clone();
        async move {
            me.calls.lock().unwrap().push(req.kind.clone());
            let delay = *me.delay.lock().unwrap();
            let work = async {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                me.handle(&req)
            };
            match tokio::time::timeout(timeout, work).await {
                Ok(r) => r,
                Err(_) => Err(RemoteError::timeout()),
            }
        }
    }
    fn notify(&self, n: Notice) {
        self.notices.lock().unwrap().push(n);
    }
    fn ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
    }
}


// ---------------------------------------------------------------------------------------------
// Fake data
// ---------------------------------------------------------------------------------------------

fn summary(id: &str, title: &str, mode: &str, workspace: Option<Value>, ts: u64) -> Value {
    let mut c = json!({
        "id": id, "title": title, "model": "openrouter:openai/gpt-oss-120b", "createdAt": ts, "updatedAt": ts,
        "pinned": false, "mode": mode, "tools": { "web": false, "computer": false, "connectors": 0 },
        "messageCount": 2, "running": false, "pendingApprovals": 0, "status": "idle", "preview": "", "cost": 0.0
    });
    if let Some(w) = workspace {
        c["workspace"] = w;
        c["agentMode"] = json!("ask");
    }
    c
}

fn msg(id: &str, role: &str, content: &str, parent: Option<&str>, ts: u64) -> Value {
    json!({ "id": id, "rev": 1, "role": role, "createdAt": ts, "content": content, "parentId": parent })
}

fn public_settings() -> Value {
    json!({
        "defaultModel": "openrouter:openai/gpt-oss-120b",
        "favorites": ["openrouter:openai/gpt-oss-120b", "openrouter:anthropic/claude-sonnet-4.5"],
        "defaultAgentMode": "ask",
        "theme": "dark",
        "sendOnEnter": true,
        "maxAgentSteps": 50,
        "agentModes": [
            { "id": "plan", "label": "Plan", "hint": "Explores and proposes a plan; changes nothing until you approve" },
            { "id": "read-only", "label": "Read only", "hint": "Can look at files and search; cannot change anything or run commands" },
            { "id": "ask", "label": "Ask first", "hint": "Reads freely; asks before editing files or running commands" },
            { "id": "auto-edit", "label": "Auto-edit", "hint": "Edits files in the folder freely; asks before running commands" },
            { "id": "full", "label": "Full access", "hint": "Edits and runs commands without asking. Use with care." }
        ],
        "assistants": [
            { "id": "as-writer", "name": "Writer", "emoji": "✍️" },
            { "id": "as-coder", "name": "Code reviewer", "emoji": "🔍" }
        ],
        "workspaces": [
            { "path": "C:\\Users\\me\\code\\routerchat", "name": "routerchat" },
            { "path": "C:\\Users\\me\\Documents\\thesis", "name": "thesis" }
        ]
    })
}

fn models() -> Vec<Value> {
    let m = |id: &str, name: &str, ctx: u64, vision: bool, reasoning: bool| {
        json!({ "id": id, "name": name, "contextLength": ctx, "promptPrice": "0.0000002", "completionPrice": "0.0000008", "vision": vision, "tools": true, "reasoning": reasoning })
    };
    vec![
        m("openrouter:openai/gpt-oss-120b", "GPT-OSS 120B", 131072, false, true),
        m("openrouter:anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5", 200000, true, true),
        m("openrouter:google/gemini-2.5-flash", "Gemini 2.5 Flash", 1048576, true, true),
        m("openrouter:meta-llama/llama-3.3-70b-instruct", "Llama 3.3 70B Instruct", 131072, false, false),
        m("openrouter:deepseek/deepseek-chat", "DeepSeek V3", 65536, false, false),
        m("groq:llama-3.1-8b-instant", "Llama 3.1 8B (Groq)", 131072, false, false),
        m("ollama:qwen2.5-coder:7b", "Qwen 2.5 Coder 7B (Ollama)", 32768, false, false),
    ]
}

fn files_in(path: &str) -> Vec<Value> {
    let e = |name: &str, path: &str, dir: bool, size: u64, ignored: bool| json!({ "name": name, "path": path, "is_dir": dir, "size": size, "ignored": ignored });
    match path.trim_matches(['/', '\\']) {
        "" => vec![
            e("assets", "assets", true, 0, false),
            e("node_modules", "node_modules", true, 0, true),
            e("src", "src", true, 0, false),
            e("README.md", "README.md", false, 96, false),
            e("package.json", "package.json", false, 88, false),
        ],
        "src" => vec![e("main.ts", "src/main.ts", false, 2900, false), e("xss.html", "src/xss.html", false, 56, false)],
        "assets" => vec![e("logo.png", "assets/logo.png", false, 68, false)],
        _ => vec![],
    }
}

impl MockState {
    fn fill_demo(&mut self) {
        let now = now_ms();
        let ws = json!({ "path": "C:\\Users\\me\\code\\routerchat", "name": "routerchat" });
        let push = |st: &mut MockState, c: Value, msgs: Vec<Value>| {
            let id = c["id"].as_str().unwrap_or("").to_string();
            let mut c = c;
            c["messageCount"] = json!(msgs.len());
            if let Some(last) = msgs.iter().rev().find(|m| m["role"] == "user" || m["role"] == "assistant") {
                c["preview"] = json!(last["content"].as_str().unwrap_or("").chars().take(140).collect::<String>());
            }
            st.convs.push(c);
            st.messages.insert(id, msgs);
        };

        // live stream
        let live = summary("c-live", "Live stream demo", "chat", None, now - 1_000);
        push(self, live, vec![msg("live-0", "user", "Keep talking so I can watch the stream.", None, now - 5_000)]);

        // workspace chat waiting for approval, with todos and a plan
        let mut fix = summary("c-approval", "Fix failing tests", "workspace", Some(ws.clone()), now - 20_000);
        fix["status"] = json!("needs-you");
        fix["pendingApprovals"] = json!(1);
        fix["running"] = json!(true);
        fix["projectName"] = json!("RouterChat v1");
        let args = json!({ "command": "npm test -- --run", "timeoutSeconds": 120 }).to_string();
        let mut a1 = msg("fa1", "assistant", "I'll run the test suite to see what fails.", Some("fu1"), now - 19_000);
        a1["toolCalls"] = json!([
            { "id": "call_edit", "name": "edit_file", "arguments": json!({ "path": "src/math.ts", "edits": [{ "old_string": "return a - b;", "new_string": "return a + b;" }] }).to_string() },
            { "id": "call_demo", "name": "run_command", "arguments": args }
        ]);
        let mut t1 = msg("ft1", "tool", "Edited src/math.ts (1 replacement)", Some("fa1"), now - 18_500);
        t1["toolCallId"] = json!("call_edit");
        t1["toolName"] = json!("edit_file");
        t1["toolStatus"] = json!("ok");
        t1["toolDurationMs"] = json!(12);
        t1["toolMeta"] = json!({ "path": "src/math.ts" });
        let mut t2 = msg("ft2", "tool", "", Some("fa1"), now - 18_000);
        t2["toolCallId"] = json!("call_demo");
        t2["toolName"] = json!("run_command");
        t2["toolStatus"] = json!("running");
        push(self, fix, vec![msg("fu1", "user", "The CI is red. Find out why and fix it.", None, now - 20_000), a1, t1, t2]);
        self.streaming.push("c-approval".into());
        self.approvals.push(json!({
            "callId": "call_demo", "convId": "c-approval", "convTitle": "Fix failing tests", "toolName": "run_command",
            "reason": "Runs a shell command", "outside": [], "args": args, "createdAt": now - 18_000
        }));
        self.details.insert(
            "c-approval".into(),
            json!({
                "todos": [
                    { "content": "Reproduce the failure", "status": "completed" },
                    { "content": "Fix the add() bug", "status": "in_progress" },
                    { "content": "Run the whole suite", "status": "pending" }
                ],
                "plan": { "markdown": "1. Run `npm test`\n2. Fix **src/math.ts**\n3. Re-run the suite", "status": "pending" }
            }),
        );

        // XSS showcase: everything must render literally
        let xss = "Payloads that must render as text:\n\n<img src=x onerror=alert(1)>\n\n[click me](javascript:alert(1))\n\n<script>alert('xss')</script>\n\n```html\n</code><b>bold?</b><script>alert(2)</script>\n```\n\n**Bold <i>not italic</i>** and `<code>` and a safe link: https://example.com/?a=1&b=<2>";
        let x = summary("c-xss", "XSS test <img src=x onerror=alert(1)>", "chat", None, now - 3_600_000);
        push(self, x, vec![msg("xu", "user", "<b>hi</b> \"quotes\" 'single' & ampersand", None, now - 3_600_000), msg("xa", "assistant", xss, Some("xu"), now - 3_590_000)]);

        // Markdown showcase with reasoning, stats, versions, images and attachments
        let md = "# Heading 1\n## Heading 2\n\nSome *italic*, **bold**, ***both***, ~~strike~~ and `inline code`.\n\n- item one\n- item two\n  - nested\n1. first\n2. second\n\n> A quote\n> over two lines\n\n| Model | Context | Price |\n|---|:---:|---:|\n| GPT-OSS | 131k | $0.2 |\n| Sonnet | 200k | $3 |\n\n```rust\nfn main() {\n    println!(\"hello\");\n}\n```\n\nVisit <https://openrouter.ai> or [the docs](https://tauri.app).";
        let mut ma = msg("m-md", "assistant", md, Some("m-q"), now - 7_200_000);
        ma["reasoning"] = json!("The user wants to see formatting. I'll show headings, lists, a table and code.");
        ma["stats"] = json!({ "model": "openrouter:anthropic/claude-sonnet-4.5", "promptTokens": 912, "completionTokens": 233, "reasoningTokens": 40, "cost": 0.0042, "durationMs": 5300, "ttftMs": 640, "finishReason": "stop" });
        ma["siblings"] = json!({ "index": 1, "count": 3 });
        let mut mi = msg("m-img", "user", "What's in this picture?", None, now - 7_100_000);
        mi["images"] = json!(["/api/blob/c-md/m-img/img/0"]);
        mi["attachments"] = json!([{ "kind": "text", "name": "notes.txt", "size": 120, "preview": "Remember to <b>escape</b> previews" }]);
        mi["via"] = json!({ "deviceId": "x", "deviceName": "Pixel 8 · Chrome" });
        let mut me_ = msg("m-err", "assistant", "", Some("m-img"), now - 7_000_000);
        me_["error"] = json!("Provider overloaded (529). Try again.");
        let mut pinned = summary("c-md", "Markdown showcase", "chat", None, now - 7_000_000);
        pinned["pinned"] = json!(true);
        pinned["status"] = json!("error");
        pinned["assistant"] = json!({ "name": "Writer", "emoji": "✍️" });
        pinned["cost"] = json!(0.0042);
        push(self, pinned, vec![msg("m-q", "user", "Show me what Markdown you support.", None, now - 7_200_000), ma, mi, me_]);

        // filler chats
        for (i, (t, st)) in [("Trip plan", "unread"), ("Regex help", "idle"), ("Rust lifetimes", "idle"), ("Dinner ideas", "idle")].iter().enumerate() {
            let mut c = summary(&format!("c-f{i}"), t, "chat", None, now - 86_400_000 * (i as u64 + 1));
            c["status"] = json!(st);
            push(self, c, vec![msg(&format!("f{i}u"), "user", &format!("Help me with {}", t.to_lowercase()), None, now - 86_400_000 * (i as u64 + 1)), msg(&format!("f{i}a"), "assistant", "Sure, here is a short answer.", Some(&format!("f{i}u")), now - 86_400_000 * (i as u64 + 1) + 1000)]);
        }
        self.convs.sort_by(|a, b| b["updatedAt"].as_u64().cmp(&a["updatedAt"].as_u64()));
    }
}

// ---------------------------------------------------------------------------------------------
// Mock server
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct MockOptions {
    pub config: RemoteConfig,
    pub hub: HubOptions,
    /// fake data set: demo (rich) or minimal
    pub demo: bool,
    /// open a pairing ticket at start and re-open it whenever it closes
    pub reopen_pairing: bool,
    pub read_only_pairing: bool,
    /// device store directory (None = in memory)
    pub store_dir: Option<std::path::PathBuf>,
    /// base URL used for the pairing link (default: first bound address)
    pub url_base: Option<String>,
}

impl Default for MockOptions {
    fn default() -> Self {
        Self {
            config: RemoteConfig { port: 0, ..RemoteConfig::default() },
            hub: HubOptions::default(),
            demo: false,
            reopen_pairing: false,
            read_only_pairing: false,
            store_dir: None,
            url_base: None,
        }
    }
}

pub struct MockServer {
    pub hub: Arc<MockHub>,
    pub bridge: Arc<MockBridge>,
    pub addrs: Vec<SocketAddr>,
    pub port: u16,
    pub url_base: String,
    pub pairing: Option<Pairing>,
}

impl MockServer {
    pub fn stop(&self) {
        self.hub.shutdown();
    }
}

/// Starts the real HTTP/WebSocket server with a [`MockBridge`] on the current tokio runtime.
/// `port` overrides `opts.config.port` (0 = any free port).
pub async fn serve_mock(port: u16, opts: MockOptions) -> Result<MockServer, String> {
    let mut cfg = opts.config.clone();
    cfg.port = port;
    let addrs: Vec<IpAddr> = cfg.bind.iter().filter_map(|b| b.parse().ok()).collect();
    if addrs.is_empty() {
        return Err("no valid bind address".into());
    }
    let (listeners, actual) = bind_listeners(&addrs, port).await?;
    let local: Vec<SocketAddr> = listeners.iter().filter_map(|l| l.local_addr().ok()).collect();
    let bridge = Arc::new(if opts.demo { MockBridge::demo() } else { MockBridge::new() });
    let shared = Shared::new(opts.store_dir.clone());
    let hub = Hub::with_shared(cfg, shared, bridge.clone(), opts.hub.clone());
    hub.set_port(actual);
    MockBridge::attach(&hub);
    for l in listeners {
        tokio::spawn(super::http::serve(hub.clone(), l));
    }
    let url_base = opts.url_base.clone().unwrap_or_else(|| {
        let a = local.iter().find(|a| !a.ip().is_loopback()).or(local.first()).copied().expect("bound");
        let host = if a.ip().is_unspecified() { "127.0.0.1".to_string() } else { a.ip().to_string() };
        if host.contains(':') {
            format!("http://[{host}]:{actual}")
        } else {
            format!("http://{host}:{actual}")
        }
    });
    let pairing = if opts.reopen_pairing { Some(hub.open_pairing(&url_base, Some(3600), opts.read_only_pairing)?) } else { None };
    if opts.demo {
        bridge.spawn_live_stream();
    }
    Ok(MockServer { hub, bridge, addrs: local, port: actual, url_base, pairing })
}
