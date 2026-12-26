use crate::cli_install::{inspect_current_cli_status, CliStatusKind};
use crate::lifecycle;
use crate::{autostart_is_enabled, open_settings_tab, request_app_quit, set_autostart_state};
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

pub const TRAY_ID: &str = "alibai-tray";
pub const MAX_RECENT_CASES: usize = 8;

pub const MENU_RECENT_HEADER: &str = "recent-header";
pub const MENU_RECENT_EMPTY: &str = "recent-empty";
pub const MENU_RECENT_PREFIX: &str = "recent-case:";
pub const MENU_OPEN_ALIBAI: &str = "open-alibai";
pub const MENU_OPEN_DASHBOARD: &str = "open-dashboard";
pub const MENU_OPEN_CASES: &str = "open-cases";
pub const MENU_SETTINGS: &str = "open-settings";
pub const MENU_LAUNCH_AT_LOGIN: &str = "launch-at-login";
pub const MENU_INSTALL_CLI: &str = "install-cli";
pub const MENU_CHECK_FOR_UPDATES: &str = "check-for-updates";
pub const MENU_QUIT_ALIBAI: &str = "quit-alibai";

const MAX_TITLE_CHARS_WITH_PROJECT: usize = 40;
const MAX_TITLE_CHARS_WITHOUT_PROJECT: usize = 56;
const MAX_PROJECT_CHARS: usize = 20;

#[cfg(target_os = "macos")]
const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/tray-icon.png");
#[cfg(not(target_os = "macos"))]
const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/32x32.png");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Fail,
    Info,
    InProgress,
}

impl Verdict {
    pub fn badge(self) -> &'static str {
        match self {
            Self::Pass => "✓",
            Self::Fail => "✕",
            Self::Info => "ℹ",
            Self::InProgress => "…",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecentCase {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub verdict: Verdict,
    pub project_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayMenuSnapshot {
    pub cases: Vec<RecentCase>,
    pub launch_at_login: bool,
    pub cli_status: CliStatusKind,
    pub cli_in_path: bool,
    pub cli_uses_default_user_bin: bool,
}

fn cli_menu_label(
    status: CliStatusKind,
    in_path: bool,
    uses_default_user_bin: bool,
) -> &'static str {
    match status {
        CliStatusKind::InstalledBundled | CliStatusKind::InstalledStandalone => {
            #[cfg(target_os = "linux")]
            if !in_path {
                return if uses_default_user_bin {
                    "CLI: Installed (Re-login needed)"
                } else {
                    "CLI: Installed (Add to PATH)"
                };
            }
            let _ = (in_path, uses_default_user_bin);
            "CLI: Connected"
        }
        CliStatusKind::BrokenSymlink => "Repair 'alibai' Command...",
        CliStatusKind::ExistingNpm => "CLI: Using npm (Switch in Settings...)",
        CliStatusKind::ExistingOther => "CLI: Custom Binary (Settings...)",
        CliStatusKind::NotInstalled | CliStatusKind::SidecarMissing => {
            "Install 'alibai' Command..."
        }
    }
}

#[derive(Default)]
pub struct TrayMenuState(pub Mutex<Option<TrayMenuSnapshot>>);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredRunMeta {
    format_version: u32,
    id: String,
    title: String,
    created_at: String,
    #[serde(default)]
    verdict: Option<String>,
    #[serde(default)]
    project: Option<StoredProjectMeta>,
}

#[derive(Debug, Deserialize)]
struct StoredProjectMeta {
    name: String,
}

pub fn is_valid_run_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &byte) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if byte != b'-' {
                return false;
            }
        } else if !matches!(byte, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    true
}

pub fn recent_case_menu_id(run_id: &str) -> String {
    format!("{MENU_RECENT_PREFIX}{run_id}")
}

pub fn parse_recent_case_menu_id(menu_id: &str) -> Option<&str> {
    let run_id = menu_id.strip_prefix(MENU_RECENT_PREFIX)?;
    if is_valid_run_id(run_id) {
        Some(run_id)
    } else {
        None
    }
}

