//! Minimal Model Context Protocol client.
//! Transports: stdio (newline-delimited JSON-RPC over a child process) and Streamable HTTP
//! (JSON-RPC POSTs answered with JSON or an SSE stream).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

pub const PROTOCOL_VERSION: &str = "2025-06-18";
const LOG_CAP: usize = 40_000;

#[derive(Deserialize, Clone, Debug)]
pub struct ServerConfig {
    pub transport: String,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub env: Option<HashMap<String, String>>,
    pub cwd: Option<String>,
    pub url: Option<String>,
    pub headers: Option<HashMap<String, String>>,
}

type Pending = Arc<std::sync::Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

enum Transport {
    Stdio {
        stdin: Arc<Mutex<ChildStdin>>,
        child: Mutex<Child>,
        pending: Pending,
        alive: Arc<AtomicBool>,
    },
    Http {
        url: String,
        headers: HashMap<String, String>,
        session: std::sync::Mutex<Option<String>>,
        client: reqwest::Client,
    },
}

pub struct Conn {
    transport: Transport,
    next_id: AtomicU64,
    log: Arc<std::sync::Mutex<String>>,
    tools_changed: Arc<AtomicBool>,
}

fn conns() -> &'static Mutex<HashMap<String, Arc<Conn>>> {
    static C: OnceLock<Mutex<HashMap<String, Arc<Conn>>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

fn push_log(log: &std::sync::Mutex<String>, s: &str) {
    let mut l = log.lock().unwrap();
    l.push_str(s);
    if !s.ends_with('\n') {
        l.push('\n');
    }
    if l.len() > LOG_CAP {
        let mut cut = l.len() - LOG_CAP / 2;
        while !l.is_char_boundary(cut) {
            cut += 1;
        }
        l.replace_range(..cut, "");
    }
}

fn log_tail(log: &std::sync::Mutex<String>, n: usize) -> String {
    let l = log.lock().unwrap();
    let lines: Vec<&str> = l.lines().collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

/// On Windows, `npx`, `uvx` etc. are .cmd/.exe shims found via PATH + PATHEXT.
#[cfg(windows)]
pub fn resolve_windows(cmd: &str) -> String {
    let p = Path::new(cmd);
    if p.is_file() {
        return cmd.to_string();
    }
    let exts: Vec<String> = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
        .split(';')
        .filter(|e| !e.is_empty())
        .map(|e| e.to_lowercase())
        .collect();
    let dirs: Vec<PathBuf> = if p.is_absolute() || cmd.contains('\\') || cmd.contains('/') {
        p.parent().map(|d| vec![d.to_path_buf()]).unwrap_or_default()
    } else {
        std::env::var_os("PATH").map(|v| std::env::split_paths(&v).collect()).unwrap_or_default()
    };
    let base = p.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_else(|| cmd.to_string());
    for d in dirs {
        if p.extension().is_some() {
            let c = d.join(&base);
            if c.is_file() {
                return c.to_string_lossy().to_string();
            }
        }
        for e in &exts {
            let c = d.join(format!("{base}{e}"));
            if c.is_file() {
                return c.to_string_lossy().to_string();
            }
        }
    }
    cmd.to_string()
}

fn build_command(cmd: &str, args: &[String]) -> Command {
    #[cfg(windows)]
    {
        let resolved = resolve_windows(cmd);
        let lower = resolved.to_lowercase();
        let mut c = if lower.ends_with(".cmd") || lower.ends_with(".bat") {
            let mut c = Command::new("cmd.exe");
            c.arg("/d").arg("/c").arg(&resolved).args(args);
            c
        } else {
            let mut c = Command::new(&resolved);
            c.args(args);
            c
        };
        c.creation_flags(0x0800_0000);
        c
    }
    #[cfg(not(windows))]
    {
        let mut c = Command::new(cmd);
        c.args(args);
        c
    }
}

fn pump_log<R: AsyncRead + Unpin + Send + 'static>(r: R, log: Arc<std::sync::Mutex<String>>) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(r);
        let mut line = Vec::new();
        loop {
            line.clear();
            match reader.read_until(b'\n', &mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => push_log(&log, String::from_utf8_lossy(&line).trim_end()),
            }
        }
    });
}

