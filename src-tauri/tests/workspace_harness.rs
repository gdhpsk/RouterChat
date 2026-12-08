//! Compiles and tests the self-contained `workspace` module tree before it is wired into lib.rs.
//! Run: `cargo test --manifest-path src-tauri/Cargo.toml --test workspace_harness`

// The harness only exercises part of the module's public surface (the commands are registered by lib.rs).
#![allow(dead_code)]

#[path = "../src/workspace/mod.rs"]
mod workspace;