pub fn resolve_runs_dir() -> Option<PathBuf> {
    let alibai_data_dir = std::env::var("ALIBAI_DATA_DIR").ok();
    let xdg_data_home = std::env::var("XDG_DATA_HOME").ok();
    let local_app_data = std::env::var("LOCALAPPDATA").ok();
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    resolve_runs_dir_from(
        alibai_data_dir.as_deref(),
        xdg_data_home.as_deref(),
        local_app_data.as_deref(),
        home.as_deref(),
        cfg!(windows),
    )
}

pub fn resolve_runs_dir_from(
    alibai_data_dir: Option<&str>,
    xdg_data_home: Option<&str>,
    local_app_data: Option<&str>,
    home: Option<&Path>,
    is_windows: bool,
) -> Option<PathBuf> {
    if let Some(raw) = alibai_data_dir {
        let trimmed = raw.trim();
        let path = Path::new(trimmed);
        if trimmed.is_empty() || !path.is_absolute() {
            return None;
        }
        return Some(path.join("runs"));
    }

    if is_windows {
        let base = local_app_data
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .or_else(|| home.map(|dir| dir.join("AppData").join("Local")))?;
        return Some(base.join("alibai").join("runs"));
    }

    let base = xdg_data_home
        .map(str::trim)
        .filter(|value| !value.is_empty() && Path::new(value).is_absolute())
        .map(PathBuf::from)
        .or_else(|| home.map(|dir| dir.join(".local").join("share")))?;

    Some(base.join("alibai").join("runs"))
}

pub fn scan_recent_cases(runs_dir: &Path, limit: usize) -> Vec<RecentCase> {
    if limit == 0 {
        return Vec::new();
    }
    let entries = match fs::read_dir(runs_dir) {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };

    let mut cases = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let Some(dir_name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !is_valid_run_id(&dir_name) {
            continue;
        }
        let run_path = entry.path().join("run.json");
        if let Some(case) = read_recent_case(&run_path, &dir_name) {
            cases.push(case);
        }
    }

    cases.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    cases.truncate(limit);
    cases
}

fn read_recent_case(run_path: &Path, expected_id: &str) -> Option<RecentCase> {
    let raw = fs::read_to_string(run_path).ok()?;
    let meta: StoredRunMeta = serde_json::from_str(&raw).ok()?;
    if meta.id != expected_id {
        return None;
    }
    let title = normalize_single_line(&meta.title);
    let created_at = meta.created_at.trim();
    if title.is_empty() || created_at.is_empty() {
        return None;
    }

    let project_name = match meta.format_version {
        1 => None,
        2 => {
            let name = normalize_single_line(&meta.project?.name);
            if name.is_empty() {
                return None;
            }
            Some(name)
        }
        _ => return None,
    };

    let verdict = match meta.verdict.as_deref() {
        Some("pass") => Verdict::Pass,
        Some("fail") => Verdict::Fail,
        Some("info") => Verdict::Info,
        None => Verdict::InProgress,
        Some(_) => return None,
    };

    Some(RecentCase {
        id: meta.id,
        title,
        created_at: created_at.to_owned(),
        verdict,
        project_name,
    })
}

pub(crate) fn normalize_single_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    let normalized = normalize_single_line(text);
    if max_chars == 0 {
        return String::new();
    }
    let count = normalized.chars().count();
    if count <= max_chars {
        return normalized;
    }
    if max_chars == 1 {
        return "…".to_owned();
    }
    let prefix: String = normalized.chars().take(max_chars - 1).collect();
    format!("{}…", prefix.trim_end())
}

pub fn format_recent_case_label(case: &RecentCase) -> String {
    let badge = case.verdict.badge();
    match case.project_name.as_deref() {
        Some(project) if !project.trim().is_empty() => format!(
            "{badge} {} — {}",
            truncate_chars(&case.title, MAX_TITLE_CHARS_WITH_PROJECT),
            truncate_chars(project, MAX_PROJECT_CHARS),
        ),
        _ => format!(
            "{badge} {}",
            truncate_chars(&case.title, MAX_TITLE_CHARS_WITHOUT_PROJECT)
        ),
    }
}

