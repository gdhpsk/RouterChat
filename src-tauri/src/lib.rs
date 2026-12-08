mod computer;
pub mod desktop;
mod docs;
mod mcp;
pub mod net;
mod procs;
pub mod remote;
mod tools;
pub mod workspace;

#[cfg(test)]
mod tests;

use tauri::{Manager, RunEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(desktop::on_second_instance));

    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_denylist(&[desktop::quick::QUICK_LABEL])
                .build(),
        );

    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());

    let app = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .register_asynchronous_uri_scheme_protocol("rcart", desktop::artifact_protocol)
        .invoke_handler(tauri::generate_handler![
            // tools (21)
            tools::resolve_path,
            tools::env_info,
            tools::list_dir_entries,
            tools::list_files_json,
            tools::file_index_invalidate,
            tools::paths_exist,
            tools::list_directory,
            tools::read_file,
            tools::view_image,
            tools::file_info,
            tools::find_files,
            tools::search_text,
            tools::write_file,
            tools::edit_file,
            tools::delete_path,
            tools::move_path,
            tools::make_directory,
            tools::undo_write,
            tools::restore_backup,
            tools::undo_move,
            tools::project_instructions,
            // procs (7)
            procs::run_command,
            procs::run_command_stream,
            procs::list_shells,
            procs::command_output,
            procs::kill_command,
            procs::list_processes,
            procs::fetch_url,
            // mcp (6)
            mcp::mcp_connect,
            mcp::mcp_list_tools,
            mcp::mcp_call,
            mcp::mcp_disconnect,
            mcp::mcp_status,
            mcp::mcp_logs,
            // computer (3)
            computer::computer_info,
            computer::computer_screenshot,
            computer::computer_action,
            // net + secrets (8)
            net::net_stream,
            net::net_fetch,
            net::net_cancel,
            net::net_probe,
            net::secrets::secret_set,
            net::secrets::secret_delete,
            net::secrets::secret_status,
            net::secrets::secret_rebind,
            // workspace (19)
            workspace::preflight_paths,
            workspace::preview::file_preview,
            workspace::git::git_status,
            workspace::git::git_diff,
            workspace::git::git_stage,
            workspace::git::git_unstage,
            workspace::git::git_discard,
            workspace::git::git_restore_discarded,
            workspace::git::git_commit,
            workspace::git::git_log,
            workspace::git::git_show,
            workspace::git_worktree_list,
            workspace::git_worktree_add,
            workspace::git_worktree_remove,
            workspace::pty::pty_open,
            workspace::pty::pty_write,
            workspace::pty::pty_resize,
            workspace::pty::pty_kill,
            workspace::pty::pty_list,
            // remote (17)
            remote::remote_start,
            remote::remote_stop,
            remote::remote_status,
            remote::remote_update_config,
            remote::remote_interfaces,
            remote::remote_open_pairing,
            remote::remote_close_pairing,
            remote::remote_confirm_device,
            remote::remote_confirm_reconnect,
            remote::remote_devices,
            remote::remote_set_device,
            remote::remote_revoke,
            remote::remote_revoke_all,
            remote::remote_audit,
            remote::remote_bridge_ready,
            remote::remote_reply,
            remote::remote_emit,
            // desktop (17)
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
        .setup(|app| {
            desktop::setup(app)?;
            remote::init(app.handle());
            net::secrets::init(app.path().app_config_dir()?);
            workspace::init(app.path().app_data_dir()?);
            Ok(())
        })
        .on_window_event(desktop::on_window_event)
        .build(tauri::generate_context!())
        .expect("error while building RouterChat");

    app.run(|_, event| {
        if let RunEvent::Exit = event {
            procs::shutdown();
            mcp::shutdown();
            remote::shutdown_blocking();
            workspace::shutdown();
        }
    });
}
