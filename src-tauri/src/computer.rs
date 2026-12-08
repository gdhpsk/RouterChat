//! Computer use: screenshots and synthetic mouse / keyboard input.
//!
//! The model works in a scaled "frame": each display is shrunk to fit max_width x max_height,
//! and coordinates it sends are mapped back to physical screen pixels here.

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
pub struct Display {
    pub index: usize,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub primary: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Frame {
    pub d: Display,
    pub w: u32,
    pub h: u32,
}

pub(crate) fn frame_for(d: Display, max_w: u32, max_h: u32) -> Frame {
    let s = (max_w.max(320) as f64 / d.width.max(1) as f64)
        .min(max_h.max(240) as f64 / d.height.max(1) as f64)
        .min(1.0);
    Frame {
        d,
        w: ((d.width as f64 * s).round() as u32).max(1),
        h: ((d.height as f64 * s).round() as u32).max(1),
    }
}

impl Frame {
    /// frame coordinates -> physical screen coordinates
    pub fn to_screen(&self, x: f64, y: f64) -> (i32, i32) {
        let x = x.clamp(0.0, self.w as f64 - 1.0);
        let y = y.clamp(0.0, self.h as f64 - 1.0);
        (
            self.d.x + (x * self.d.width as f64 / self.w as f64).round() as i32,
            self.d.y + (y * self.d.height as f64 / self.h as f64).round() as i32,
        )
    }
    /// physical screen coordinates -> frame coordinates (None if on another display)
    pub fn from_screen(&self, x: i32, y: i32) -> Option<(i64, i64)> {
        let (rx, ry) = (x - self.d.x, y - self.d.y);
        if rx < 0 || ry < 0 || rx >= self.d.width || ry >= self.d.height {
            return None;
        }
        Some((
            (rx as f64 * self.w as f64 / self.d.width as f64).round() as i64,
            (ry as f64 * self.h as f64 / self.d.height as f64).round() as i64,
        ))
    }
}

/// Area-average downscale of BGRA pixels into RGB.
pub(crate) fn downscale(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    let mut out = vec![0u8; dw * dh * 3];
    for dy in 0..dh {
        let y0 = dy * sh / dh;
        let y1 = ((dy + 1) * sh / dh).max(y0 + 1).min(sh);
        for dx in 0..dw {
            let x0 = dx * sw / dw;
            let x1 = ((dx + 1) * sw / dw).max(x0 + 1).min(sw);
            let (mut r, mut g, mut b, mut n) = (0u32, 0u32, 0u32, 0u32);
            for y in y0..y1 {
                let row = y * sw * 4;
                for x in x0..x1 {
                    let p = row + x * 4;
                    b += src[p] as u32;
                    g += src[p + 1] as u32;
                    r += src[p + 2] as u32;
                    n += 1;
                }
            }
            let o = (dy * dw + dx) * 3;
            out[o] = (r / n) as u8;
            out[o + 1] = (g / n) as u8;
            out[o + 2] = (b / n) as u8;
        }
    }
    out
}

pub(crate) fn png_rgb(data: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Eight);
        let mut wr = enc.write_header().map_err(|e| e.to_string())?;
        wr.write_image_data(data).map_err(|e| e.to_string())?;
        wr.finish().map_err(|e| e.to_string())?;
    }
    Ok(out)
}