async fn write_line(stdin: &Mutex<ChildStdin>, v: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(v).map_err(|e| e.to_string())?;
    line.push('\n');
    let mut w = stdin.lock().await;
    w.write_all(line.as_bytes()).await.map_err(|e| format!("Writing to the server failed: {e}"))?;
    w.flush().await.map_err(|e| e.to_string())
}

fn spawn_stdio(cfg: &ServerConfig) -> Result<Conn, String> {
    let cmd = cfg.command.as_deref().filter(|c| !c.trim().is_empty()).ok_or("stdio server needs a command")?;
    let args = cfg.args.clone().unwrap_or_default();
    let mut c = build_command(cmd, &args);
    if let Some(env) = &cfg.env {
        c.envs(env);
    }
    if let Some(cwd) = cfg.cwd.as_deref().filter(|c| !c.trim().is_empty()) {
        c.current_dir(cwd);
    }
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = c.spawn().map_err(|e| format!("Could not start `{cmd}`: {e}. Is it installed and on PATH?"))?;

    let log = Arc::new(std::sync::Mutex::new(String::new()));
    push_log(&log, &format!("$ {cmd} {}", args.join(" ")));
    let stdin = Arc::new(Mutex::new(child.stdin.take().ok_or("no stdin")?));
    let stdout = child.stdout.take().ok_or("no stdout")?;
    if let Some(err) = child.stderr.take() {
        pump_log(err, log.clone());
    }
    let pending: Pending = Arc::new(std::sync::Mutex::new(HashMap::new()));
    let alive = Arc::new(AtomicBool::new(true));
    let tools_changed = Arc::new(AtomicBool::new(false));

    {
        let (pending, alive, log, stdin, tools_changed) = (pending.clone(), alive.clone(), log.clone(), stdin.clone(), tools_changed.clone());
        tokio::spawn(async move {
            // read_until keeps raw bytes up to the newline, so each JSON-RPC line is decoded
            // whole (no UTF-8 sequence is split across reads)
            let mut reader = BufReader::new(stdout);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let text = String::from_utf8_lossy(&buf);
                let text = text.trim();
                if text.is_empty() {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(text) else {
                    push_log(&log, &format!("[stdout] {text}"));
                    continue;
                };
                if let Some(method) = v.get("method").and_then(|m| m.as_str()) {
                    if let Some(id) = v.get("id").cloned() {
                        // request from the server
                        let reply = match method {
                            "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
                            "roots/list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "roots": [] } }),
                            _ => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Client does not support {method}") } }),
                        };
                        let _ = write_line(&stdin, &reply).await;
                    } else if method == "notifications/tools/list_changed" {
                        tools_changed.store(true, Ordering::SeqCst);
                    } else if method == "notifications/message" {
                        push_log(&log, &format!("[log] {}", v.get("params").map(|p| p.to_string()).unwrap_or_default()));
                    }
                    continue;
                }
                if let Some(id) = v.get("id").and_then(|x| x.as_u64()) {
                    if let Some(tx) = pending.lock().unwrap().remove(&id) {
                        let _ = tx.send(v);
                    }
                }
            }
            alive.store(false, Ordering::SeqCst);
            push_log(&log, "[server process exited]");
            pending.lock().unwrap().clear(); // wakes all waiters with an error
        });
    }

    Ok(Conn {
        transport: Transport::Stdio { stdin, child: Mutex::new(child), pending, alive },
        next_id: AtomicU64::new(1),
        log,
        tools_changed,
    })
}

fn http_conn(cfg: &ServerConfig) -> Result<Conn, String> {
    let url = cfg.url.clone().filter(|u| u.starts_with("http")).ok_or("HTTP server needs an http(s) URL")?;
    let client = reqwest::Client::builder().user_agent(concat!("RouterChat/", env!("CARGO_PKG_VERSION"))).build().map_err(|e| e.to_string())?;
    let log = Arc::new(std::sync::Mutex::new(String::new()));
    push_log(&log, &format!("POST {url}"));
    Ok(Conn {
        transport: Transport::Http { url, headers: cfg.headers.clone().unwrap_or_default(), session: std::sync::Mutex::new(None), client },
        next_id: AtomicU64::new(1),
        log,
        tools_changed: Arc::new(AtomicBool::new(false)),
    })
}

