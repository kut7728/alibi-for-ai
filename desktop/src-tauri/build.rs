fn main() {
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_autostart_enabled",
            "set_autostart_enabled",
            "print_report_html",
            "reveal_in_finder",
            "get_startup_state",
            "mark_startup_shell_ready",
            "retry_sidecar_startup",
            "quit_desktop_app",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
