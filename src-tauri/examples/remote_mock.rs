//! Headless remote server with fake data: serves the real phone web client without Tauri.
//!
//!   cargo run --manifest-path src-tauri/Cargo.toml --example remote_mock -- --port 47999 --no-confirm
//!
//! Options:
//!   --port N                 port (default 47999; 0 = any free port)
//!   --bind IP                address to listen on (repeatable; default: this PC's LAN address + 127.0.0.1)
//!   --no-confirm             pair without a desktop confirmation (otherwise requests are auto-approved after 2 s)
//!   --read-only              pair devices as view-only
//!   --allow-always           allow "Always allow" from the phone
//!   --allow-escalation       allow Full access / computer use from the phone
//!   --print-secret-file P    write the pairing URL (first line) and code (second line) to P
//!   --minimal                minimal data set instead of the demo chats
//!
//! The pairing ticket is re-opened every time a device pairs, so several devices can join. Stop with Ctrl+C.

#[allow(dead_code, unused_imports)]
#[path = "../src/remote/mod.rs"]
mod remote;

use std::time::Duration;

use remote::testing::{serve_mock, MockOptions};

fn usage() -> ! {
    eprintln!("usage: remote_mock [--port N] [--bind IP]... [--no-confirm] [--read-only] [--allow-always] [--allow-escalation] [--print-secret-file PATH] [--minimal]");
    std::process::exit(2);
}

#[tokio::main]
async fn main() {
    let mut port: u16 = 47999;
    let mut bind: Vec<String> = Vec::new();
    let mut opts = MockOptions { demo: true, reopen_pairing: true, ..MockOptions::default() };
    let mut secret_file: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--port" => port = args.next().and_then(|v| v.parse().ok()).unwrap_or_else(|| usage()),
            "--bind" => bind.push(args.next().unwrap_or_else(|| usage())),
            "--no-confirm" => opts.config.require_confirm = false,
            "--read-only" => opts.read_only_pairing = true,
            "--allow-always" => opts.config.allow_always = true,
            "--allow-escalation" => opts.config.allow_escalation = true,
            "--print-secret-file" => secret_file = Some(args.next().unwrap_or_else(|| usage())),
            "--minimal" => opts.demo = false,
            "-h" | "--help" => usage(),
            other => {
                eprintln!("unknown option {other}");
                usage();
            }
        }
    }
    opts.config.bind = if bind.is_empty() { remote::netif::default_bind() } else { bind };
    let server = match serve_mock(port, opts.clone()).await {
        Ok(s) => s,
        Err(e) => {
            eprintln!("remote_mock: {e}");
            std::process::exit(1);
        }
    };
    println!("RouterChat remote mock listening on:");
    for a in &server.addrs {
        println!("  http://{a}/");
    }
    let announce = |p: &remote::Pairing| {
        println!("\nPair: {}\nCode: {}  (open {}/ and type it)", p.url, p.code, server.url_base);
        if let Some(f) = &secret_file {
            let _ = std::fs::write(f, format!("{}\n{}\n", p.url, p.code));
        }
    };
    if let Some(p) = &server.pairing {
        announce(p);
    }
    println!("Ctrl+C to stop.");

    let hub = server.hub.clone();
    let require_confirm = opts.config.require_confirm;
    let base = server.url_base.clone();
    let read_only = opts.read_only_pairing;
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        // auto-approve pending devices after a short pause (simulates the desktop dialog)
        if require_confirm {
            let pend: Vec<String> = hub.pending.lock().unwrap().iter().filter(|(_, p)| p.decision.is_none()).map(|(k, _)| k.clone()).collect();
            for id in pend {
                tokio::time::sleep(Duration::from_secs(2)).await;
                match hub.confirm(&id, true, false) {
                    Ok(()) => println!("Approved pending device {id}"),
                    Err(e) => println!("Could not approve {id}: {e}"),
                }
            }
        }
        if hub.pairing_open_until().is_none() {
            match hub.open_pairing(&base, Some(3600), read_only) {
                Ok(p) => announce(&p),
                Err(e) => eprintln!("could not re-open pairing: {e}"),
            }
        }
    }
}