/// Splits a byte stream into lines. Bytes are kept until a `\n` arrives, then the complete line
/// (without `\n` and a trailing `\r`) is decoded, so UTF-8 sequences split across chunks decode
/// correctly. Invalid bytes become U+FFFD.
#[derive(Default)]
pub(crate) struct LineDecoder {
    buf: Vec<u8>,
}

impl LineDecoder {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut out = Vec::new();
        let scan_from = self.buf.len();
        self.buf.extend_from_slice(bytes);
        let mut start = 0usize;
        let mut from = scan_from;
        while let Some(rel) = self.buf[from..].iter().position(|&b| b == b'\n') {
            let nl = from + rel;
            out.push(decode_line(&self.buf[start..nl]));
            start = nl + 1;
            from = start;
        }
        if start > 0 {
            self.buf.drain(..start);
        }
        out
    }

    /// The trailing partial line, if any (call once the stream has ended).
    pub(crate) fn finish(&mut self) -> Option<String> {
        if self.buf.is_empty() {
            return None;
        }
        let line = decode_line(&self.buf);
        self.buf.clear();
        Some(line)
    }
}

fn decode_line(bytes: &[u8]) -> String {
    let bytes = bytes.strip_suffix(b"\r").unwrap_or(bytes);
    String::from_utf8_lossy(bytes).into_owned()
}

/// Collects SSE `data:` fields; a blank line completes an event and returns its data (lines
/// joined with `\n`). Comments and other fields (`event:`, `id:`) are ignored.
#[derive(Default)]
pub(crate) struct SseData {
    data: Vec<String>,
}

impl SseData {
    pub(crate) fn line(&mut self, line: &str) -> Option<String> {
        if line.is_empty() {
            return self.finish();
        }
        if let Some(v) = line.strip_prefix("data:") {
            self.data.push(v.strip_prefix(' ').unwrap_or(v).to_string());
        } else if line == "data" {
            self.data.push(String::new());
        }
        None
    }

    /// Dispatches a pending event (stream ended without the final blank line).
    pub(crate) fn finish(&mut self) -> Option<String> {
        if self.data.is_empty() {
            return None;
        }
        let data = self.data.join("\n");
        self.data.clear();
        (!data.trim().is_empty()).then_some(data)
    }
}

fn find_response(v: Value, id: u64) -> Option<Value> {
    match v {
        Value::Array(items) => items.into_iter().find(|x| x.get("id").and_then(|i| i.as_u64()) == Some(id)),
        other if other.get("id").and_then(|i| i.as_u64()) == Some(id) => Some(other),
        _ => None,
    }
}

