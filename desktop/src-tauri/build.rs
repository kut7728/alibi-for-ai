use std::path::PathBuf;

fn read_expected_cli_version() -> String {
    let manifest_dir = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR must be set"),
    );
    let pkg_path = manifest_dir
        .join("..")
        .join("..")
        .join("package.json");
    println!("cargo:rerun-if-changed={}", pkg_path.display());

    let raw = std::fs::read_to_string(&pkg_path).unwrap_or_else(|err| {
        panic!(
            "failed to read root package.json at {}: {err}",
            pkg_path.display()
        )
    });
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("\"version\"") {
            let Some(after_colon) = rest.trim_start().strip_prefix(':') else {
                continue;
            };
            let after_quote = after_colon
                .trim_start()
                .strip_prefix('"')
                .expect("package.json version must be a JSON string");
            let version = after_quote
                .split('"')
                .next()
                .expect("unterminated version string in package.json")
                .trim();
            let mut parts = version.split('.');
            let valid = matches!(
                (parts.next(), parts.next(), parts.next(), parts.next()),
                (Some(a), Some(b), Some(c), None)
                    if !a.is_empty()
                        && !b.is_empty()
                        && !c.is_empty()
                        && a.bytes().all(|ch| ch.is_ascii_digit())
                        && b.bytes().all(|ch| ch.is_ascii_digit())
                        && c.bytes().all(|ch| ch.is_ascii_digit())
            );
            assert!(
                valid,
                "package.json version must be MAJOR.MINOR.PATCH, got '{version}'"
            );
            return version.to_owned();
        }
    }
    panic!(
        "could not find \"version\" field in {}",
        pkg_path.display()
    );
}

fn main() {
    let expected_cli_version = read_expected_cli_version();
    println!("cargo:rustc-env=ALIBAI_EXPECTED_CLI_VERSION={expected_cli_version}");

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
