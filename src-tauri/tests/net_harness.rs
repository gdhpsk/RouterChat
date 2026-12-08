//! Compiles `src/net` as a standalone module tree and runs its tests (SPEC §0.1 rule 5).
//! P99 wires the module into `lib.rs`; until then this harness is its only build.
//!
//! Run: `cargo test --manifest-path src-tauri/Cargo.toml --test net_harness`

// Commands and P99-facing helpers are not called from the harness itself.
#![allow(dead_code)]

#[path = "../src/net/mod.rs"]
mod net;
