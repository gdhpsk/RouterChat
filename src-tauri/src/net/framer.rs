//! Incremental stream framing for `net_stream`.
//!
//! The framer keeps raw bytes and decodes **only complete lines** (split at `\n`, a trailing `\r`
//! is stripped), so a multi-byte UTF-8 sequence split across network chunks is never decoded in
//! halves. Payloads stay strings; JSON parsing happens once, in the TypeScript dialect adapter.
//!
//! Modes:
//! - `Sse`: the WHATWG event-stream rules (`event:`/`data:` fields, consecutive `data:` lines
//!   joined with `\n`, dispatch on a blank line, `:` comments). A final event without the
//!   trailing blank line is dispatched by [`Framer::finish`].
//! - `SseLines`: every `data:` line is dispatched immediately (robust against OpenAI-compatible
//!   servers that omit blank lines). The last `event:` seen since the previous blank line is
//!   attached to it.
//! - `Ndjson`: every non-empty line is one event (`data` = the line).
//! - `None`: raw text; every push emits the longest complete UTF-8 prefix as one event.
//!
//! In both SSE modes `data: [DONE]` is dropped.

use super::{Framing, SseEvent};

/// Everything decoded from one `push` (or `finish`).
#[derive(Debug, Default, Clone, PartialEq)]
pub struct FramerOut {
    pub events: Vec<SseEvent>,
    /// SSE comment lines without the leading `:` (and one optional space). Empty comments
    /// (bare keep-alives) are not reported.
    pub comments: Vec<String>,
}

pub struct Framer {
    mode: Framing,
    buf: Vec<u8>,
    /// bytes of `buf` already known to contain no `\n`
    scanned: usize,
    /// first line not yet seen (UTF-8 BOM handling)
    at_start: bool,
    /// SSE: pending `event:` value
    event: Option<String>,
    /// SSE: pending data buffer
    data: String,
    has_data: bool,
}

impl Framer {
    pub fn new(mode: Framing) -> Self {
        Framer { mode, buf: Vec::new(), scanned: 0, at_start: true, event: None, data: String::new(), has_data: false }
    }

    /// Bytes held back waiting for a line end (or for the rest of a UTF-8 sequence).
    pub fn buffered(&self) -> usize {
        self.buf.len()
    }

    /// Feeds one network chunk and returns every complete event/comment it finished.
    pub fn push(&mut self, bytes: &[u8]) -> FramerOut {
        let mut out = FramerOut::default();
        if bytes.is_empty() {
            return out;
        }
        self.buf.extend_from_slice(bytes);
        if self.mode == Framing::None {
            self.drain_raw(false, &mut out);
            return out;
        }
        let mut start = 0usize;
        while let Some(rel) = self.buf[self.scanned..].iter().position(|&b| b == b'\n') {
            let nl = self.scanned + rel;
            let mut end = nl;
            if end > start && self.buf[end - 1] == b'\r' {
                end -= 1;
            }
            let line = String::from_utf8_lossy(&self.buf[start..end]).into_owned();
            start = nl + 1;
            self.scanned = start;
            self.handle_line(line, &mut out);
        }
        if start > 0 {
            self.buf.drain(..start);
        }
        self.scanned = self.buf.len();
        out
    }

    /// Flushes a trailing partial line and, in `Sse` mode, an event that was not terminated by a
    /// blank line. The framer is reset and can be reused.
    pub fn finish(&mut self) -> FramerOut {
        let mut out = FramerOut::default();
        if self.mode == Framing::None {
            self.drain_raw(true, &mut out);
        } else {
            if !self.buf.is_empty() {
                let mut end = self.buf.len();
                if self.buf[end - 1] == b'\r' {
                    end -= 1;
                }
                let line = String::from_utf8_lossy(&self.buf[..end]).into_owned();
                self.buf.clear();
                self.handle_line(line, &mut out);
            }
            if self.mode == Framing::Sse {
                self.dispatch(&mut out);
            }
        }
        self.buf.clear();
        self.scanned = 0;
        self.at_start = true;
        self.event = None;
        self.data.clear();
        self.has_data = false;
        out
    }

    fn drain_raw(&mut self, flush: bool, out: &mut FramerOut) {
        if self.at_start && self.buf.len() >= 3 {
            if self.buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
                self.buf.drain(..3);
            }
            self.at_start = false;
        } else if self.at_start && flush {
            self.at_start = false;
        } else if self.at_start {
            // wait for at least 3 bytes so a BOM split across chunks is still recognised
            return;
        }
        let mut text = String::new();
        let mut pos = 0usize;
        loop {
            match std::str::from_utf8(&self.buf[pos..]) {
                Ok(s) => {
                    text.push_str(s);
                    pos = self.buf.len();
                    break;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    // the prefix up to `valid` was validated by from_utf8 above
                    text.push_str(std::str::from_utf8(&self.buf[pos..pos + valid]).unwrap_or_default());
                    pos += valid;
                    match e.error_len() {
                        Some(bad) => {
                            text.push('\u{FFFD}');
                            pos += bad;
                        }
                        None => {
                            // incomplete sequence at the end: keep it unless flushing
                            if flush {
                                text.push('\u{FFFD}');
                                pos = self.buf.len();
                            }
                            break;
                        }
                    }
                }
            }
        }
        self.buf.drain(..pos);
        self.scanned = 0;
        if !text.is_empty() {
            out.events.push(SseEvent { event: None, data: text });
        }
    }

    fn handle_line(&mut self, mut line: String, out: &mut FramerOut) {
        if self.at_start {
            self.at_start = false;
            if line.starts_with('\u{FEFF}') {
                line.drain(..'\u{FEFF}'.len_utf8());
            }
        }
        match self.mode {
            Framing::Ndjson => {
                let t = line.trim();
                if !t.is_empty() {
                    let data = if t.len() == line.len() { line } else { t.to_string() };
                    out.events.push(SseEvent { event: None, data });
                }
            }
            Framing::Sse | Framing::SseLines => self.handle_sse_line(line, out),
            Framing::None => {}
        }
    }

    fn handle_sse_line(&mut self, line: String, out: &mut FramerOut) {
        if line.is_empty() {
            match self.mode {
                Framing::Sse => self.dispatch(out),
                _ => self.event = None,
            }
            return;
        }
        if let Some(comment) = line.strip_prefix(':') {
            let c = comment.strip_prefix(' ').unwrap_or(comment);
            if !c.trim().is_empty() {
                out.comments.push(c.to_string());
            }
            return;
        }
        let (field, value) = match line.find(':') {
            Some(i) => {
                let v = &line[i + 1..];
                (&line[..i], v.strip_prefix(' ').unwrap_or(v))
            }
            None => (line.as_str(), ""),
        };
        match field {
            "data" => {
                if self.mode == Framing::SseLines {
                    if !is_done(value) {
                        out.events.push(SseEvent { event: self.event.clone(), data: value.to_string() });
                    }
                } else {
                    if self.has_data {
                        self.data.push('\n');
                    }
                    self.data.push_str(value);
                    self.has_data = true;
                }
            }
            "event" => self.event = if value.is_empty() { None } else { Some(value.to_string()) },
            // "id", "retry" and unknown fields are ignored (no reconnection in this client)
            _ => {}
        }
    }

    fn dispatch(&mut self, out: &mut FramerOut) {
        let event = self.event.take();
        if !self.has_data {
            return;
        }
        self.has_data = false;
        let data = std::mem::take(&mut self.data);
        if !is_done(&data) {
            out.events.push(SseEvent { event, data });
        }
    }
}

fn is_done(data: &str) -> bool {
    data.trim() == "[DONE]"
}
