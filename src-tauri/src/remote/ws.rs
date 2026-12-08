//! WebSocket upgrade and the per-client loop.

use std::collections::{HashSet, VecDeque};
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Extension, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use tokio::sync::{broadcast, mpsc};

use super::auth::{ip_text, Bucket, Device, TokenBucket};
use super::http::{check_origin, client_ip, json_error, ConnAddrs, ValidHost};
use super::hub::{route, AuthError, Bridge, ByeReason, Control, Hub, Outbound, RemoteError, Route};
use super::now_ms;

/// Largest client message accepted (enough for 2 to 3 downscaled photos). Larger messages are
/// answered with close code 1009 after they were read, so the client sees the close frame.
pub const MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;
/// Hard transport cap (tungstenite): beyond this the connection is dropped while reading.
/// Browsers send each message as a single frame, so the frame cap equals the message cap.
pub const TRANSPORT_MAX_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_ATTACHMENTS: usize = 8;
pub const PING_EVERY: Duration = Duration::from_secs(25);
/// Events received before the client's first `resume`/request are held, so a resume replay is
/// never overtaken by live events.
const HOLD_MAX: usize = 4096;
const HOLD_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_SUBS: usize = 8;

pub async fn ws_upgrade<B: Bridge>(
    State(hub): State<Arc<Hub<B>>>,
    ConnectInfo(addrs): ConnectInfo<ConnAddrs>,
    Extension(host): Extension<ValidHost>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if check_origin(&host.0, &headers).is_err() {
        return json_error(StatusCode::FORBIDDEN, "forbidden", "Bad origin");
    }
    let cfg = hub.config();
    let ip = client_ip(&cfg, addrs.peer, &headers);
    if let Err(retry) = hub.limiter.check(ip, Bucket::WsConnect) {
        hub.audit("", &ip_text(ip), "rate-limited", "connect");
        let mut r = json_error(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Too many connections");
        if let Ok(v) = retry.as_secs().max(1).to_string().parse() {
            r.headers_mut().insert(axum::http::header::RETRY_AFTER, v);
        }
        return r;
    }
    let ws = ws.max_message_size(TRANSPORT_MAX_BYTES).max_frame_size(TRANSPORT_MAX_BYTES);
    match hub.authenticate(&headers, addrs.peer, ip) {
        Err(AuthError::Unauthorized) => json_error(StatusCode::UNAUTHORIZED, "unauthorized", "Not paired"),
        Err(AuthError::Reconfirm) => ws.on_upgrade(|mut socket| async move {
            let _ = socket.send(Message::Text(bye_json(ByeReason::Reconfirm))).await;
            let _ = socket.send(Message::Close(Some(CloseFrame { code: 4001, reason: Utf8Bytes::from_static("reconfirm") }))).await;
        }),
        Ok((dev, _)) => {
            if hub.connections_for(&dev.id) >= hub.opts.max_conns_per_device || hub.client_count() >= hub.opts.max_conns_total {
                return json_error(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Too many open connections");
            }
            ws.on_upgrade(move |socket| client_loop(hub, socket, dev, ip)).into_response()
        }
    }
}

fn bye_json(r: ByeReason) -> Utf8Bytes {
    format!("{{\"type\":\"bye\",\"reason\":\"{}\"}}", r.as_str()).into()
}

fn res_ok(id: u64, data: Value, seq: Option<u64>) -> String {
    let mut o = json!({ "type": "res", "id": id, "ok": true, "data": data });
    if let Some(s) = seq {
        o["seq"] = json!(s);
    }
    o.to_string()
}

fn res_err(id: u64, e: &RemoteError) -> String {
    json!({ "type": "res", "id": id, "ok": false, "error": e }).to_string()
}

fn is_capacity_error(e: &axum::Error) -> bool {
    let s = e.to_string().to_ascii_lowercase();
    s.contains("space limit") || s.contains("too long") || s.contains("too big") || s.contains("capacity")
}

/// Short audit detail for forwarded actions (None = not audited).
fn audit_detail(kind: &str, p: &Map<String, Value>) -> Option<String> {
    let s = |k: &str| p.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let first80 = |t: &str| t.chars().take(80).collect::<String>();
    match kind {
        "chat.send" => Some(format!("{}: {}", s("convId"), first80(&s("text")))),
        "chat.new" => Some(format!("{} {}", s("mode"), first80(&s("text")))),
        "approval.decide" => Some(format!("{} {}", s("decision"), s("callId"))),
        "question.answer" => Some(format!(
            "{}{}",
            if p.get("answers").map(Value::is_null).unwrap_or(false) { "dismiss " } else { "" },
            s("callId")
        )),
        "plan.decide" => Some(format!("{} {}", s("decision"), s("convId"))),
        "chat.stop" => Some(s("convId")),
        "tool.kill" => Some(s("callId")),
        "tool.undo" => Some(format!("{} {}", s("convId"), s("messageId"))),
        "conv.update" => {
            let keys: Vec<String> = p
                .get("patch")
                .and_then(Value::as_object)
                .map(|o| {
                    o.iter()
                        .map(|(k, v)| if k == "agentMode" { format!("agentMode={}", v.as_str().unwrap_or("")) } else { k.clone() })
                        .collect()
                })
                .unwrap_or_default();
            Some(format!("{} {}", s("convId"), keys.join(",")))
        }
        _ => None,
    }
}

struct Loop {
    subs: HashSet<String>,
    live: bool,
    held: VecDeque<Arc<Outbound>>,
    held_overflow: bool,
    last_sent: u64,
}

pub async fn client_loop<B: Bridge>(hub: Arc<Hub<B>>, socket: WebSocket, dev: Device, ip: IpAddr) {
    let mut ev_rx = hub.subscribe_events();
    let (conn, mut ctl_rx) = hub.register_client(&dev, ip);
    let mut shutdown = hub.shutdown_rx();
    let ip_s = ip_text(ip);
    hub.audit(&dev.name, &ip_s, "connect", "");

    let (mut sink, mut stream) = socket.split();
    let (reply_tx, mut reply_rx) = mpsc::unbounded_channel::<String>();

    let cfg = hub.config();
    let hello = json!({
        "type": "hello",
        "protocol": 1,
        "app": { "name": "RouterChat", "version": hub.opts.version },
        "desktop": { "hostname": hub.opts.hostname },
        "epoch": hub.epoch,
        "seq": hub.current_seq(),
        "device": { "id": dev.id, "name": dev.name, "readOnly": dev.read_only },
        "bridgeReady": hub.bridge.ready(),
        "caps": { "allowAlways": cfg.allow_always, "allowEscalation": cfg.allow_escalation, "readOnlyCanStop": cfg.read_only_can_stop },
        "limits": { "maxMessageBytes": MAX_MESSAGE_BYTES, "maxAttachments": MAX_ATTACHMENTS },
    });
    let hello_seq = hub.current_seq();
    let mut st = Loop { subs: HashSet::new(), live: false, held: VecDeque::new(), held_overflow: false, last_sent: hello_seq };
    // events published before the hello snapshot are not this client's (it learns them via sync/resume)
    let mut close_code: Option<(u16, &'static str)> = None;

    if sink.send(Message::Text(hello.to_string().into())).await.is_err() {
        hub.unregister_client(conn);
        return;
    }

    let mut limiter = TokenBucket::new(30.0, 10.0, Instant::now());
    let mut strikes = 0u32;
    let mut missed_pongs = 0u32;
    let mut last_touch = Instant::now();
    let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
    let hold_deadline = tokio::time::sleep(HOLD_TIMEOUT);
    tokio::pin!(hold_deadline);

    'outer: loop {
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    let _ = sink.send(Message::Text(bye_json(ByeReason::ServerStopping))).await;
                    close_code = Some((1001, "server stopping"));
                    break;
                }
            }
            ctl = ctl_rx.recv() => {
                match ctl {
                    Some(Control::Bye(r)) => {
                        let _ = sink.send(Message::Text(bye_json(r))).await;
                        close_code = Some((if r == ByeReason::RateLimited { 1008 } else { 4000 }, r.as_str()));
                        break;
                    }
                    None => break,
                }
            }
            Some(text) = reply_rx.recv() => {
                if sink.send(Message::Text(text.into())).await.is_err() { break; }
            }
            ev = ev_rx.recv() => {
                match ev {
                    Ok(o) => {
                        if !st.live {
                            if st.held.len() >= HOLD_MAX { st.held_overflow = true; st.held.pop_front(); }
                            st.held.push_back(o);
                        } else if o.seq > st.last_sent && o.visible_to(&st.subs, &dev.id) {
                            st.last_sent = o.seq;
                            if sink.send(Message::Text(o.json.clone())).await.is_err() { break; }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        if sink.send(Message::Text(Utf8Bytes::from_static("{\"type\":\"resync\",\"reason\":\"lagged\"}"))).await.is_err() { break; }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            _ = &mut hold_deadline, if !st.live => {
                if go_live(&mut st, &mut sink, &dev.id).await.is_err() { break; }
            }
            _ = ping.tick() => {
                if missed_pongs >= 2 {
                    close_code = Some((1001, "ping timeout"));
                    break;
                }
                missed_pongs += 1;
                if sink.send(Message::Ping(axum::body::Bytes::from_static(b"rc"))).await.is_err() { break; }
                if last_touch.elapsed() >= Duration::from_secs(60) {
                    last_touch = Instant::now();
                    hub.touch_device(&dev.id);
                }
            }
            msg = stream.next() => {
                let msg = match msg {
                    None => break,
                    Some(Err(e)) => {
                        if is_capacity_error(&e) { close_code = Some((1009, "message too big")); }
                        break;
                    }
                    Some(Ok(m)) => m,
                };
                missed_pongs = 0;
                let text = match msg {
                    Message::Text(t) if t.len() > MAX_MESSAGE_BYTES => {
                        hub.audit(&dev.name, &ip_s, "too-large", &format!("{} bytes", t.len()));
                        close_code = Some((1009, "message too big"));
                        break;
                    }
                    Message::Text(t) => t,
                    Message::Close(_) => break,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    Message::Binary(_) => {
                        let e = RemoteError::bad_request("Binary frames are not supported");
                        let _ = sink.send(Message::Text(json!({"type":"res","id":0,"ok":false,"error":e}).to_string().into())).await;
                        continue;
                    }
                };
                if let Err(retry) = limiter.take(Instant::now()) {
                    strikes += 1;
                    let id = serde_json::from_str::<Value>(text.as_str()).ok().and_then(|v| v.get("id").and_then(Value::as_u64));
                    if strikes >= 5 {
                        hub.audit(&dev.name, &ip_s, "rate-limited", "closed after 5 strikes");
                        let _ = sink.send(Message::Text(bye_json(ByeReason::RateLimited))).await;
                        close_code = Some((1008, "rate limited"));
                        break;
                    }
                    if let Some(id) = id {
                        if sink.send(Message::Text(res_err(id, &RemoteError::rate_limited(retry)).into())).await.is_err() { break; }
                    }
                    continue;
                }
                let frame: Value = match serde_json::from_str(text.as_str()) {
                    Ok(v @ Value::Object(_)) => v,
                    _ => {
                        let _ = sink.send(Message::Text(res_err(0, &RemoteError::bad_request("Invalid JSON")).into())).await;
                        continue;
                    }
                };
                let Value::Object(mut obj) = frame else { continue };
                let id = obj.remove("id").and_then(|v| v.as_u64());
                let kind = match obj.remove("type") {
                    Some(Value::String(s)) if s.len() <= 32 => s,
                    _ => {
                        if let Some(id) = id {
                            if sink.send(Message::Text(res_err(id, &RemoteError::bad_request("Missing type")).into())).await.is_err() { break; }
                        }
                        continue;
                    }
                };
                let cfg = hub.config();
                let reply = |r: Result<Value, RemoteError>| -> Option<String> {
                    id.map(|id| match r { Ok(v) => res_ok(id, v, None), Err(e) => res_err(id, &e) })
                };
                match route(&kind, &cfg) {
                    None => {
                        if let Some(t) = reply(Err(RemoteError::bad_request(format!("Unknown message type: {kind}")))) {
                            if sink.send(Message::Text(t.into())).await.is_err() { break; }
                        }
                    }
                    Some(Route::Local) => {
                        match kind.as_str() {
                            "ping" => {
                                let t = obj.get("t").cloned().unwrap_or(Value::Null);
                                if let Some(t) = reply(Ok(json!({ "t": t, "serverTime": now_ms() }))) {
                                    if sink.send(Message::Text(t.into())).await.is_err() { break; }
                                }
                            }
                            "subscribe" | "unsubscribe" => {
                                let ids = obj.get("convIds").and_then(Value::as_array).map(|a| {
                                    a.iter().filter_map(Value::as_str).filter(|s| !s.is_empty() && s.len() <= 64).map(String::from).collect::<Vec<_>>()
                                });
                                let r = match ids {
                                    None => Err(RemoteError::bad_request("convIds required")),
                                    Some(ids) if kind == "subscribe" && ids.len() > MAX_SUBS => Err(RemoteError::bad_request("At most 8 subscriptions")),
                                    Some(ids) => {
                                        if kind == "subscribe" {
                                            st.subs = ids.into_iter().collect();
                                        } else {
                                            for i in ids { st.subs.remove(&i); }
                                        }
                                        hub.set_subscriptions(conn, st.subs.iter().cloned().collect());
                                        Ok(json!({}))
                                    }
                                };
                                if let Some(t) = reply(r) {
                                    if sink.send(Message::Text(t.into())).await.is_err() { break; }
                                }
                            }
                            "resume" => {
                                let epoch = obj.get("epoch").and_then(Value::as_str).unwrap_or("");
                                let last = obj.get("lastSeq").and_then(Value::as_u64);
                                let replay = match last {
                                    Some(last) if epoch == hub.epoch => hub.replay_since(last, &st.subs, &dev.id),
                                    _ => None,
                                };
                                match replay {
                                    Some(list) => {
                                        let n = list.len();
                                        for o in list {
                                            st.last_sent = st.last_sent.max(o.seq);
                                            if sink.send(Message::Text(o.json.clone())).await.is_err() { break 'outer; }
                                        }
                                        // events up to the replay point are now delivered; drop older held ones
                                        if let Some(t) = reply(Ok(json!({ "replayed": n }))) {
                                            if sink.send(Message::Text(t.into())).await.is_err() { break; }
                                        }
                                    }
                                    None => {
                                        if let Some(t) = reply(Err(RemoteError::new("resync", "Too far behind"))) {
                                            if sink.send(Message::Text(t.into())).await.is_err() { break; }
                                        }
                                    }
                                }
                                if !st.live && go_live(&mut st, &mut sink, &dev.id).await.is_err() { break; }
                            }
                            _ => {}
                        }
                    }
                    Some(Route::Forward { write, .. }) => {
                        if !st.live && go_live(&mut st, &mut sink, &dev.id).await.is_err() { break; }
                        // re-read the device: read-only can change live, and a revoked device stops here
                        let Some(cur) = hub.device(&dev.id) else {
                            let _ = sink.send(Message::Text(bye_json(ByeReason::Revoked))).await;
                            close_code = Some((4000, "revoked"));
                            break;
                        };
                        if write && cur.read_only {
                            if let Some(t) = reply(Err(RemoteError::read_only())) {
                                if sink.send(Message::Text(t.into())).await.is_err() { break; }
                            }
                            continue;
                        }
                        let hub2 = hub.clone();
                        let tx = reply_tx.clone();
                        let ip_s2 = ip_s.clone();
                        tokio::spawn(async move {
                            let detail = audit_detail(&kind, &obj);
                            let seq = hub2.current_seq();
                            let r = hub2.forward(&cur, &kind, Value::Object(obj)).await;
                            if let Some(d) = detail {
                                let d = match &r { Ok(_) => d, Err(e) => format!("{d} (refused: {})", e.code) };
                                hub2.audit(&cur.name, &ip_s2, &kind, &d);
                            }
                            if let Some(id) = id {
                                let t = match r { Ok(v) => res_ok(id, v, Some(seq)), Err(e) => res_err(id, &e) };
                                let _ = tx.send(t);
                            }
                        });
                    }
                }
            }
        }
    }

    if let Some((code, reason)) = close_code {
        let _ = sink.send(Message::Close(Some(CloseFrame { code, reason: Utf8Bytes::from_static(reason) }))).await;
    }
    let _ = sink.close().await;
    hub.unregister_client(conn);
    hub.audit(&dev.name, &ip_s, "disconnect", "");
}

async fn go_live<S>(st: &mut Loop, sink: &mut S, device_id: &str) -> Result<(), ()>
where
    S: futures_util::Sink<Message> + Unpin,
{
    st.live = true;
    if st.held_overflow {
        st.held.clear();
        st.held_overflow = false;
        sink.send(Message::Text(Utf8Bytes::from_static("{\"type\":\"resync\",\"reason\":\"lagged\"}"))).await.map_err(|_| ())?;
        return Ok(());
    }
    while let Some(o) = st.held.pop_front() {
        if o.seq > st.last_sent && o.visible_to(&st.subs, device_id) {
            st.last_sent = o.seq;
            sink.send(Message::Text(o.json.clone())).await.map_err(|_| ())?;
        }
    }
    Ok(())
}