pub fn load_recent_cases() -> Vec<RecentCase> {
    resolve_runs_dir()
        .map(|dir| scan_recent_cases(&dir, MAX_RECENT_CASES))
        .unwrap_or_default()
}

fn build_menu<R: Runtime>(
    app: &AppHandle<R>,
    snapshot: &TrayMenuSnapshot,
) -> tauri::Result<Menu<R>> {
    let mut builder = MenuBuilder::new(app);

    let header = MenuItemBuilder::with_id(MENU_RECENT_HEADER, "Recent Cases")
        .enabled(false)
        .build(app)?;
    builder = builder.item(&header);

    if snapshot.cases.is_empty() {
        let empty = MenuItemBuilder::with_id(MENU_RECENT_EMPTY, "No recent cases")
            .enabled(false)
            .build(app)?;
        builder = builder.item(&empty);
    } else {
        for case in &snapshot.cases {
            let item = MenuItemBuilder::with_id(
                recent_case_menu_id(&case.id),
                format_recent_case_label(case),
            )
            .build(app)?;
            builder = builder.item(&item);
        }
    }

    let open_dashboard_item =
        MenuItemBuilder::with_id(MENU_OPEN_DASHBOARD, "Open Dashboard").build(app)?;
    let open_cases_item =
        MenuItemBuilder::with_id(MENU_OPEN_CASES, "Open Case History").build(app)?;
    let open_item = MenuItemBuilder::with_id(MENU_OPEN_ALIBAI, "Open Alibai").build(app)?;
    let settings_item = MenuItemBuilder::with_id(MENU_SETTINGS, "Settings...").build(app)?;
    let autostart_item = CheckMenuItemBuilder::with_id(MENU_LAUNCH_AT_LOGIN, "Launch at Login")
        .checked(snapshot.launch_at_login)
        .build(app)?;
    let install_cli_item = MenuItemBuilder::with_id(
        MENU_INSTALL_CLI,
        cli_menu_label(
            snapshot.cli_status,
            snapshot.cli_in_path,
            snapshot.cli_uses_default_user_bin,
        ),
    )
            .build(app)?;
    let check_updates_item =
        MenuItemBuilder::with_id(MENU_CHECK_FOR_UPDATES, "Check for Updates...").build(app)?;
    let quit_item = MenuItemBuilder::with_id(MENU_QUIT_ALIBAI, "Quit Alibai").build(app)?;

    builder
        .separator()
        .item(&open_dashboard_item)
        .item(&open_cases_item)
        .item(&open_item)
        .item(&settings_item)
        .item(&autostart_item)
        .item(&install_cli_item)
        .item(&check_updates_item)
        .separator()
        .item(&quit_item)
        .build()
}

pub fn build_tray<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let cli = inspect_current_cli_status(false);
    let snapshot = TrayMenuSnapshot {
        cases: load_recent_cases(),
        launch_at_login: autostart_is_enabled(app),
        cli_status: cli.status,
        cli_in_path: cli.in_path,
        cli_uses_default_user_bin: cli.uses_default_user_bin,
    };
    let menu = build_menu(app, &snapshot)?;

    if let Ok(mut guard) = app.state::<TrayMenuState>().0.lock() {
        *guard = Some(snapshot);
    }

    let icon = Image::from_bytes(TRAY_ICON_PNG)?;

    let builder = TrayIconBuilder::with_id(TRAY_ID);
    #[cfg(target_os = "macos")]
    let builder = builder.icon_templated(icon);
    #[cfg(not(target_os = "macos"))]
    let builder = builder.icon(icon);

    builder
        .tooltip("Alibai")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Enter { .. }
            | TrayIconEvent::Click {
                button_state: MouseButtonState::Down,
                ..
            } => {
                let _ = refresh_recent_cases(tray.app_handle());
            }
            _ => {}
        })
        .on_menu_event(|app, event| {
            handle_menu_event(app, event.id().as_ref());
        })
        .build(app)?;

    Ok(())
}

/// Refreshes the menubar tray's Recent Cases section and Launch at Login state.
/// Shared helper intended to be called by tray interactions, autostart toggles,
/// and PR C's filesystem watcher.
pub fn refresh_recent_cases<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    refresh_tray_menu(app, None)
}

