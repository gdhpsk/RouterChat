//! Compiles the self-contained `remote` module tree outside the lib (wave 1-2 harness, spec §0.1 rule 5)
//! and runs its unit and integration tests (`src/remote/tests.rs`).
//!
//! cargo test --manifest-path src-tauri/Cargo.toml --test remote_harness

#[allow(dead_code, unused_imports)]
#[path = "../src/remote/mod.rs"]
mod remote;
