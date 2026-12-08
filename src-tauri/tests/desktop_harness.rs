//! Compiles the self-contained `desktop` module tree outside the lib (wave 1-2 harness, SPEC §0.1 rule 5)
//! and runs its pure-logic tests (`src/desktop/tests.rs`): artifact LRU and URL parsing, the CSP header,
//! accelerator validation and the close decision.
//!
//! cargo test --manifest-path src-tauri/Cargo.toml --test desktop_harness

// Commands and P99-facing entry points are not called from the harness itself.
#[allow(dead_code, unused_imports)]
#[path = "../src/desktop/mod.rs"]
mod desktop;

/// Type-checks the exact wiring P99 adds to `lib.rs` (§3.7). Never called, so nothing here is code-generated
/// or linked into the test executable (no runtime, no comctl32 v6 imports).
#[allow(dead_code)]
fn p99_wiring(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .plugin(tauri_plugin_single_instance::init(desktop::on_second_instance))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .register_asynchronous_uri_scheme_protocol("rcart", desktop::artifact_protocol)
        .setup(|app| {
            desktop::setup(app)?;
            Ok(())
        })
        .on_window_event(desktop::on_window_event)
        .invoke_handler(tauri::generate_handler![
            desktop::desktop_notify,
            desktop::desktop_set_attention,
            desktop::desktop_set_close_to_tray,
            desktop::desktop_quit,
            desktop::desktop_set_tray_state,
            desktop::backup_write,
            desktop::desktop_set_quick_hotkey,
            desktop::desktop_show_main,
            desktop::desktop_toggle_quick,
            desktop::desktop_set_autostart,
            desktop::desktop_check_update,
            desktop::desktop_install_update,
            desktop::app_info,
            desktop::open_data_dir,
            desktop::desktop_write_temp,
            desktop::artifact_put,
            desktop::artifact_drop,
        ])
}