/// Baseline JPEG of RGB pixels (screenshots: ~5x smaller and faster to encode than PNG).
pub(crate) fn jpeg_rgb(data: &[u8], w: u32, h: u32, quality: u8) -> Result<Vec<u8>, String> {
    let (w16, h16) = (u16::try_from(w).map_err(|_| "image too wide for JPEG")?, u16::try_from(h).map_err(|_| "image too tall for JPEG")?);
    let mut out = Vec::with_capacity((w as usize * h as usize) / 8);
    jpeg_encoder::Encoder::new(&mut out, quality.clamp(1, 100))
        .encode(data, w16, h16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

/// JPEG quality for full screenshots.
pub(crate) const SCREENSHOT_QUALITY: u8 = 80;

/// Encode a screenshot as a data URL: JPEG q80 for full frames, PNG for zoomed regions (crisp text).
pub(crate) fn encode_screenshot(rgb: &[u8], w: u32, h: u32, zoomed: bool) -> Result<String, String> {
    let (mime, bytes) = if zoomed { ("image/png", png_rgb(rgb, w, h)?) } else { ("image/jpeg", jpeg_rgb(rgb, w, h, SCREENSHOT_QUALITY)?) };
    Ok(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
}

// ───────────────────────── key names

/// Parse "ctrl+shift+t" into virtual-key codes. Returns None for unknown names.
pub(crate) fn parse_combo(combo: &str) -> Result<Vec<u16>, String> {
    let combo = combo.trim();
    if combo.is_empty() {
        return Err("empty key".into());
    }
    // "ctrl++" means ctrl and the plus key
    let mut parts: Vec<String> = combo.split('+').map(|s| s.trim().to_string()).collect();
    if combo.ends_with("++") || combo == "+" {
        parts.retain(|p| !p.is_empty());
        parts.push("plus".into());
    }
    let mut out = Vec::new();
    for p in parts.iter().filter(|p| !p.is_empty()) {
        out.push(vk_for(p).ok_or_else(|| format!("unknown key name \"{p}\" (use names like ctrl, shift, alt, win, enter, tab, esc, up, f5, a)"))?);
    }
    Ok(out)
}

fn vk_for(name: &str) -> Option<u16> {
    let n = name.to_ascii_lowercase().replace(['_', '-', ' '], "");
    let vk = match n.as_str() {
        "ctrl" | "control" | "ctl" | "lctrl" | "controlleft" => 0x11,
        "rctrl" | "controlright" => 0xA3,
        "shift" | "lshift" | "shiftleft" => 0x10,
        "rshift" | "shiftright" => 0xA1,
        "alt" | "option" | "lalt" | "altleft" => 0x12,
        "ralt" | "altright" | "altgr" => 0xA5,
        "win" | "windows" | "super" | "cmd" | "command" | "meta" | "lwin" | "start" => 0x5B,
        "rwin" => 0x5C,
        "enter" | "return" | "kpenter" => 0x0D,
        "tab" => 0x09,
        "esc" | "escape" => 0x1B,
        "space" | "spacebar" => 0x20,
        "backspace" | "back" | "bksp" => 0x08,
        "delete" | "del" => 0x2E,
        "insert" | "ins" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "pgup" | "prior" => 0x21,
        "pagedown" | "pgdn" | "next" => 0x22,
        "up" | "arrowup" => 0x26,
        "down" | "arrowdown" => 0x28,
        "left" | "arrowleft" => 0x25,
        "right" | "arrowright" => 0x27,
        "capslock" | "caps" => 0x14,
        "printscreen" | "print" | "prtsc" | "snapshot" => 0x2C,
        "menu" | "apps" | "contextmenu" => 0x5D,
        "numlock" => 0x90,
        "scrolllock" => 0x91,
        "pause" | "break" => 0x13,
        "minus" | "hyphen" => 0xBD,
        "plus" | "equal" | "equals" => 0xBB,
        "comma" => 0xBC,
        "period" | "dot" => 0xBE,
        "slash" => 0xBF,
        "backslash" => 0xDC,
        "semicolon" => 0xBA,
        "quote" | "apostrophe" => 0xDE,
        "grave" | "backtick" | "tilde" => 0xC0,
        "bracketleft" | "lbracket" => 0xDB,
        "bracketright" | "rbracket" => 0xDD,
        "volumeup" => 0xAF,
        "volumedown" => 0xAE,
        "volumemute" | "mute" => 0xAD,
        "medianext" => 0xB0,
        "mediaprev" | "mediaprevious" => 0xB1,
        "mediaplaypause" | "playpause" => 0xB3,
        "browserback" => 0xA6,
        "browserforward" => 0xA7,
        _ => {
            if let Some(f) = n.strip_prefix('f').and_then(|x| x.parse::<u16>().ok()) {
                if (1..=24).contains(&f) {
                    return Some(0x70 + f - 1);
                }
            }
            if let Some(k) = n.strip_prefix("kp").or_else(|| n.strip_prefix("numpad")).and_then(|x| x.parse::<u16>().ok()) {
                if k <= 9 {
                    return Some(0x60 + k);
                }
            }
            let mut chars = name.chars();
            let c = chars.next()?;
            if chars.next().is_some() {
                return None;
            }
            if c.is_ascii_alphanumeric() {
                return Some(c.to_ascii_uppercase() as u16);
            }
            return match c {
                '-' => Some(0xBD),
                '=' => Some(0xBB),
                ',' => Some(0xBC),
                '.' => Some(0xBE),
                '/' => Some(0xBF),
                '\\' => Some(0xDC),
                ';' => Some(0xBA),
                '\'' => Some(0xDE),
                '`' => Some(0xC0),
                '[' => Some(0xDB),
                ']' => Some(0xDD),
                _ => None,
            };
        }
    };
    Some(vk)
}

// ───────────────────────── platform layer

#[cfg(windows)]
mod imp {
    use super::Display;
    use std::mem::{size_of, zeroed};
    use std::ptr::{null, null_mut};
    use std::thread::sleep;
    use std::time::Duration;
    use windows_sys::Win32::Foundation::{LPARAM, POINT, RECT};
    use windows_sys::Win32::Graphics::Gdi::*;
    use windows_sys::Win32::UI::HiDpi::{SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    /// Work in physical pixels so captures and clicks line up on scaled displays.
    pub fn dpi_aware() {
        unsafe {
            SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
    }

    unsafe extern "system" fn enum_cb(hm: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> i32 {
        let v = &mut *(data as *mut Vec<Display>);
        let mut mi: MONITORINFO = zeroed();
        mi.cbSize = size_of::<MONITORINFO>() as u32;
        if GetMonitorInfoW(hm, &mut mi) != 0 {
            let r = mi.rcMonitor;
            v.push(Display { index: 0, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, primary: mi.dwFlags & 1 != 0 });
        }
        1
    }

    pub fn displays() -> Vec<Display> {
        let mut v: Vec<Display> = Vec::new();
        unsafe {
            EnumDisplayMonitors(null_mut(), null(), Some(enum_cb), &mut v as *mut _ as LPARAM);
        }
        v.sort_by_key(|d| (!d.primary, d.x, d.y));
        for (i, d) in v.iter_mut().enumerate() {
            d.index = i;
        }
        v
    }

    pub fn cursor() -> (i32, i32) {
        let mut p = POINT { x: 0, y: 0 };
        unsafe {
            GetCursorPos(&mut p);
        }
        (p.x, p.y)
    }

    /// BGRA pixels of a screen rectangle, with the mouse pointer drawn in.
    pub fn capture(x: i32, y: i32, w: i32, h: i32) -> Result<Vec<u8>, String> {
        unsafe {
            let screen = GetDC(null_mut());
            if screen.is_null() {
                return Err("could not access the screen".into());
            }
            let mem = CreateCompatibleDC(screen);
            let bmp = CreateCompatibleBitmap(screen, w, h);
            let old = SelectObject(mem, bmp as _);
            let ok = BitBlt(mem, 0, 0, w, h, screen, x, y, SRCCOPY | CAPTUREBLT);

            let mut ci: CURSORINFO = zeroed();
            ci.cbSize = size_of::<CURSORINFO>() as u32;
            if GetCursorInfo(&mut ci) != 0 && ci.flags & CURSOR_SHOWING != 0 {
                let mut ii: ICONINFO = zeroed();
                let (mut hx, mut hy) = (0, 0);
                if GetIconInfo(ci.hCursor as _, &mut ii) != 0 {
                    hx = ii.xHotspot as i32;
                    hy = ii.yHotspot as i32;
                    if !ii.hbmMask.is_null() {
                        DeleteObject(ii.hbmMask as _);
                    }
                    if !ii.hbmColor.is_null() {
                        DeleteObject(ii.hbmColor as _);
                    }
                }
                DrawIconEx(mem, ci.ptScreenPos.x - x - hx, ci.ptScreenPos.y - y - hy, ci.hCursor as _, 0, 0, 0, null_mut(), DI_NORMAL);
            }

            let mut bi: BITMAPINFO = zeroed();
            bi.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            bi.bmiHeader.biWidth = w;
            bi.bmiHeader.biHeight = -h; // top-down
            bi.bmiHeader.biPlanes = 1;
            bi.bmiHeader.biBitCount = 32;
            bi.bmiHeader.biCompression = BI_RGB as _;
            let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
            let lines = GetDIBits(mem, bmp, 0, h as u32, buf.as_mut_ptr() as _, &mut bi, DIB_RGB_COLORS);

            SelectObject(mem, old);
            DeleteObject(bmp as _);
            DeleteDC(mem);
            ReleaseDC(null_mut(), screen);
            if ok == 0 || lines == 0 {
                return Err("screen capture failed (is the screen locked?)".into());
            }
            Ok(buf)
        }
    }

    fn send(inputs: &[INPUT]) -> Result<(), String> {
        let n = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32) };
        if (n as usize) != inputs.len() {
            return Err("input was blocked by Windows (a higher-privilege window, such as an admin app or UAC prompt, may be focused)".into());
        }
        Ok(())
    }

    fn mouse(flags: u32, data: i32) -> INPUT {
        let mut i: INPUT = unsafe { zeroed() };
        i.r#type = INPUT_MOUSE;
        i.Anonymous.mi = MOUSEINPUT { dx: 0, dy: 0, mouseData: data as _, dwFlags: flags as _, time: 0, dwExtraInfo: 0 };
        i
    }

    fn is_extended(vk: u16) -> bool {
        matches!(vk, 0x21..=0x28 | 0x2C | 0x2D | 0x2E | 0x5B | 0x5C | 0x5D | 0x6F | 0x90 | 0xA3 | 0xA5)
    }

    fn key(vk: u16, up: bool) -> INPUT {
        let mut i: INPUT = unsafe { zeroed() };
        i.r#type = INPUT_KEYBOARD;
        let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
        let mut flags = 0u32;
        if is_extended(vk) {
            flags |= KEYEVENTF_EXTENDEDKEY as u32;
        }
        if up {
            flags |= KEYEVENTF_KEYUP as u32;
        }
        i.Anonymous.ki = KEYBDINPUT { wVk: vk as _, wScan: scan, dwFlags: flags as _, time: 0, dwExtraInfo: 0 };
        i
    }

    fn unicode(unit: u16, up: bool) -> INPUT {
        let mut i: INPUT = unsafe { zeroed() };
        i.r#type = INPUT_KEYBOARD;
        let mut flags = KEYEVENTF_UNICODE as u32;
        if up {
            flags |= KEYEVENTF_KEYUP as u32;
        }
        i.Anonymous.ki = KEYBDINPUT { wVk: 0, wScan: unit, dwFlags: flags as _, time: 0, dwExtraInfo: 0 };
        i
    }

    pub fn move_to(x: i32, y: i32) -> Result<(), String> {
        if unsafe { SetCursorPos(x, y) } == 0 {
            return Err("could not move the mouse".into());
        }
        Ok(())
    }

    fn button_flags(button: &str) -> (u32, u32) {
        match button {
            "right" => (MOUSEEVENTF_RIGHTDOWN as u32, MOUSEEVENTF_RIGHTUP as u32),
            "middle" => (MOUSEEVENTF_MIDDLEDOWN as u32, MOUSEEVENTF_MIDDLEUP as u32),
            _ => (MOUSEEVENTF_LEFTDOWN as u32, MOUSEEVENTF_LEFTUP as u32),
        }
    }

    pub fn button(button: &str, down: bool) -> Result<(), String> {
        let (d, u) = button_flags(button);
        send(&[mouse(if down { d } else { u }, 0)])
    }

    pub fn click(button: &str, count: u32) -> Result<(), String> {
        let (d, u) = button_flags(button);
        for i in 0..count {
            if i > 0 {
                sleep(Duration::from_millis(40));
            }
            send(&[mouse(d, 0), mouse(u, 0)])?;
        }
        Ok(())
    }

    pub fn wheel(dx: i32, dy: i32) -> Result<(), String> {
        let mut v = Vec::new();
        // one notch per event so apps that ignore large deltas still scroll the right amount
        for _ in 0..dy.unsigned_abs() {
            v.push(mouse(MOUSEEVENTF_WHEEL as u32, if dy > 0 { 120 } else { -120 }));
        }
        for _ in 0..dx.unsigned_abs() {
            v.push(mouse(MOUSEEVENTF_HWHEEL as u32, if dx > 0 { 120 } else { -120 }));
        }
        for i in v {
            send(&[i])?;
            sleep(Duration::from_millis(15));
        }
        Ok(())
    }

    pub fn keys_down(vks: &[u16]) -> Result<(), String> {
        let v: Vec<INPUT> = vks.iter().map(|&k| key(k, false)).collect();
        send(&v)
    }
    pub fn keys_up(vks: &[u16]) -> Result<(), String> {
        let v: Vec<INPUT> = vks.iter().rev().map(|&k| key(k, true)).collect();
        send(&v)
    }

    pub fn type_text(text: &str) -> Result<(), String> {
        for ch in text.chars() {
            match ch {
                '\r' => continue,
                '\n' => send(&[key(0x0D, false), key(0x0D, true)])?,
                '\t' => send(&[key(0x09, false), key(0x09, true)])?,
                _ => {
                    let mut buf = [0u16; 2];
                    let mut v = Vec::new();
                    for &u in ch.encode_utf16(&mut buf).iter() {
                        v.push(unicode(u, false));
                        v.push(unicode(u, true));
                    }
                    send(&v)?;
                }
            }
            sleep(Duration::from_millis(4));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Display;
    const NO: &str = "computer use is only implemented on Windows";
    pub fn dpi_aware() {}
    pub fn displays() -> Vec<Display> {
        Vec::new()
    }
    pub fn cursor() -> (i32, i32) {
        (0, 0)
    }
    pub fn capture(_: i32, _: i32, _: i32, _: i32) -> Result<Vec<u8>, String> {
        Err(NO.into())
    }
    pub fn move_to(_: i32, _: i32) -> Result<(), String> {
        Err(NO.into())
    }
    pub fn button(_: &str, _: bool) -> Result<(), String> {
        Err(NO.into())
    }
    pub fn click(_: &str, _: u32) -> Result<(), String> {
        Err(NO.into())
    }
    pub fn wheel(_: i32, _: i32) -> Result<(), String> {
        Err(NO.into())
    }
    pub fn keys_down(_: &[u16]) -> Result<(), String> {
        Err(NO.into())
    }
    pub fn keys_up(_: &[u16]) -> Result<(), String> {
        Err(NO.into())
    }
    pub fn type_text(_: &str) -> Result<(), String> {
        Err(NO.into())
    }
}

// ───────────────────────── commands

const DEFAULT_W: u32 = 1280;
const DEFAULT_H: u32 = 800;

fn display(index: Option<usize>) -> Result<Display, String> {
    let ds = imp::displays();
    if ds.is_empty() {
        return Err("no displays found".into());
    }
    let i = index.unwrap_or(0);
    ds.get(i).copied().ok_or_else(|| format!("display {i} doesn't exist (there are {})", ds.len()))
}

fn cursor_in(f: &Frame) -> Value {
    let (x, y) = imp::cursor();
    match f.from_screen(x, y) {
        Some((fx, fy)) => json!([fx, fy]),
        None => Value::Null,
    }
}

pub(crate) fn screenshot_sync(index: Option<usize>, max_w: u32, max_h: u32, region: Option<[f64; 4]>) -> Result<Value, String> {
    imp::dpi_aware();
    let d = display(index)?;
    let f = frame_for(d, max_w, max_h);
    // region (frame coordinates) -> physical rectangle
    let (px, py, pw, ph) = match region {
        Some([x0, y0, x1, y1]) => {
            let (ax, ay) = f.to_screen(x0.min(x1), y0.min(y1));
            let (bx, by) = f.to_screen(x0.max(x1), y0.max(y1));
            ((ax), (ay), (bx - ax).max(8), (by - ay).max(8))
        }
        None => (d.x, d.y, d.width, d.height),
    };
    let raw = imp::capture(px, py, pw, ph)?;
    let s = (max_w as f64 / pw as f64).min(max_h as f64 / ph as f64);
    // zoomed regions may be enlarged up to 2x so small text becomes legible
    let s = if region.is_some() { s.min(2.0) } else { s.min(1.0) };
    let (ow, oh) = (((pw as f64 * s).round() as usize).max(1), ((ph as f64 * s).round() as usize).max(1));
    let rgb = if ow <= pw as usize {
        downscale(&raw, pw as usize, ph as usize, ow, oh)
    } else {
        upscale(&raw, pw as usize, ph as usize, ow, oh)
    };
    let image = encode_screenshot(&rgb, ow as u32, oh as u32, region.is_some())?;
    Ok(json!({
        "image": image,
        "width": ow,
        "height": oh,
        "display": d.index,
        "frame_width": f.w,
        "frame_height": f.h,
        "screen_width": d.width,
        "screen_height": d.height,
        "cursor": cursor_in(&f),
        "zoomed": region.is_some(),
    }))
}

/// nearest-neighbour enlarge of BGRA into RGB (for zoom)
fn upscale(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    let mut out = vec![0u8; dw * dh * 3];
    for y in 0..dh {
        let sy = (y * sh / dh).min(sh - 1);
        for x in 0..dw {
            let sx = (x * sw / dw).min(sw - 1);
            let p = (sy * sw + sx) * 4;
            let o = (y * dw + x) * 3;
            out[o] = src[p + 2];
            out[o + 1] = src[p + 1];
            out[o + 2] = src[p];
        }
    }
    out
}

#[tauri::command]
pub async fn computer_info(max_width: Option<u32>, max_height: Option<u32>) -> Result<Value, String> {
    let (mw, mh) = (max_width.unwrap_or(DEFAULT_W), max_height.unwrap_or(DEFAULT_H));
    tokio::task::spawn_blocking(move || {
        imp::dpi_aware();
        let ds: Vec<Value> = imp::displays()
            .into_iter()
            .map(|d| {
                let f = frame_for(d, mw, mh);
                json!({ "index": d.index, "primary": d.primary, "width": d.width, "height": d.height, "frame_width": f.w, "frame_height": f.h })
            })
            .collect();
        if ds.is_empty() {
            return Err("no displays found".to_string());
        }
        Ok(json!({ "displays": ds }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn computer_screenshot(display: Option<usize>, max_width: Option<u32>, max_height: Option<u32>, region: Option<[f64; 4]>) -> Result<Value, String> {
    let (mw, mh) = (max_width.unwrap_or(DEFAULT_W), max_height.unwrap_or(DEFAULT_H));
    tokio::task::spawn_blocking(move || screenshot_sync(display, mw, mh, region)).await.map_err(|e| e.to_string())?
}

#[derive(serde::Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ActionArgs {
    pub action: String,
    pub display: Option<usize>,
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
    pub coordinate: Option<[f64; 2]>,
    pub start_coordinate: Option<[f64; 2]>,
    pub text: Option<String>,
    pub scroll_direction: Option<String>,
    pub scroll_amount: Option<i32>,
    pub duration: Option<f64>,
    pub modifiers: Option<String>,
}

pub(crate) const FAILSAFE: &str = "FAILSAFE";

pub(crate) fn action_sync(a: ActionArgs) -> Result<Value, String> {
    use std::thread::sleep;
    use std::time::Duration;
    imp::dpi_aware();
    let d = display(a.display)?;
    let f = frame_for(d, a.max_width.unwrap_or(DEFAULT_W), a.max_height.unwrap_or(DEFAULT_H));

    // fail-safe: the user can stop the agent by slamming the mouse into the top-left corner
    let observe = matches!(a.action.as_str(), "cursor_position" | "wait");
    if !observe {
        let prim = display(Some(0))?;
        let (cx, cy) = imp::cursor();
        if cx <= prim.x + 1 && cy <= prim.y + 1 {
            return Err(format!("{FAILSAFE}: the mouse is in the top-left corner of the screen, which means the user wants computer use to stop."));
        }
    }

    let point = |c: Option<[f64; 2]>, what: &str| -> Result<(i32, i32), String> {
        let [x, y] = c.ok_or_else(|| format!("{what} requires \"coordinate\": [x, y]"))?;
        if x < 0.0 || y < 0.0 || x >= f.w as f64 || y >= f.h as f64 {
            return Err(format!("coordinate ({x}, {y}) is outside the screenshot ({}x{})", f.w, f.h));
        }
        Ok(f.to_screen(x, y))
    };
    let mods = match a.modifiers.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => parse_combo(m)?,
        None => Vec::new(),
    };
    let with_mods = |run: &dyn Fn() -> Result<(), String>| -> Result<(), String> {
        if !mods.is_empty() {
            imp::keys_down(&mods)?;
            sleep(Duration::from_millis(20));
        }
        let r = run();
        if !mods.is_empty() {
            let _ = imp::keys_up(&mods);
        }
        r
    };
    let fmt = |c: Option<[f64; 2]>| c.map(|[x, y]| format!(" at ({}, {})", x.round(), y.round())).unwrap_or_default();
    let mod_note = a.modifiers.as_deref().filter(|m| !m.trim().is_empty()).map(|m| format!(" holding {m}")).unwrap_or_default();

    let msg = match a.action.as_str() {
        "mouse_move" => {
            let (x, y) = point(a.coordinate, "mouse_move")?;
            imp::move_to(x, y)?;
            format!("Moved the mouse{}.", fmt(a.coordinate))
        }
        "left_click" | "right_click" | "middle_click" | "double_click" | "triple_click" => {
            if a.coordinate.is_some() {
                let (x, y) = point(a.coordinate, &a.action)?;
                imp::move_to(x, y)?;
                sleep(Duration::from_millis(40));
            }
            let (btn, n) = match a.action.as_str() {
                "right_click" => ("right", 1),
                "middle_click" => ("middle", 1),
                "double_click" => ("left", 2),
                "triple_click" => ("left", 3),
                _ => ("left", 1),
            };
            with_mods(&|| imp::click(btn, n))?;
            format!("{}{}{}.", a.action.replace('_', " "), fmt(a.coordinate), mod_note)
        }
        "left_click_drag" => {
            let (ex, ey) = point(a.coordinate, "left_click_drag")?;
            let (sx, sy) = match a.start_coordinate {
                Some(_) => point(a.start_coordinate, "left_click_drag")?,
                None => imp::cursor(),
            };
            imp::move_to(sx, sy)?;
            sleep(Duration::from_millis(50));
            with_mods(&|| {
                imp::button("left", true)?;
                let steps = 20;
                for i in 1..=steps {
                    sleep(Duration::from_millis(15));
                    imp::move_to(sx + (ex - sx) * i / steps, sy + (ey - sy) * i / steps)?;
                }
                sleep(Duration::from_millis(50));
                imp::button("left", false)
            })?;
            format!("Dragged{} to ({}, {}).", a.start_coordinate.map(|[x, y]| format!(" from ({}, {})", x.round(), y.round())).unwrap_or_default(), a.coordinate.unwrap()[0].round(), a.coordinate.unwrap()[1].round())
        }
        "left_mouse_down" | "left_mouse_up" => {
            if a.coordinate.is_some() {
                let (x, y) = point(a.coordinate, &a.action)?;
                imp::move_to(x, y)?;
            }
            imp::button("left", a.action == "left_mouse_down")?;
            format!("{}{}.", a.action.replace('_', " "), fmt(a.coordinate))
        }
        "scroll" => {
            if a.coordinate.is_some() {
                let (x, y) = point(a.coordinate, "scroll")?;
                imp::move_to(x, y)?;
                sleep(Duration::from_millis(30));
            }
            let n = a.scroll_amount.unwrap_or(3).clamp(1, 50);
            let dir = a.scroll_direction.as_deref().unwrap_or("down");
            let (dx, dy) = match dir {
                "up" => (0, n),
                "down" => (0, -n),
                "left" => (-n, 0),
                "right" => (n, 0),
                other => return Err(format!("scroll_direction must be up, down, left or right (got \"{other}\")")),
            };
            with_mods(&|| imp::wheel(dx, dy))?;
            format!("Scrolled {dir} {n}{}{}.", fmt(a.coordinate), mod_note)
        }
        "type" => {
            let t = a.text.as_deref().ok_or("type requires \"text\"")?;
            imp::type_text(t)?;
            format!("Typed {} character(s).", t.chars().count())
        }
        "key" => {
            let t = a.text.as_deref().map(str::trim).filter(|t| !t.is_empty()).ok_or("key requires \"text\", e.g. \"ctrl+s\" or \"Return\"")?;
            // space-separated sequence of combos: "ctrl+a Delete"
            let combos: Vec<Vec<u16>> = t.split_whitespace().map(parse_combo).collect::<Result<_, _>>()?;
            for (i, c) in combos.iter().enumerate() {
                if i > 0 {
                    sleep(Duration::from_millis(40));
                }
                imp::keys_down(c)?;
                sleep(Duration::from_millis(20));
                imp::keys_up(c)?;
            }
            format!("Pressed {t}.")
        }
        "hold_key" => {
            let t = a.text.as_deref().ok_or("hold_key requires \"text\"")?;
            let c = parse_combo(t)?;
            let secs = a.duration.unwrap_or(1.0).clamp(0.05, 10.0);
            imp::keys_down(&c)?;
            sleep(Duration::from_secs_f64(secs));
            imp::keys_up(&c)?;
            format!("Held {t} for {secs}s.")
        }
        "wait" => {
            let secs = a.duration.unwrap_or(1.0).clamp(0.0, 30.0);
            sleep(Duration::from_secs_f64(secs));
            format!("Waited {secs}s.")
        }
        "cursor_position" => {
            return Ok(json!({ "message": match f.from_screen(imp::cursor().0, imp::cursor().1) {
                Some((x, y)) => format!("The mouse is at ({x}, {y})."),
                None => "The mouse is on another display.".to_string(),
            }, "cursor": cursor_in(&f) }));
        }
        other => return Err(format!("unknown action \"{other}\"")),
    };
    Ok(json!({ "message": msg, "cursor": cursor_in(&f) }))
}

#[tauri::command]
pub async fn computer_action(args: ActionArgs) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || action_sync(args)).await.map_err(|e| e.to_string())?
}
