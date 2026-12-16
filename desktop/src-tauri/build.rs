fn main() {
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_autostart_enabled",
            "set_autostart_enabled",
            "get_desktop_state",
            "set_onboarding_state",
            "set_desktop_language",
            "set_runs_table_columns",
            "get_cli_status",
            "install_cli_command",
            "repair_cli_command",
            "uninstall_cli_command",
            "get_cli_updater_status",
            "check_for_cli_updates",
            "install_available_cli_update",
            "run_desktop_cleanup_command",
            "get_updater_status",
            "check_for_updates",
            "install_available_update",
            "set_auto_check_updates",
            "get_reduce_transparency",
            "print_report_html",
            "register_html_export",
            "reveal_in_finder",
            "get_startup_state",
            "mark_startup_shell_ready",
            "retry_sidecar_startup",
            "quit_desktop_app",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