impl Conn {
    async fn http_post(&self, msg: &Value, id: Option<u64>, timeout: Duration) -> Result<Value, String> {
        let Transport::Http { url, headers, session, client } = &self.transport else { unreachable!() };
        let mut req = client
            .post(url)
            .timeout(timeout)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        if msg.get("method").and_then(|m| m.as_str()) != Some("initialize") {
            req = req.header("MCP-Protocol-Version", PROTOCOL_VERSION);
        }
        for (k, v) in headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let sess = session.lock().unwrap().clone();
        if let Some(s) = sess {
            req = req.header("Mcp-Session-Id", s);
        }
        let mut resp = req.body(serde_json::to_string(msg).map_err(|e| e.to_string())?).send().await.map_err(|e| format!("Request to MCP server failed: {e}"))?;
        if let Some(s) = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            *session.lock().unwrap() = Some(s.to_string());
        }
        let status = resp.status();
        let Some(id) = id else { return Ok(Value::Null) };
        if !status.is_success() {
            let body = resp.text().await.unwrap_or_default();
            let hint = if status.as_u16() == 401 || status.as_u16() == 403 { " — the server needs authentication; add an Authorization header in the server settings" } else { "" };
            return Err(format!("HTTP {status}{hint}\n{}", body.chars().take(800).collect::<String>()));
        }
        let ctype = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        if ctype.contains("text/event-stream") {
            // Bytes are buffered and only complete lines are decoded, so a multi-byte UTF-8
            // character split across two network chunks is never mangled.
            let mut lines = LineDecoder::default();
            let mut events = SseData::default();
            let handle = |data: String| -> Option<Value> {
                let v = serde_json::from_str::<Value>(&data).ok()?;
                if v.get("method").and_then(|m| m.as_str()) == Some("notifications/tools/list_changed") {
                    self.tools_changed.store(true, Ordering::SeqCst);
                }
                find_response(v, id)
            };
            while let Some(chunk) = resp.chunk().await.map_err(|e| format!("Stream error: {e}"))? {
                for line in lines.push(&chunk) {
                    if let Some(r) = events.line(&line).and_then(&handle) {
                        return Ok(r);
                    }
                }
            }
            // stream ended: a last line without "\n" and an event without the blank line
            if let Some(line) = lines.finish() {
                if let Some(r) = events.line(&line).and_then(&handle) {
                    return Ok(r);
                }
            }
            if let Some(r) = events.finish().and_then(&handle) {
                return Ok(r);
            }
            Err("The server closed the stream without answering".into())
        } else {
            let text = resp.text().await.map_err(|e| e.to_string())?;
            let v: Value = serde_json::from_str(&text).map_err(|e| format!("Invalid JSON from server: {e}"))?;
            find_response(v, id).ok_or_else(|| "Server response did not match the request".into())
        }
    }

    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let resp = match &self.transport {
            Transport::Stdio { stdin, pending, alive, .. } => {
                if !alive.load(Ordering::SeqCst) {
                    return Err(format!("The server process has exited.\n{}", log_tail(&self.log, 15)));
                }
                let (tx, rx) = oneshot::channel();
                pending.lock().unwrap().insert(id, tx);
                write_line(stdin, &msg).await?;
                match tokio::time::timeout(timeout, rx).await {
                    Ok(Ok(v)) => v,
                    Ok(Err(_)) => return Err(format!("The server closed the connection.\n{}", log_tail(&self.log, 15))),
                    Err(_) => {
                        pending.lock().unwrap().remove(&id);
                        let _ = self.notify("notifications/cancelled", json!({ "requestId": id, "reason": "timeout" })).await;
                        return Err(format!("Timed out after {}s waiting for {method}", timeout.as_secs()));
                    }
                }
            }
            Transport::Http { .. } => self.http_post(&msg, Some(id), timeout).await?,
        };
        if let Some(err) = resp.get("error") {
            return Err(format!(
                "MCP error {}: {}",
                err.get("code").map(|c| c.to_string()).unwrap_or_default(),
                err.get("message").and_then(|m| m.as_str()).unwrap_or("unknown error")
            ));
        }
        Ok(resp.get("result").cloned().unwrap_or(Value::Null))
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let msg = json!({ "jsonrpc": "2.0", "method": method, "params": params });
        match &self.transport {
            Transport::Stdio { stdin, .. } => write_line(stdin, &msg).await,
            Transport::Http { .. } => self.http_post(&msg, None, Duration::from_secs(30)).await.map(|_| ()),
        }
    }

    async fn shutdown(&self) {
        match &self.transport {
            Transport::Stdio { child, .. } => {
                let mut c = child.lock().await;
                if let Some(pid) = c.id() {
                    crate::procs::kill_tree(pid);
                }
                let _ = c.kill().await;
            }
            Transport::Http { url, headers, session, client } => {
                // politely end the session
                let sess = session.lock().unwrap().clone();
                if let Some(s) = sess {
                    let mut req = client.delete(url).header("Mcp-Session-Id", s).timeout(Duration::from_secs(5));
                    for (k, v) in headers {
                        req = req.header(k.as_str(), v.as_str());
                    }
                    let _ = req.send().await;
                }
            }
        }
    }

    async fn list_tools(&self) -> Result<Vec<Value>, String> {
        let mut tools = vec![];
        let mut cursor: Option<String> = None;
        for _ in 0..50 {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let r = self.request("tools/list", params, Duration::from_secs(60)).await?;
            if let Some(t) = r.get("tools").and_then(|t| t.as_array()) {
                tools.extend(t.iter().cloned());
            }
            cursor = r.get("nextCursor").and_then(|c| c.as_str()).map(str::to_string);
            if cursor.is_none() {
                break;
            }
        }
        self.tools_changed.store(false, Ordering::SeqCst);
        Ok(tools)
    }
}

