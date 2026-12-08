//! Network helpers: interface listing and classification, QR SVG rendering, keep-awake.

use std::net::IpAddr;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;

use super::{IfaceKind, NetIface};

fn is_link_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80,
    }
}

/// 100.64.0.0/10 (CGNAT, used by Tailscale and other overlays).
fn is_cgnat(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            o[0] == 100 && (o[1] & 0xc0) == 64
        }
        IpAddr::V6(_) => false,
    }
}

/// fd7a:115c:a1e0::/48 (Tailscale IPv6).
fn is_tailscale_v6(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V6(v6) => {
            let s = v6.segments();
            s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
        }
        IpAddr::V4(_) => false,
    }
}

/// loopback → Loopback; Tailscale name or 100.64/10 or fd7a:115c:a1e0::/48 → Tailscale;
/// vEthernet / WSL / Hyper-V / VirtualBox / VMware / Docker → Virtual; else Lan.
pub fn classify(name: &str, ip: IpAddr) -> IfaceKind {
    if ip.is_loopback() {
        return IfaceKind::Loopback;
    }
    let lname = name.to_ascii_lowercase();
    if lname.contains("tailscale") || is_cgnat(ip) || is_tailscale_v6(ip) {
        return IfaceKind::Tailscale;
    }
    let virt = ["vethernet", "wsl", "hyper-v", "virtualbox", "vmware", "docker", "vboxnet", "virbr", "veth"];
    if virt.iter().any(|v| lname.contains(v)) {
        return IfaceKind::Virtual;
    }
    IfaceKind::Lan
}

fn kind_rank(k: IfaceKind) -> u8 {
    match k {
        IfaceKind::Lan => 0,
        IfaceKind::Tailscale => 1,
        IfaceKind::Virtual => 2,
        IfaceKind::Loopback => 3,
    }
}

/// Pure ordering/filtering step of [`interfaces`] (testable without the OS).
pub fn order_interfaces(raw: Vec<(String, IpAddr)>) -> Vec<NetIface> {
    let mut v: Vec<NetIface> = raw
        .into_iter()
        .filter(|(_, ip)| !is_link_local(*ip) && !ip.is_unspecified())
        .map(|(name, ip)| NetIface { kind: classify(&name, ip), name, ip: ip.to_string() })
        .collect();
    v.sort_by(|a, b| {
        let av6 = a.ip.contains(':');
        let bv6 = b.ip.contains(':');
        av6.cmp(&bv6).then(kind_rank(a.kind).cmp(&kind_rank(b.kind))).then(pref_name(&a.name).cmp(&pref_name(&b.name)))
    });
    v.dedup_by(|a, b| a.ip == b.ip);
    v
}

fn pref_name(name: &str) -> u8 {
    let l = name.to_ascii_lowercase();
    if l.starts_with("wi-fi") || l.starts_with("wifi") || l.starts_with("wlan") {
        0
    } else if l.starts_with("ethernet") || l.starts_with("eth") || l.starts_with("en") {
        1
    } else {
        2
    }
}

/// Current interfaces: IPv4 first, then by kind (LAN, Tailscale, virtual, loopback); link-local dropped.
/// Blocking OS call: use from `spawn_blocking`.
pub fn interfaces() -> Vec<NetIface> {
    let raw = match if_addrs::get_if_addrs() {
        Ok(list) => list.into_iter().filter(|i| i.is_oper_up() || i.is_loopback()).map(|i| (i.name.clone(), i.ip())).collect(),
        Err(_) => Vec::new(),
    };
    let mut v = order_interfaces(raw);
    if !v.iter().any(|i| i.ip == "127.0.0.1") {
        v.push(NetIface { name: "Loopback".into(), ip: "127.0.0.1".into(), kind: IfaceKind::Loopback });
    }
    v
}

/// First LAN IPv4 (preferring Wi-Fi / Ethernet names) plus 127.0.0.1.
pub fn default_bind_from(list: &[NetIface]) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(lan) = list.iter().find(|i| matches!(i.kind, IfaceKind::Lan) && !i.ip.contains(':')) {
        out.push(lan.ip.clone());
    }
    out.push("127.0.0.1".to_string());
    out
}

pub fn default_bind() -> Vec<String> {
    default_bind_from(&interfaces())
}

/// QR code as SVG: EC level M, quiet zone, at least 240×240, dark #111 on light #fff (always light for scanners).
pub fn qr_svg(url: &str) -> String {
    use qrcode::render::svg;
    use qrcode::{EcLevel, QrCode};
    match QrCode::with_error_correction_level(url.as_bytes(), EcLevel::M) {
        Ok(code) => code
            .render::<svg::Color<'_>>()
            .min_dimensions(240, 240)
            .quiet_zone(true)
            .dark_color(svg::Color("#111111"))
            .light_color(svg::Color("#ffffff"))
            .build(),
        Err(_) => String::new(),
    }
}

/// Holds `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` on a dedicated thread.
/// The request is tied to that thread; stopping wakes it, it clears the request and exits.
pub struct KeepAwake {
    stop: Arc<(Mutex<bool>, Condvar)>,
    thread: Option<JoinHandle<()>>,
}

impl KeepAwake {
    pub fn start() -> Self {
        let stop = Arc::new((Mutex::new(false), Condvar::new()));
        let s2 = stop.clone();
        let thread = std::thread::Builder::new()
            .name("remote-keep-awake".into())
            .spawn(move || {
                set_awake(true);
                let (lock, cv) = &*s2;
                let mut stopped = lock.lock().unwrap();
                while !*stopped {
                    stopped = cv.wait(stopped).unwrap();
                }
                set_awake(false);
            })
            .ok();
        Self { stop, thread }
    }

    pub fn stop(mut self) {
        self.signal();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }

    fn signal(&self) {
        let (lock, cv) = &*self.stop;
        *lock.lock().unwrap() = true;
        cv.notify_all();
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        self.signal();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[cfg(windows)]
fn set_awake(on: bool) {
    use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
    unsafe {
        if on {
            SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED);
        } else {
            SetThreadExecutionState(ES_CONTINUOUS);
        }
    }
}

#[cfg(not(windows))]
fn set_awake(_on: bool) {}