pub fn refresh_tray_with_autostart<R: Runtime>(
    app: &AppHandle<R>,
    launch_at_login: bool,
) -> tauri::Result<()> {
    refresh_tray_menu(app, Some(launch_at_login))
}

fn refresh_tray_menu<R: Runtime>(
    app: &AppHandle<R>,
    autostart_override: Option<bool>,
) -> tauri::Result<()> {
    let cli = inspect_current_cli_status(false);
    let snapshot = TrayMenuSnapshot {
        cases: load_recent_cases(),
        launch_at_login: autostart_override.unwrap_or_else(|| autostart_is_enabled(app)),
        cli_status: cli.status,
        cli_in_path: cli.in_path,
        cli_uses_default_user_bin: cli.uses_default_user_bin,
    };

    if let Ok(guard) = app.state::<TrayMenuState>().0.lock() {
        if guard.as_ref() == Some(&snapshot) {
            return Ok(());
        }
    }

    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return Ok(());
    };

    let menu = build_menu(app, &snapshot)?;
    tray.set_menu(Some(menu))?;

    if let Ok(mut guard) = app.state::<TrayMenuState>().0.lock() {
        *guard = Some(snapshot);
    }

    Ok(())
}

fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, menu_id: &str) {
    if menu_id == MENU_OPEN_DASHBOARD {
        lifecycle::open_dashboard_in_window(app, None, None);
        return;
    }

    if menu_id == MENU_OPEN_CASES {
        lifecycle::open_cases_in_window(app);
        return;
    }

    if menu_id == MENU_OPEN_ALIBAI {
        lifecycle::show_and_focus_main_window(app);
        return;
    }

    if menu_id == MENU_SETTINGS {
        open_settings_tab(app, "general", false);
        return;
    }

    if menu_id == MENU_LAUNCH_AT_LOGIN {
        let next = !autostart_is_enabled(app);
        match set_autostart_state(app, next) {
            Ok(_) => {}
            Err(err) => {
                eprintln!("[alibai-desktop] failed to toggle launch at login: {err}");
                let _ = refresh_recent_cases(app);
            }
        }
        return;
    }

    if menu_id == MENU_INSTALL_CLI {
        open_settings_tab(app, "cli", false);
        return;
    }

    if menu_id == MENU_CHECK_FOR_UPDATES {
        open_settings_tab(app, "updates", true);
        return;
    }

    if menu_id == MENU_QUIT_ALIBAI {
        request_app_quit(app);
        app.exit(0);
        return;
    }

    if let Some(run_id) = parse_recent_case_menu_id(menu_id) {
        lifecycle::open_run_in_window(app, run_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "alibai-tray-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_run_json(runs_dir: &Path, id: &str, content: &str) {
        let run_dir = runs_dir.join(id);
        fs::create_dir_all(&run_dir).unwrap();
        fs::write(run_dir.join("run.json"), content).unwrap();
    }

    #[test]
    fn resolves_central_runs_dir_precedence() {
        let (home_str, custom_data, xdg_dir, local_app_data) = if cfg!(windows) {
            (
                r"C:\Users\tester",
                r"C:\tmp\custom-data",
                r"C:\tmp\xdg",
                r"C:\Users\tester\AppData\Local",
            )
        } else {
            (
                "/Users/tester",
                "/tmp/custom-data",
                "/tmp/xdg",
                "/Users/tester/AppData/Local",
            )
        };
        let home = Path::new(home_str);
        let padded_custom = format!("  {custom_data}  ");

        assert_eq!(
            resolve_runs_dir_from(
                Some(&padded_custom),
                Some(xdg_dir),
                None,
                Some(home),
                false,
            ),
            Some(PathBuf::from(custom_data).join("runs"))
        );

        assert_eq!(
            resolve_runs_dir_from(Some("relative/path"), Some(xdg_dir), None, Some(home), false),
            None
        );

        assert_eq!(
            resolve_runs_dir_from(None, Some(xdg_dir), None, Some(home), false),
            Some(PathBuf::from(xdg_dir).join("alibai").join("runs"))
        );

        assert_eq!(
            resolve_runs_dir_from(None, Some("relative-xdg"), None, Some(home), false),
            Some(home.join(".local").join("share").join("alibai").join("runs"))
        );

        assert_eq!(
            resolve_runs_dir_from(None, None, None, Some(home), false),
            Some(home.join(".local").join("share").join("alibai").join("runs"))
        );

        assert_eq!(
            resolve_runs_dir_from(
                None,
                None,
                Some(local_app_data),
                Some(home),
                true,
            ),
            Some(PathBuf::from(local_app_data).join("alibai").join("runs"))
        );
    }

    #[test]
    fn scans_sorts_truncates_and_skips_invalid_runs() {
        let root = make_temp_dir("scan");
        let runs_dir = root.join("runs");
        fs::create_dir_all(&runs_dir).unwrap();

        // Missing directory returns empty.
        assert!(scan_recent_cases(&root.join("missing"), MAX_RECENT_CASES).is_empty());

        // Staging / non-UUID / invalid JSON / mismatched ID / bad formatVersion entries are skipped.
        fs::create_dir_all(runs_dir.join(".start-temp")).unwrap();
        fs::write(runs_dir.join("notes.txt"), "ignore me").unwrap();
        write_run_json(
            &runs_dir,
            "00000000-0000-4000-8000-000000000001",
            "{ not valid json",
        );
        write_run_json(
            &runs_dir,
            "00000000-0000-4000-8000-000000000002",
            r#"{"formatVersion":1,"id":"ffffffff-ffff-4fff-8fff-ffffffffffff","title":"Mismatch","createdAt":"2026-01-01T00:00:00.000Z"}"#,
        );
        write_run_json(
            &runs_dir,
            "00000000-0000-4000-8000-000000000003",
            r#"{"formatVersion":99,"id":"00000000-0000-4000-8000-000000000003","title":"Future","createdAt":"2026-01-01T00:00:00.000Z"}"#,
        );

        // Seed 10 valid runs (mix of v1, v2, verdicts, and in-progress).
        for idx in 1..=10u32 {
            let id = format!("11111111-1111-4111-8111-{idx:012}");
            let created_at = format!("2026-06-{idx:02}T10:00:00.000Z");
            let json = match idx {
                1 => format!(
                    r#"{{"formatVersion":1,"id":"{id}","title":"Legacy v1 run","createdAt":"{created_at}","verdict":"info"}}"#
                ),
                10 => format!(
                    r#"{{"formatVersion":2,"id":"{id}","title":"Active run","createdAt":"{created_at}","project":{{"name":"alibai-app","commonDir":"/tmp/a/.git","worktree":"/tmp/a"}}}}"#
                ),
                n if n % 2 == 0 => format!(
                    r#"{{"formatVersion":2,"id":"{id}","title":"Case #{n}","createdAt":"{created_at}","verdict":"pass","project":{{"name":"web-shop","commonDir":"/tmp/w/.git","worktree":"/tmp/w"}}}}"#
                ),
                n => format!(
                    r#"{{"formatVersion":2,"id":"{id}","title":"Case #{n}","createdAt":"{created_at}","verdict":"fail","project":{{"name":"mobile-kit","commonDir":"/tmp/m/.git","worktree":"/tmp/m"}}}}"#
                ),
            };
            write_run_json(&runs_dir, &id, &json);
        }

        let cases = scan_recent_cases(&runs_dir, MAX_RECENT_CASES);
        assert_eq!(cases.len(), MAX_RECENT_CASES);
        assert_eq!(cases[0].id, "11111111-1111-4111-8111-000000000010");
        assert_eq!(cases[0].verdict, Verdict::InProgress);
        assert_eq!(cases[0].project_name.as_deref(), Some("alibai-app"));
        assert_eq!(cases[1].id, "11111111-1111-4111-8111-000000000009");
        assert_eq!(cases[1].verdict, Verdict::Fail);
        assert_eq!(cases[7].id, "11111111-1111-4111-8111-000000000003");

        // Confirm v1 run is parsed cleanly when limit covers all 10.
        let all = scan_recent_cases(&runs_dir, 20);
        assert_eq!(all.len(), 10);
        let legacy = all.last().unwrap();
        assert_eq!(legacy.title, "Legacy v1 run");
        assert_eq!(legacy.verdict, Verdict::Info);
        assert_eq!(legacy.project_name, None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn formats_and_truncates_recent_case_labels_safely() {
        let v2_case = RecentCase {
            id: "11111111-1111-4111-8111-111111111111".into(),
            title: "장바구니 소수점 반올림 오류가 결제 단계에서 재현되지 않는지 전체 검증 시나리오 확인".into(),
            created_at: "2026-06-10T10:00:00.000Z".into(),
            verdict: Verdict::Pass,
            project_name: Some("very-long-project-repository-name".into()),
        };
        let label = format_recent_case_label(&v2_case);
        assert!(label.starts_with("✓ "));
        assert!(label.contains(" — "));
        assert!(label.contains('…'));

        let v1_case = RecentCase {
            id: "22222222-2222-4222-8222-222222222222".into(),
            title: "Checkout\nrounding   fix".into(),
            created_at: "2026-06-10T10:00:00.000Z".into(),
            verdict: Verdict::Fail,
            project_name: None,
        };
        assert_eq!(format_recent_case_label(&v1_case), "✕ Checkout rounding fix");
    }

    #[test]
    fn parses_recent_case_menu_ids() {
        let id = "11111111-1111-4111-8111-111111111111";
        let menu_id = recent_case_menu_id(id);
        assert_eq!(parse_recent_case_menu_id(&menu_id), Some(id));
        assert_eq!(parse_recent_case_menu_id("recent-case:not-a-uuid"), None);
        assert_eq!(parse_recent_case_menu_id(MENU_OPEN_ALIBAI), None);
    }

    #[test]
    fn cli_menu_label_distinguishes_linux_relogin_when_not_in_path() {
        assert_eq!(
            cli_menu_label(CliStatusKind::InstalledBundled, true, true),
            "CLI: Connected"
        );
        assert_eq!(
            cli_menu_label(CliStatusKind::InstalledBundled, true, false),
            "CLI: Connected"
        );
        #[cfg(target_os = "linux")]
        {
            assert_eq!(
                cli_menu_label(CliStatusKind::InstalledBundled, false, true),
                "CLI: Installed (Re-login needed)"
            );
            assert_eq!(
                cli_menu_label(CliStatusKind::InstalledStandalone, false, true),
                "CLI: Installed (Re-login needed)"
            );
            assert_eq!(
                cli_menu_label(CliStatusKind::InstalledBundled, false, false),
                "CLI: Installed (Add to PATH)"
            );
            assert_eq!(
                cli_menu_label(CliStatusKind::InstalledStandalone, false, false),
                "CLI: Installed (Add to PATH)"
            );

            // Verify tray label reflects real HOME-based CliStatus.uses_default_user_bin:
            // (1) HOME under /tmp/... with <tmp_home>/.local/bin/alibai -> Re-login needed
            // (2) Custom link looking like another user's home (/home/bob/.local/bin/alibai,
            //     /var/home/other/.local/bin/alibai) under a different HOME -> Add to PATH
            let tmp_root = std::env::temp_dir().join(format!(
                "alibai-tray-home-test-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            let tmp_home = tmp_root.join("custom-tmp-home");
            let tmp_local_bin = tmp_home.join(".local/bin");
            let sidecar_dir = tmp_root.join("usr/bin");
            let sidecar = sidecar_dir.join("alibai-sidecar");
            fs::create_dir_all(&tmp_local_bin).unwrap();
            fs::create_dir_all(&sidecar_dir).unwrap();
            fs::write(&sidecar, "#!/bin/sh\nprintf '0.10.0\\n'\n").unwrap();
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&sidecar, fs::Permissions::from_mode(0o755)).unwrap();

            let default_link = tmp_local_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &default_link).unwrap();
            let default_status = crate::cli_install::inspect_cli_status_with_context(
                &default_link,
                Some(&sidecar),
                &[],
                &[],
                Some(&tmp_home),
                false,
                false,
            );
            assert_eq!(default_status.status, CliStatusKind::InstalledBundled);
            assert!(!default_status.in_path);
            assert!(
                default_status.uses_default_user_bin,
                "HOME under /tmp/... with <home>/.local/bin/alibai must set uses_default_user_bin=true"
            );
            assert_eq!(
                cli_menu_label(
                    default_status.status,
                    default_status.in_path,
                    default_status.uses_default_user_bin,
                ),
                "CLI: Installed (Re-login needed)"
            );

            let alice_home = tmp_root.join("home/alice");
            for other_dir in [
                tmp_root.join("home/bob/.local/bin"),
                tmp_root.join("var/home/other/.local/bin"),
            ] {
                fs::create_dir_all(&other_dir).unwrap();
                let other_link = other_dir.join("alibai");
                std::os::unix::fs::symlink(&sidecar, &other_link).unwrap();
                let other_status = crate::cli_install::inspect_cli_status_with_context(
                    &other_link,
                    Some(&sidecar),
                    &[],
                    &[],
                    Some(&alice_home),
                    false,
                    false,
                );
                assert_eq!(other_status.status, CliStatusKind::InstalledBundled);
                assert!(!other_status.in_path);
                assert!(
                    !other_status.uses_default_user_bin,
                    "custom link {} under HOME {} must set uses_default_user_bin=false",
                    other_link.display(),
                    alice_home.display()
                );
                assert_eq!(
                    cli_menu_label(
                        other_status.status,
                        other_status.in_path,
                        other_status.uses_default_user_bin,
                    ),
                    "CLI: Installed (Add to PATH)"
                );
            }

            let _ = fs::remove_dir_all(&tmp_root);
        }
        #[cfg(not(target_os = "linux"))]
        {
            assert_eq!(
                cli_menu_label(CliStatusKind::InstalledBundled, false, true),
                "CLI: Connected"
            );
            assert_eq!(
                cli_menu_label(CliStatusKind::InstalledStandalone, false, false),
                "CLI: Connected"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn embedded_tray_icon_decodes_at_36x36() {
        let image = Image::from_bytes(TRAY_ICON_PNG).expect("embedded tray PNG should decode");
        assert_eq!(image.width(), 36);
        assert_eq!(image.height(), 36);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn embedded_tray_icon_uses_pure_black_template_pixels() {
        let image = Image::from_bytes(TRAY_ICON_PNG).expect("embedded tray PNG should decode");
        let rgba = image.rgba();
        assert_eq!(rgba.len(), (image.width() * image.height() * 4) as usize);

        let mut visible_pixels = 0usize;
        let mut transparent_pixels = 0usize;
        for px in rgba.chunks_exact(4) {
            let [r, g, b, a] = [px[0], px[1], px[2], px[3]];
            if a == 0 {
                transparent_pixels += 1;
            } else {
                visible_pixels += 1;
                assert_eq!(
                    (r, g, b),
                    (0, 0, 0),
                    "macOS template tray icon pixels must be pure black RGB (0,0,0) with alpha only"
                );
            }
        }
        assert!(visible_pixels > 0, "tray icon must contain visible pixels");
        assert!(transparent_pixels > 0, "tray icon must have transparent background");
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn embedded_non_macos_tray_icon_decodes_with_visible_colored_pixels() {
        let image = Image::from_bytes(TRAY_ICON_PNG).expect("embedded tray PNG should decode");
        assert_eq!(image.width(), 32);
        assert_eq!(image.height(), 32);
        let rgba = image.rgba();
        assert_eq!(rgba.len(), (image.width() * image.height() * 4) as usize);

        let mut visible_pixels = 0usize;
        let mut non_black_visible_pixels = 0usize;
        for px in rgba.chunks_exact(4) {
            let [r, g, b, a] = [px[0], px[1], px[2], px[3]];
            if a > 0 {
                visible_pixels += 1;
                if (r, g, b) != (0, 0, 0) {
                    non_black_visible_pixels += 1;
                }
            }
        }
        assert!(visible_pixels > 0, "tray icon must contain visible pixels");
        assert!(
            non_black_visible_pixels > 0,
            "non-macOS tray icon must not be pure black so it stays visible on dark taskbars"
        );
    }
}