async fn get(name: &str) -> Result<Arc<Conn>, String> {
    conns().lock().await.get(name).cloned().ok_or_else(|| format!("MCP server '{name}' is not connected"))
}

// ───────────────────────── commands

#[tauri::command]
pub async fn mcp_connect(name: String, config: ServerConfig) -> Result<Value, String> {
    if let Some(old) = conns().lock().await.remove(&name) {
        old.shutdown().await;
    }
    let conn = Arc::new(match config.transport.as_str() {
        "stdio" => spawn_stdio(&config)?,
        "http" => http_conn(&config)?,
        t => return Err(format!("Unknown transport '{t}' (use stdio or http)")),
    });
    let init = conn
        .request(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": { "roots": { "listChanged": false } },
                "clientInfo": { "name": "RouterChat", "version": env!("CARGO_PKG_VERSION") }
            }),
            Duration::from_secs(90),
        )
        .await;
    let init = match init {
        Ok(v) => v,
        Err(e) => {
            conn.shutdown().await;
            let tail = log_tail(&conn.log, 20);
            return Err(if e.contains(&tail) { format!("Initialization failed: {e}") } else { format!("Initialization failed: {e}\n--- server output ---\n{tail}") });
        }
    };
    if let Err(e) = conn.notify("notifications/initialized", json!({})).await {
        conn.shutdown().await;
        return Err(e);
    }
    let has_tools = init.get("capabilities").map(|c| c.get("tools").is_some()).unwrap_or(true);
    let tools = if has_tools { conn.list_tools().await.unwrap_or_default() } else { vec![] };
    conns().lock().await.insert(name, conn);
    Ok(json!({
        "serverInfo": init.get("serverInfo"),
        "protocolVersion": init.get("protocolVersion"),
        "instructions": init.get("instructions"),
        "capabilities": init.get("capabilities"),
        "tools": tools,
    }))
}

#[tauri::command]
pub async fn mcp_list_tools(name: String) -> Result<Vec<Value>, String> {
    get(&name).await?.list_tools().await
}

#[tauri::command]
pub async fn mcp_call(name: String, tool: String, arguments: Option<Value>, timeout_seconds: Option<u64>) -> Result<Value, String> {
    let conn = get(&name).await?;
    let args = match arguments {
        Some(Value::Object(m)) => Value::Object(m),
        _ => json!({}),
    };
    let t = Duration::from_secs(timeout_seconds.unwrap_or(300).clamp(5, 3600));
    conn.request("tools/call", json!({ "name": tool, "arguments": args }), t).await
}

#[tauri::command]
pub async fn mcp_disconnect(name: String) -> Result<(), String> {
    if let Some(c) = conns().lock().await.remove(&name) {
        c.shutdown().await;
    }
    Ok(())
}

/// Best-effort synchronous cleanup called on app exit so stdio MCP child trees don't orphan on Windows.
pub fn shutdown() {
    let drained: Vec<Arc<Conn>> = match conns().try_lock() {
        Ok(mut g) => g.drain().map(|(_, c)| c).collect(),
        Err(_) => return,
    };
    for c in drained {
        if let Transport::Stdio { child, alive, .. } = &c.transport {
            alive.store(false, Ordering::SeqCst);
            if let Ok(mut ch) = child.try_lock() {
                if let Some(pid) = ch.id() {
                    #[cfg(windows)]
                    {
                        use std::os::windows::process::CommandExt;
                        let _ = std::process::Command::new("taskkill")
                            .args(["/PID", &pid.to_string(), "/T", "/F"])
                            .creation_flags(0x08000000)
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .spawn();
                    }
                    #[cfg(not(windows))]
                    let _ = pid;
                }
                let _ = ch.start_kill();
            }
        }
    }
}

#[derive(Serialize)]
pub struct McpStatus {
    name: String,
    alive: bool,
    tools_changed: bool,
}

#[tauri::command]
pub async fn mcp_status() -> Vec<McpStatus> {
    conns()
        .lock()
        .await
        .iter()
        .map(|(n, c)| McpStatus {
            name: n.clone(),
            alive: match &c.transport {
                Transport::Stdio { alive, .. } => alive.load(Ordering::SeqCst),
                Transport::Http { .. } => true,
            },
            tools_changed: c.tools_changed.load(Ordering::SeqCst),
        })
        .collect()
}

#[tauri::command]
pub async fn mcp_logs(name: String) -> String {
    match conns().lock().await.get(&name) {
        Some(c) => c.log.lock().unwrap().clone(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::{LineDecoder, SseData};

    fn feed(chunks: &[&[u8]]) -> Vec<String> {
        let mut d = LineDecoder::default();
        let mut out: Vec<String> = chunks.iter().flat_map(|c| d.push(c)).collect();
        out.extend(d.finish());
        out
    }

    fn events(chunks: &[&[u8]]) -> Vec<String> {
        let mut d = LineDecoder::default();
        let mut sse = SseData::default();
        let mut out = Vec::new();
        for c in chunks {
            for line in d.push(c) {
                out.extend(sse.line(&line));
            }
        }
        if let Some(line) = d.finish() {
            out.extend(sse.line(&line));
        }
        out.extend(sse.finish());
        out
    }

    #[test]
    fn line_decoder_keeps_multibyte_chars_split_across_chunks() {
        let text = "data: {\"text\":\"Grüße € 𝄞 日本語\"}\n";
        let expected = vec![text.trim_end_matches('\n').to_string()];
        let bytes = text.as_bytes();
        for i in 0..=bytes.len() {
            assert_eq!(feed(&[&bytes[..i], &bytes[i..]]), expected, "split at {i}");
        }
        let chunks: Vec<&[u8]> = bytes.chunks(1).collect();
        assert_eq!(feed(&chunks), expected, "one byte at a time");
    }

    #[test]
    fn line_decoder_strips_cr_and_handles_split_crlf() {
        assert_eq!(feed(&[b"a\r\nb\r\n"]), vec!["a", "b"]);
        assert_eq!(feed(&[b"a\r", b"\n", b"\r\n"]), vec!["a", ""]);
        assert_eq!(feed(&[b"tail without newline"]), vec!["tail without newline"]);
        assert_eq!(feed(&[b"bad \xFF byte\n"]), vec!["bad \u{FFFD} byte"]);
        assert!(feed(&[]).is_empty());
    }

    #[test]
    fn sse_events_from_lines() {
        // CRLF framing, an event: field, a comment and a two-line data payload
        let out = events(&[b"event: message\r\n: keep-alive\r\ndata: {\"a\":\r\ndata: 1}\r\n\r\n", b"data: {\"b\":2}\n\n"]);
        assert_eq!(out, vec!["{\"a\":\n1}", "{\"b\":2}"]);
        // a multi-byte character split across chunks inside an event
        let e = "data: {\"t\":\"é\"}\n\n".as_bytes();
        let cut = e.iter().position(|&b| b == 0xC3).unwrap() + 1;
        assert_eq!(events(&[&e[..cut], &e[cut..]]), vec!["{\"t\":\"é\"}"]);
        // missing final blank line, with and without the final newline
        assert_eq!(events(&[b"data: last\n"]), vec!["last"]);
        assert_eq!(events(&[b"data: last"]), vec!["last"]);
        // blank lines without data produce nothing; "data:" without a space is accepted
        assert_eq!(events(&[b"\n\n: c\n\ndata:x\n\n"]), vec!["x"]);
    }
}
