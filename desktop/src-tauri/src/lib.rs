mod cli_install;
mod cli_updater;
mod dashboard_open;
mod deeplink;
mod desktop_prefs;
mod export;
mod lifecycle;
mod notifications;
mod sidecar;
mod startup;
mod tray;
mod updater;
mod watcher;

use cli_install::{CliActionResult, CliInstallOptions, CliStatus, CliUninstallResult};
use cli_updater::CliUpdaterStatusSnapshot;
use deeplink::DeepLinkState;
use desktop_prefs::{
    load_desktop_prefs, normalize_language, normalize_start_view, update_desktop_prefs,
    validate_runs_table_columns, DashboardNotificationPrefs, DesktopPrefs, RunsTableColumns,
};
use export::ExportState;
use lifecycle::{
    AppLifecycle, CloseAction, ReopenAction, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH,
    MAIN_WINDOW_LABEL, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH,
};
use notifications::NotificationState;
use serde::Serialize;
use sidecar::{
    generate_desktop_session_token, resolve_assets_dir, resolve_sidecar_path, SidecarProcess,
    SidecarState,
};
use startup::{
    is_bundled_shell_url, PendingViewerTransition, SidecarReadyOutcome, StartupCoordinator,
    StartupStatus, SHELL_READY_FALLBACK_POLL, SHELL_READY_FALLBACK_TIMEOUT, STARTUP_STATE_EVENT,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, Runtime, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartManagerExt};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_window_state::{AppHandleExt as WindowStateAppExt, WindowExt as WindowStateExt};
use tray::TrayMenuState;
use updater::UpdaterStatusSnapshot;
use url::Url;
use watcher::RunsWatcherState;

pub const AUTOSTART_CHANGED_EVENT: &str = "alibai://autostart-changed";
pub const OPEN_SETTINGS_EVENT: &str = "alibai://open-settings";
pub const ACCESSIBILITY_CHANGED_EVENT: &str = "alibai://accessibility-changed";
pub const NAVIGATE_VIEW_EVENT: &str = "alibai://navigate-view";
pub const WINDOW_CHROME_CHANGED_EVENT: &str = "alibai://window-chrome-changed";

const APP_MENU_SETTINGS: &str = "app-settings";
const APP_MENU_QUIT: &str = "app-quit";
const VIEW_MENU_DASHBOARD: &str = "view-dashboard";
const VIEW_MENU_CASES: &str = "view-cases";
const VIEW_MENU_TARGETS: &str = "view-targets";

pub(crate) struct SidecarUrlState(pub Mutex<Option<Url>>);
pub(crate) struct DesktopSessionToken(pub String);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSettingsPayload {
    pub tab: String,
    pub check_updates: bool,
}

#[derive(Default)]
pub(crate) struct PendingSettingsIntent(pub Mutex<Option<OpenSettingsPayload>>);

fn initial_settings_intent_from(raw: Option<&str>) -> Option<OpenSettingsPayload> {
    let tab = raw?.trim();
    match tab {
        "general" | "cli" | "agents" | "devices" | "updates" => Some(OpenSettingsPayload {
            tab: tab.to_owned(),
            check_updates: false,
        }),
        _ => None,
    }
}

fn initial_settings_intent_from_env() -> PendingSettingsIntent {
    let raw = std::env::var("ALIBAI_DESKTOP_INITIAL_SETTINGS_TAB").ok();
    PendingSettingsIntent(Mutex::new(initial_settings_intent_from(raw.as_deref())))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessibilityPayload {
    pub reduce_transparency: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowChromePayload {
    pub platform: String,
    pub macos_overlay_titlebar: bool,
    pub is_fullscreen: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStateSnapshot {
    pub app_version: String,
    pub platform: String,
    pub macos_overlay_titlebar: bool,
    pub is_fullscreen: bool,
    pub onboarding_completed: bool,
    pub onboarding_skipped: bool,
    pub should_show_onboarding: bool,
    pub auto_check_updates: bool,
    pub language: Option<String>,
    pub runs_table_columns: Option<RunsTableColumns>,
    pub default_start_view: String,
    pub dashboard_notifications: DashboardNotificationPrefs,
    pub reduce_transparency: bool,
    pub desktop_session_token: String,
    pub pending_settings: Option<OpenSettingsPayload>,
}

fn build_desktop_state_snapshot(
    app: &AppHandle,
    prefs: &DesktopPrefs,
    pending_settings: Option<OpenSettingsPayload>,
) -> DesktopStateSnapshot {
    let chrome = lifecycle::current_window_chrome_config();
    let is_fullscreen = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .and_then(|window| window.is_fullscreen().ok())
        .unwrap_or(false);
    DesktopStateSnapshot {
        app_version: app.package_info().version.to_string(),
        platform: chrome.platform.to_owned(),
        macos_overlay_titlebar: chrome.macos_overlay_titlebar,
        is_fullscreen,
        onboarding_completed: prefs.onboarding_completed,
        onboarding_skipped: prefs.onboarding_skipped,
        should_show_onboarding: prefs.should_show_onboarding(),
        auto_check_updates: prefs.auto_check_updates,
        language: prefs.language.clone(),
        runs_table_columns: prefs.runs_table_columns.clone(),
        default_start_view: prefs.effective_start_view().to_owned(),
        dashboard_notifications: prefs.dashboard_notifications.clone(),
        reduce_transparency: macos_reduce_transparency(),
        desktop_session_token: app.state::<DesktopSessionToken>().0.clone(),
        pending_settings,
    }
}

pub(crate) fn request_app_quit<R: Runtime>(app: &AppHandle<R>) {
    app.state::<AppLifecycle>().request_quit();
    app.state::<StartupCoordinator>().request_quit();
}

pub(crate) fn autostart_is_enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

pub(crate) fn set_autostart_state<R: Runtime>(
    app: &AppHandle<R>,
    enabled: bool,
) -> Result<bool, String> {
    let manager = app.autolaunch();
    if enabled {
        manager
            .enable()
            .map_err(|err| format!("Failed to enable launch at login: {err}"))?;
    } else {
        manager
            .disable()
            .map_err(|err| format!("Failed to disable launch at login: {err}"))?;
    }

    let actual = manager.is_enabled().unwrap_or(enabled);
    let _ = tray::refresh_tray_with_autostart(app, actual);
    let _ = app.emit(AUTOSTART_CHANGED_EVENT, actual);
    Ok(actual)
}

pub(crate) fn open_settings_tab<R: Runtime>(app: &AppHandle<R>, tab: &str, check_updates: bool) {
    let valid_tab = match tab {
        "general" | "cli" | "agents" | "devices" | "updates" => tab,
        _ => "general",
    };
    let should_check = check_updates && !app.state::<updater::UpdaterState>().is_installing();
    let payload = OpenSettingsPayload {
        tab: valid_tab.to_owned(),
        check_updates: should_check,
    };

    if let Ok(mut guard) = app.state::<PendingSettingsIntent>().0.lock() {
        *guard = Some(payload.clone());
    }

    lifecycle::show_and_focus_main_window(app);
    let _ = app.emit_to(MAIN_WINDOW_LABEL, OPEN_SETTINGS_EVENT, payload);

    if should_check {
        let _ = updater::check_for_updates_via_ipc(app);
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_reduce_transparency() -> bool {
    use objc2_app_kit::NSWorkspace;
    NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceTransparency()
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn macos_reduce_transparency() -> bool {
    false
}

pub(crate) fn is_local_viewer_url(current: Option<&Url>, sidecar_url: Option<&Url>) -> bool {
    let (Some(url), Some(expected)) = (current, sidecar_url) else {
        return false;
    };
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && expected.scheme() == "http"
        && expected.host_str() == Some("127.0.0.1")
        && url.port().is_some()
        && url.port() == expected.port()
}

pub(crate) fn validate_local_viewer_origin(
    window_label: &str,
    current: Option<&Url>,
    sidecar_url: Option<&Url>,
) -> Result<(), String> {
    if window_label != MAIN_WINDOW_LABEL {
        return Err("Desktop settings commands are only allowed from the main window".to_owned());
    }
    if !is_local_viewer_url(current, sidecar_url) {
        return Err("Desktop settings commands are restricted to the local viewer origin".to_owned());
    }
    Ok(())
}

pub(crate) fn require_local_viewer_origin<R: Runtime>(
    window: &WebviewWindow<R>,
    app: &AppHandle<R>,
) -> Result<(), String> {
    let current = window.url().ok();
    let expected = app
        .state::<SidecarUrlState>()
        .0
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    validate_local_viewer_origin(window.label(), current.as_ref(), expected.as_ref())
}

pub(crate) fn validate_window_chrome_origin(
    window_label: &str,
    current: Option<&Url>,
    sidecar_url: Option<&Url>,
) -> Result<(), String> {
    if window_label != MAIN_WINDOW_LABEL {
        return Err("Window chrome commands are only allowed from the main window".to_owned());
    }
    if is_bundled_shell_url(current) || is_local_viewer_url(current, sidecar_url) {
        return Ok(());
    }
    Err(
        "Window chrome commands are restricted to the bundled startup shell or active local viewer origin"
            .to_owned(),
    )
}

pub(crate) fn require_window_chrome_origin<R: Runtime>(
    window: &WebviewWindow<R>,
    app: &AppHandle<R>,
) -> Result<(), String> {
    let current = window.url().ok();
    let expected = app
        .state::<SidecarUrlState>()
        .0
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    validate_window_chrome_origin(window.label(), current.as_ref(), expected.as_ref())
}

#[cfg(test)]
fn run_guarded_viewer_action<T, F>(
    window_label: &str,
    current: Option<&Url>,
    sidecar_url: Option<&Url>,
    action: F,
) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String>,
{
    validate_local_viewer_origin(window_label, current, sidecar_url)?;
    action()
}

#[tauri::command]
fn get_autostart_enabled(window: WebviewWindow, app: AppHandle) -> Result<bool, String> {
    require_local_viewer_origin(&window, &app)?;
    app.autolaunch()
        .is_enabled()
        .map_err(|err| format!("Failed to read launch at login state: {err}"))
}

#[tauri::command]
fn set_autostart_enabled(
    window: WebviewWindow,
    app: AppHandle,
    enabled: bool,
) -> Result<bool, String> {
    require_local_viewer_origin(&window, &app)?;
    set_autostart_state(&app, enabled)
}

#[tauri::command]
fn get_desktop_state(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<DesktopStateSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    let prefs = load_desktop_prefs();
    let pending_settings = app
        .state::<PendingSettingsIntent>()
        .0
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    Ok(build_desktop_state_snapshot(&app, &prefs, pending_settings))
}

#[tauri::command]
fn set_onboarding_state(
    window: WebviewWindow,
    app: AppHandle,
    completed: bool,
    skipped: bool,
) -> Result<DesktopStateSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    let prefs = update_desktop_prefs(|p| {
        p.onboarding_completed = completed;
        p.onboarding_skipped = skipped;
    })?;
    Ok(build_desktop_state_snapshot(&app, &prefs, None))
}

#[tauri::command]
fn set_desktop_language(
    window: WebviewWindow,
    app: AppHandle,
    language: String,
) -> Result<DesktopStateSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    let normalized = normalize_language(&language)
        .ok_or_else(|| format!("Unsupported language '{language}'. Expected 'en', 'ko', or 'ja'."))?;
    let prefs = update_desktop_prefs(|p| {
        p.language = Some(normalized.to_owned());
    })?;
    Ok(build_desktop_state_snapshot(&app, &prefs, None))
}

#[tauri::command]
fn set_runs_table_columns(
    window: WebviewWindow,
    app: AppHandle,
    columns: Option<RunsTableColumns>,
) -> Result<DesktopStateSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    let validated = match columns {
        Some(cols) => Some(validate_runs_table_columns(&cols)?),
        None => None,
    };
    let prefs = update_desktop_prefs(|p| {
        p.runs_table_columns = validated;
    })?;
    Ok(build_desktop_state_snapshot(&app, &prefs, None))
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DashboardPrefsUpdate {
    default_start_view: Option<String>,
    dashboard_notifications: Option<DashboardNotificationPrefs>,
}

#[tauri::command]
fn set_dashboard_prefs(
    window: WebviewWindow,
    app: AppHandle,
    prefs: DashboardPrefsUpdate,
) -> Result<DesktopStateSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    let validated_start = match prefs.default_start_view {
        Some(raw) => Some(
            normalize_start_view(&raw)
                .ok_or_else(|| format!("Unsupported start view '{raw}'. Expected 'dashboard' or 'cases'."))?
                .to_owned(),
        ),
        None => None,
    };
    let updated = update_desktop_prefs(|p| {
        if let Some(view) = validated_start {
            p.default_start_view = Some(view);
        }
        if let Some(notifs) = prefs.dashboard_notifications {
            p.dashboard_notifications = notifs.sanitized();
        }
    })?;
    Ok(build_desktop_state_snapshot(&app, &updated, None))
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DashboardAlertInput {
    id: String,
    category: String,
    request_id: String,
    session_id: String,
    #[serde(default)]
    is_stalled: Option<bool>,
    #[serde(default)]
    #[allow(dead_code)]
    title: String,
    #[serde(default)]
    #[allow(dead_code)]
    subtitle: String,
    #[serde(default)]
    #[allow(dead_code)]
    body: String,
}

#[tauri::command]
fn dispatch_dashboard_notification(
    window: WebviewWindow,
    app: AppHandle,
    alert: DashboardAlertInput,
) -> Result<bool, String> {
    require_local_viewer_origin(&window, &app)?;
    let prefs = load_desktop_prefs().dashboard_notifications;
    if !prefs.enabled {
        return Ok(false);
    }
    let allowed = match alert.category.as_str() {
        "decision" => prefs.on_decision,
        "completed" => prefs.on_completed,
        "failure_or_stalled" => prefs.on_failure_or_stalled,
        _ => false,
    };
    if !allowed {
        return Ok(false);
    }
    if !notifications::is_safe_dashboard_nav_id(&alert.request_id) {
        return Err("Invalid dashboard request ID.".to_owned());
    }
    // P2-10: Always construct strictly generic OS notification text regardless of caller-provided title/body.
    let is_stalled = alert.is_stalled.unwrap_or(false);
    let payload = notifications::DashboardNotificationPayload::from_generic_alert(
        &alert.id,
        &alert.category,
        &alert.request_id,
        &alert.session_id,
        is_stalled,
    )
    .ok_or_else(|| "Unsupported dashboard alert category.".to_owned())?;
    notifications::dispatch_dashboard_notification(&app, &payload);
    Ok(true)
}

#[tauri::command]
fn get_cli_status(window: WebviewWindow, app: AppHandle) -> Result<CliStatus, String> {
    require_local_viewer_origin(&window, &app)?;
    let status = cli_install::inspect_current_cli_status(true);
    let _ = tray::refresh_recent_cases(&app);
    Ok(status)
}

#[tauri::command]
async fn install_cli_command(
    window: WebviewWindow,
    app: AppHandle,
    replace_existing: bool,
    elevate: Option<bool>,
    scope: Option<String>,
) -> Result<CliActionResult, String> {
    require_local_viewer_origin(&window, &app)?;
    let user_scope = match scope.as_deref().map(str::trim) {
        None | Some("") | Some("default") => false,
        Some("user") => true,
        Some(other) => return Err(format!("Unsupported CLI install scope '{other}'.")),
    };
    let options = CliInstallOptions {
        replace_existing,
        repair_only: false,
        metadata_recovery_only: false,
        elevate: elevate.unwrap_or(false) && !user_scope,
        user_scope,
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        cli_install::install_current_cli_with_options(options)
    })
    .await
    .map_err(|err| format!("CLI install task failed: {err}"))?;
    let _ = tray::refresh_recent_cases(&app);
    Ok(result)
}

#[tauri::command]
async fn repair_cli_command(
    window: WebviewWindow,
    app: AppHandle,
    elevate: Option<bool>,
    metadata_recovery_only: Option<bool>,
) -> Result<CliActionResult, String> {
    require_local_viewer_origin(&window, &app)?;
    let options = CliInstallOptions {
        replace_existing: false,
        repair_only: true,
        metadata_recovery_only: metadata_recovery_only.unwrap_or(false),
        elevate: elevate.unwrap_or(false),
        user_scope: false,
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        cli_install::install_current_cli_with_options(options)
    })
    .await
    .map_err(|err| format!("CLI repair task failed: {err}"))?;
    let _ = tray::refresh_recent_cases(&app);
    Ok(result)
}

#[tauri::command]
async fn uninstall_cli_command(
    window: WebviewWindow,
    app: AppHandle,
    elevate: Option<bool>,
) -> Result<CliUninstallResult, String> {
    require_local_viewer_origin(&window, &app)?;
    let allow_elevate = elevate.unwrap_or(true);
    let result = tauri::async_runtime::spawn_blocking(move || {
        cli_install::uninstall_current_cli_with_elevation(allow_elevate)
    })
    .await
    .map_err(|err| format!("CLI uninstall task failed: {err}"))?;
    let _ = tray::refresh_recent_cases(&app);
    Ok(result)
}

#[tauri::command]
fn get_cli_updater_status(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<CliUpdaterStatusSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    Ok(cli_updater::current_cli_updater_snapshot(&app))
}

#[tauri::command]
fn check_for_cli_updates(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<CliUpdaterStatusSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    Ok(cli_updater::check_for_cli_updates_via_ipc(&app))
}

#[tauri::command]
fn install_available_cli_update(
    window: WebviewWindow,
    app: AppHandle,
    elevate: Option<bool>,
) -> Result<CliUpdaterStatusSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    cli_updater::install_available_cli_update_via_ipc(&app, elevate.unwrap_or(false))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopCleanupCommandRequest {
    scope: String,
}

fn build_sidecar_cleanup_payload(value: &serde_json::Value) -> Result<String, String> {
    let parsed: DesktopCleanupCommandRequest = serde_json::from_value(value.clone())
        .map_err(|_| {
            "Desktop cleanup accepts strictly { scope: \"skills\" | \"skills_and_data\" | \"pending_runs\" }."
                .to_owned()
        })?;
    match parsed.scope.as_str() {
        "skills" | "skills_and_data" | "pending_runs" => {
            Ok(format!(r#"{{"scope":"{}"}}"#, parsed.scope))
        }
        _ => Err("Invalid desktop cleanup scope.".to_owned()),
    }
}

fn decode_http_chunked_body(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while cursor < raw.len() {
        let Some(rel_crlf) = raw[cursor..].windows(2).position(|w| w == b"\r\n") else {
            return Err("Malformed chunked HTTP response from sidecar.".to_owned());
        };
        let size_line = std::str::from_utf8(&raw[cursor..cursor + rel_crlf])
            .map_err(|_| "Invalid UTF-8 in chunk size.".to_owned())?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_size = usize::from_str_radix(size_line, 16)
            .map_err(|_| format!("Invalid chunk size '{size_line}'."))?;
        cursor += rel_crlf + 2;
        if chunk_size == 0 {
            break;
        }
        if cursor + chunk_size + 2 > raw.len() {
            return Err("Truncated chunked HTTP response from sidecar.".to_owned());
        }
        out.extend_from_slice(&raw[cursor..cursor + chunk_size]);
        cursor += chunk_size + 2;
    }
    Ok(out)
}

fn post_sidecar_desktop_cleanup(
    sidecar_url: &Url,
    session_token: &str,
    payload_json: &str,
) -> Result<serde_json::Value, String> {
    use std::io::{Read, Write};
    use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
    use std::time::Duration;

    if sidecar_url.scheme() != "http" || sidecar_url.host_str() != Some("127.0.0.1") {
        return Err("Refusing to send desktop cleanup to non-loopback sidecar URL.".to_owned());
    }
    let port = sidecar_url
        .port()
        .ok_or_else(|| "Sidecar URL is missing a loopback port.".to_owned())?;
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
        .map_err(|err| format!("Could not connect to local Alibai sidecar: {err}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let host_header = format!("127.0.0.1:{port}");
    let request = format!(
        "POST /api/desktop/cleanup HTTP/1.1\r\n\
         Host: {host_header}\r\n\
         Origin: http://{host_header}\r\n\
         Sec-Fetch-Site: same-origin\r\n\
         X-Alibai-Desktop-Token: {session_token}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         \r\n\
         {payload_json}",
        payload_json.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|err| format!("Failed to send cleanup request to sidecar: {err}"))?;

    let mut raw_response = Vec::new();
    stream
        .read_to_end(&mut raw_response)
        .map_err(|err| format!("Failed to read cleanup response from sidecar: {err}"))?;

    let Some(header_end) = raw_response.windows(4).position(|w| w == b"\r\n\r\n") else {
        return Err("Invalid HTTP response from local Alibai sidecar.".to_owned());
    };
    let header_text = String::from_utf8_lossy(&raw_response[..header_end]);
    let mut lines = header_text.lines();
    let status_line = lines.next().unwrap_or("");
    let status_code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let is_chunked = lines.any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });
    let raw_body = &raw_response[header_end + 4..];
    let body_bytes = if is_chunked {
        decode_http_chunked_body(raw_body)?
    } else {
        raw_body.to_vec()
    };

    if status_code != 200 {
        let msg = String::from_utf8_lossy(&body_bytes).trim().to_owned();
        return Err(if msg.is_empty() {
            format!("HTTP {status_code}")
        } else {
            msg
        });
    }

    serde_json::from_slice(&body_bytes)
        .map_err(|err| format!("Invalid JSON response from cleanup sidecar: {err}"))
}

#[tauri::command]
async fn run_desktop_cleanup_command(
    window: WebviewWindow,
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<serde_json::Value, String> {
    require_local_viewer_origin(&window, &app)?;
    let tauri::ipc::InvokeBody::Json(raw_body) = request.body() else {
        return Err("Desktop cleanup requires a JSON request body.".to_owned());
    };
    let payload_json = build_sidecar_cleanup_payload(raw_body)?;
    let sidecar_url = app
        .state::<SidecarUrlState>()
        .0
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .ok_or_else(|| "Local Alibai sidecar is not ready.".to_owned())?;
    let session_token = app.state::<DesktopSessionToken>().0.clone();

    let result = tauri::async_runtime::spawn_blocking(move || {
        post_sidecar_desktop_cleanup(&sidecar_url, &session_token, &payload_json)
    })
    .await
    .map_err(|err| format!("Cleanup task failed: {err}"))??;

    let _ = tray::refresh_recent_cases(&app);
    Ok(result)
}

#[tauri::command]
fn get_updater_status(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<UpdaterStatusSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    Ok(updater::current_updater_snapshot(&app))
}

#[tauri::command]
fn check_for_updates(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<UpdaterStatusSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    Ok(updater::check_for_updates_via_ipc(&app))
}

#[tauri::command]
fn install_available_update(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<UpdaterStatusSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    updater::install_available_update_via_ipc(&app)
}

#[tauri::command]
fn set_auto_check_updates(
    window: WebviewWindow,
    app: AppHandle,
    enabled: bool,
) -> Result<UpdaterStatusSnapshot, String> {
    require_local_viewer_origin(&window, &app)?;
    updater::set_auto_check_updates(&app, enabled)
}

#[tauri::command]
fn get_reduce_transparency(window: WebviewWindow, app: AppHandle) -> Result<bool, String> {
    require_local_viewer_origin(&window, &app)?;
    Ok(macos_reduce_transparency())
}

#[tauri::command]
fn get_startup_state(window: WebviewWindow, app: AppHandle) -> Result<StartupStatus, String> {
    if !is_bundled_shell_url(window.url().ok().as_ref()) {
        return Err("Startup state is only available to the bundled startup shell".to_owned());
    }
    Ok(app.state::<StartupCoordinator>().status())
}

#[tauri::command]
fn mark_startup_shell_ready(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if !is_bundled_shell_url(window.url().ok().as_ref()) {
        return Err("Shell readiness is only available to the bundled startup shell".to_owned());
    }
    eprintln!("[alibai-desktop] startup shell ready");
    if let Some(transition) = app.state::<StartupCoordinator>().mark_shell_ready() {
        schedule_viewer_transition(&app, transition);
    }
    Ok(())
}

#[tauri::command]
fn retry_sidecar_startup(window: WebviewWindow, app: AppHandle) -> Result<StartupStatus, String> {
    if !is_bundled_shell_url(window.url().ok().as_ref()) {
        return Err("Sidecar retry is only available to the bundled startup shell".to_owned());
    }
    spawn_sidecar_async(&app);
    Ok(app.state::<StartupCoordinator>().status())
}

#[tauri::command]
fn quit_desktop_app(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if !is_bundled_shell_url(window.url().ok().as_ref()) {
        return Err("Quit is only available to the bundled startup shell".to_owned());
    }
    request_app_quit(&app);
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn start_window_dragging(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_window_chrome_origin(&window, &app)?;
    window
        .start_dragging()
        .map_err(|err| format!("Failed to start window drag: {err}"))
}

#[tauri::command]
fn toggle_window_maximize(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    require_window_chrome_origin(&window, &app)?;
    let maximized = window
        .is_maximized()
        .map_err(|err| format!("Failed to read window maximize state: {err}"))?;
    if maximized {
        window
            .unmaximize()
            .map_err(|err| format!("Failed to unmaximize window: {err}"))
    } else {
        window
            .maximize()
            .map_err(|err| format!("Failed to maximize window: {err}"))
    }
}

#[cfg(target_os = "macos")]
fn setup_app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

    let settings_item = MenuItemBuilder::with_id(APP_MENU_SETTINGS, "Settings...")
        .accelerator("CmdOrCtrl+,")
        .build(app)?;
    let quit_item = MenuItemBuilder::with_id(APP_MENU_QUIT, "Quit Alibai")
        .accelerator("CmdOrCtrl+Q")
        .build(app)?;

    let app_submenu = SubmenuBuilder::new(app, "Alibai")
        .item(&PredefinedMenuItem::about(app, None, None)?)
        .separator()
        .item(&settings_item)
        .separator()
        .item(&PredefinedMenuItem::hide(app, None)?)
        .item(&PredefinedMenuItem::hide_others(app, None)?)
        .item(&PredefinedMenuItem::show_all(app, None)?)
        .separator()
        .item(&quit_item)
        .build()?;

    let edit_submenu = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;

    let view_dashboard_item = MenuItemBuilder::with_id(VIEW_MENU_DASHBOARD, "Dashboard")
        .accelerator("CmdOrCtrl+1")
        .build(app)?;
    let view_cases_item = MenuItemBuilder::with_id(VIEW_MENU_CASES, "Case History")
        .accelerator("CmdOrCtrl+2")
        .build(app)?;
    let view_targets_item = MenuItemBuilder::with_id(VIEW_MENU_TARGETS, "Test Targets")
        .accelerator("CmdOrCtrl+3")
        .build(app)?;

    let view_submenu = SubmenuBuilder::new(app, "View")
        .item(&view_dashboard_item)
        .item(&view_cases_item)
        .item(&view_targets_item)
        .build()?;

    let window_submenu = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_submenu)
        .item(&edit_submenu)
        .item(&view_submenu)
        .item(&window_submenu)
        .build()?;

    app.set_menu(menu)?;
    app.on_menu_event(|app_handle, event| match event.id().as_ref() {
        APP_MENU_SETTINGS => open_settings_tab(app_handle, "general", false),
        VIEW_MENU_DASHBOARD => {
            lifecycle::show_and_focus_main_window(app_handle);
            let _ = app_handle.emit_to(MAIN_WINDOW_LABEL, NAVIGATE_VIEW_EVENT, "dashboard");
        }
        VIEW_MENU_CASES => {
            lifecycle::show_and_focus_main_window(app_handle);
            let _ = app_handle.emit_to(MAIN_WINDOW_LABEL, NAVIGATE_VIEW_EVENT, "cases");
        }
        VIEW_MENU_TARGETS => {
            lifecycle::show_and_focus_main_window(app_handle);
            let _ = app_handle.emit_to(MAIN_WINDOW_LABEL, NAVIGATE_VIEW_EVENT, "targets");
        }
        APP_MENU_QUIT => {
            request_app_quit(app_handle);
            app_handle.exit(0);
        }
        _ => {}
    });

    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn setup_app_menu<R: Runtime>(_app: &AppHandle<R>) -> tauri::Result<()> {
    Ok(())
}

fn emit_startup_status<R: Runtime>(app: &AppHandle<R>, status: &StartupStatus) {
    let _ = app.emit_to(MAIN_WINDOW_LABEL, STARTUP_STATE_EVENT, status);
}

fn schedule_viewer_transition<R: Runtime>(
    app: &AppHandle<R>,
    transition: PendingViewerTransition,
) {
    let nav_app = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(plan) = nav_app.state::<StartupCoordinator>().commit_ready_handoff(
            transition.attempt,
            &nav_app.state::<SidecarUrlState>(),
            &nav_app.state::<DeepLinkState>(),
            Instant::now(),
        ) else {
            if nav_app.state::<StartupCoordinator>().is_quitting() {
                nav_app.state::<SidecarState>().shutdown();
            }
            return;
        };

        emit_startup_status(
            &nav_app,
            &StartupStatus::Ready {
                attempt: transition.attempt,
                url: plan.target_url.as_str().to_owned(),
            },
        );

        if let Some(window) = nav_app.get_webview_window(MAIN_WINDOW_LABEL) {
            match window.navigate(plan.target_url.clone()) {
                Ok(()) => {
                    eprintln!(
                        "[alibai-desktop] navigated main window to {}",
                        plan.target_url
                    );
                }
                Err(err) => {
                    eprintln!(
                        "[alibai-desktop] failed to navigate main window to sidecar viewer: {err}"
                    );
                }
            }
        }
        if plan.should_show_and_focus {
            lifecycle::show_and_focus_main_window(&nav_app);
        }
        let _ = tray::refresh_recent_cases(&nav_app);
    });
}

fn spawn_shell_ready_fallback<R: Runtime>(app: &AppHandle<R>) {
    let app_handle = app.clone();
    std::thread::spawn(move || {
        let deadline = Instant::now() + SHELL_READY_FALLBACK_TIMEOUT;
        while Instant::now() < deadline {
            if app_handle
                .state::<StartupCoordinator>()
                .is_transition_scheduled_or_quitting()
            {
                return;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            std::thread::sleep(remaining.min(SHELL_READY_FALLBACK_POLL));
        }

        if let Some(transition) = app_handle.state::<StartupCoordinator>().mark_shell_ready() {
            eprintln!(
                "[alibai-desktop] startup shell fallback timeout reached; transitioning to viewer"
            );
            schedule_viewer_transition(&app_handle, transition);
        }
    });
}

fn spawn_sidecar_async<R: Runtime>(app: &AppHandle<R>) {
    let Some(attempt) = app.state::<StartupCoordinator>().begin_attempt() else {
        return;
    };

    emit_startup_status(app, &StartupStatus::Starting { attempt });

    let cancel = app.state::<StartupCoordinator>().cancel_flag();
    let resource_dir = app.path().resource_dir().ok();
    let port = configured_port();
    let session_token = app.state::<DesktopSessionToken>().0.clone();
    let app_handle = app.clone();

    std::thread::spawn(move || {
        let result = (|| -> Result<(SidecarProcess, Url), String> {
            let sidecar_bin = resolve_sidecar_path()?;
            let assets_dir = resolve_assets_dir(resource_dir.as_deref());
            let (sidecar, ready) = SidecarProcess::spawn_cancellable(
                &sidecar_bin,
                assets_dir.as_deref(),
                port,
                Some(&session_token),
                &cancel,
            )?;
            let url = ready.parsed_url()?;
            Ok((sidecar, url))
        })();

        match result {
            Ok((sidecar, url)) => {
                let pid = sidecar.pid();
                if !app_handle.state::<SidecarState>().install(sidecar) {
                    return;
                }

                match app_handle
                    .state::<StartupCoordinator>()
                    .record_sidecar_ready(attempt, url.clone())
                {
                    SidecarReadyOutcome::TransitionNow(transition) => {
                        eprintln!("[alibai-desktop] sidecar pid={pid} listening at {url}");
                        schedule_viewer_transition(&app_handle, transition);
                    }
                    SidecarReadyOutcome::WaitForShell { .. } => {
                        eprintln!(
                            "[alibai-desktop] sidecar pid={pid} listening at {url} (waiting for startup shell)"
                        );
                        spawn_shell_ready_fallback(&app_handle);
                    }
                    SidecarReadyOutcome::Ignored => {
                        app_handle.state::<SidecarState>().shutdown();
                    }
                }
            }
            Err(err) => {
                if app_handle.state::<StartupCoordinator>().is_quitting() {
                    return;
                }
                eprintln!("[alibai-desktop] sidecar startup attempt {attempt} failed: {err}");
                if let Some(failed) = app_handle
                    .state::<StartupCoordinator>()
                    .mark_failed(attempt, &err)
                {
                    emit_startup_status(&app_handle, &failed);
                }
            }
        }
    });
}

fn configured_port() -> u16 {
    std::env::var("ALIBAI_DESKTOP_PORT")
        .ok()
        .and_then(|value| value.trim().parse::<u16>().ok())
        .unwrap_or(0)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();

    // Per Tauri 2 guidelines, single-instance must be registered first so secondary
    // launches exit before sidecar spawn or window initialization runs.
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
                if let Some(action) = deeplink::parse_deep_link_from_args(&args) {
                    deeplink::handle_deep_link_action(app, action);
                } else {
                    lifecycle::show_and_focus_main_window(app);
                    let _ = tray::refresh_recent_cases(app);
                }
            }))
            .plugin(tauri_plugin_deep_link::init())
            .plugin(
                tauri_plugin_window_state::Builder::default()
                    .with_state_flags(lifecycle::window_state_flags())
                    .with_filter(|label| label == MAIN_WINDOW_LABEL)
                    .build(),
            )
            .plugin(tauri_plugin_autostart::init(
                MacosLauncher::LaunchAgent,
                None,
            ))
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_notification::init())
            .plugin(tauri_plugin_updater::Builder::new().build());
    }

    let app = builder
        .manage(SidecarState::default())
        .manage(SidecarUrlState(Mutex::new(None)))
        .manage(DesktopSessionToken(generate_desktop_session_token()))
        .manage(initial_settings_intent_from_env())
        .manage(StartupCoordinator::new())
        .manage(AppLifecycle::new())
        .manage(TrayMenuState::default())
        .manage(NotificationState::default())
        .manage(ExportState::default())
        .manage(DeepLinkState::default())
        .manage(updater::UpdaterState::default())
        .manage(cli_updater::CliUpdaterState::default())
        .manage(RunsWatcherState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            get_autostart_enabled,
            set_autostart_enabled,
            get_desktop_state,
            set_onboarding_state,
            set_desktop_language,
            set_runs_table_columns,
            set_dashboard_prefs,
            dispatch_dashboard_notification,
            dashboard_open::open_dashboard_source,
            get_cli_status,
            install_cli_command,
            repair_cli_command,
            uninstall_cli_command,
            get_cli_updater_status,
            check_for_cli_updates,
            install_available_cli_update,
            run_desktop_cleanup_command,
            get_updater_status,
            check_for_updates,
            install_available_update,
            set_auto_check_updates,
            get_reduce_transparency,
            get_startup_state,
            mark_startup_shell_ready,
            retry_sidecar_startup,
            quit_desktop_app,
            start_window_dragging,
            toggle_window_maximize,
            export::print_report_html,
            export::register_html_export,
            export::reveal_in_finder
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Regular);

            setup_app_menu(app.handle())?;

            #[cfg(desktop)]
            {
                let deep_link_handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    if let Some(action) = deeplink::parse_deep_link_from_urls(&event.urls()) {
                        deeplink::handle_deep_link_action(&deep_link_handle, action);
                    }
                });

                if let Ok(Some(urls)) = app.deep_link().get_current() {
                    if let Some(action) = deeplink::parse_deep_link_from_urls(&urls) {
                        deeplink::handle_deep_link_action(app.handle(), action);
                    }
                }

                let cli_args: Vec<String> = std::env::args().skip(1).collect();
                if let Some(action) = deeplink::parse_deep_link_from_args(&cli_args) {
                    deeplink::handle_deep_link_action(app.handle(), action);
                }
            }

            let mut window_builder = WebviewWindowBuilder::new(
                app,
                MAIN_WINDOW_LABEL,
                WebviewUrl::App("index.html".into()),
            )
            .title("Alibai")
            .inner_size(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT)
            .min_inner_size(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
            .visible(false)
            .on_download(|webview, event| export::handle_download_event(&webview, event));

            #[cfg(target_os = "macos")]
            {
                let chrome = lifecycle::current_window_chrome_config();
                if chrome.macos_overlay_titlebar {
                    window_builder = window_builder
                        .title_bar_style(tauri::TitleBarStyle::Overlay)
                        .hidden_title(chrome.hidden_title)
                        .initialization_script(lifecycle::MACOS_OVERLAY_INIT_SCRIPT);
                    if let Some((x, y)) = chrome.traffic_light_position {
                        window_builder = window_builder
                            .traffic_light_position(tauri::LogicalPosition::new(x, y));
                    }
                }
            }

            let window = window_builder.build()?;

            let _ = window.restore_state(lifecycle::window_state_flags());
            lifecycle::ensure_valid_window_size(&window);
            let _ = window.show();
            let _ = window.set_focus();
            if let Ok(initial_shell_url) = window.url() {
                eprintln!("[alibai-desktop] startup shell opened at {initial_shell_url}");
            }

            let app_handle = app.handle().clone();
            let window_for_events = window.clone();
            let last_fullscreen =
                AtomicBool::new(window.is_fullscreen().unwrap_or(false));
            window.on_window_event(move |event| match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if app_handle.state::<AppLifecycle>().on_close_requested()
                        == CloseAction::HideToTray
                    {
                        let _ = app_handle.save_window_state(lifecycle::window_state_flags());
                        api.prevent_close();
                        let _ = window_for_events.hide();
                        // Release the shell-ready gate when the user hides the startup window
                        // so macOS rAF pausing does not delay background viewer navigation.
                        if let Some(transition) =
                            app_handle.state::<StartupCoordinator>().mark_shell_ready()
                        {
                            schedule_viewer_transition(&app_handle, transition);
                        }
                    }
                }
                WindowEvent::Resized(_) => {
                    let now_fullscreen = window_for_events.is_fullscreen().unwrap_or(false);
                    if last_fullscreen.swap(now_fullscreen, Ordering::SeqCst) != now_fullscreen {
                        let chrome = lifecycle::current_window_chrome_config();
                        let _ = app_handle.emit_to(
                            MAIN_WINDOW_LABEL,
                            WINDOW_CHROME_CHANGED_EVENT,
                            WindowChromePayload {
                                platform: chrome.platform.to_owned(),
                                macos_overlay_titlebar: chrome.macos_overlay_titlebar,
                                is_fullscreen: now_fullscreen,
                            },
                        );
                    }
                }
                WindowEvent::Focused(true) => {
                    let _ = tray::refresh_recent_cases(&app_handle);
                    let _ = app_handle.emit_to(
                        MAIN_WINDOW_LABEL,
                        ACCESSIBILITY_CHANGED_EVENT,
                        AccessibilityPayload {
                            reduce_transparency: macos_reduce_transparency(),
                        },
                    );
                    let now_fullscreen = window_for_events.is_fullscreen().unwrap_or(false);
                    if last_fullscreen.swap(now_fullscreen, Ordering::SeqCst) != now_fullscreen {
                        let chrome = lifecycle::current_window_chrome_config();
                        let _ = app_handle.emit_to(
                            MAIN_WINDOW_LABEL,
                            WINDOW_CHROME_CHANGED_EVENT,
                            WindowChromePayload {
                                platform: chrome.platform.to_owned(),
                                macos_overlay_titlebar: chrome.macos_overlay_titlebar,
                                is_fullscreen: now_fullscreen,
                            },
                        );
                    }
                }
                _ => {}
            });

            tray::build_tray(app.handle())?;
            notifications::setup_notifications(app.handle());
            #[cfg(desktop)]
            updater::spawn_startup_update_check(app.handle());

            match watcher::start_runs_watcher(app.handle().clone()) {
                Ok(handle) => {
                    if let Ok(mut guard) = app.state::<RunsWatcherState>().0.lock() {
                        *guard = Some(handle);
                    }
                }
                Err(err) => {
                    eprintln!("[alibai-desktop] runs watcher unavailable: {err}");
                }
            }

            spawn_sidecar_async(app.handle());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Alibai desktop application");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            if let Some(action) = deeplink::parse_deep_link_from_urls(&urls) {
                deeplink::handle_deep_link_action(app_handle, action);
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if app_handle
                .state::<AppLifecycle>()
                .on_reopen(has_visible_windows)
                == ReopenAction::ShowMainWindow
            {
                lifecycle::show_and_focus_main_window(app_handle);
            }
            let _ = tray::refresh_recent_cases(app_handle);
        }
        RunEvent::ExitRequested { .. } => {
            request_app_quit(app_handle);
        }
        RunEvent::Exit => {
            request_app_quit(app_handle);
            app_handle.state::<SidecarState>().shutdown();
            app_handle.state::<RunsWatcherState>().shutdown();
        }
        _ => {}
    });
}

#[cfg(test)]
mod origin_tests {
    use super::*;

    #[test]
    fn parses_valid_initial_settings_tab_env_and_ignores_invalid_values() {
        assert_eq!(
            initial_settings_intent_from(Some("general")),
            Some(OpenSettingsPayload {
                tab: "general".to_owned(),
                check_updates: false,
            })
        );
        assert_eq!(
            initial_settings_intent_from(Some("cli")),
            Some(OpenSettingsPayload {
                tab: "cli".to_owned(),
                check_updates: false,
            })
        );
        assert_eq!(
            initial_settings_intent_from(Some(" updates ")),
            Some(OpenSettingsPayload {
                tab: "updates".to_owned(),
                check_updates: false,
            })
        );
        assert_eq!(initial_settings_intent_from(Some("invalid")), None);
        assert_eq!(initial_settings_intent_from(Some("")), None);
        assert_eq!(initial_settings_intent_from(None), None);
    }

    #[test]
    fn validates_sidecar_cleanup_payload_strictly_without_allowing_paths() {
        assert_eq!(
            build_sidecar_cleanup_payload(&serde_json::json!({ "scope": "skills" })).unwrap(),
            r#"{"scope":"skills"}"#
        );
        assert_eq!(
            build_sidecar_cleanup_payload(&serde_json::json!({ "scope": "skills_and_data" }))
                .unwrap(),
            r#"{"scope":"skills_and_data"}"#
        );
        assert_eq!(
            build_sidecar_cleanup_payload(&serde_json::json!({ "scope": "pending_runs" }))
                .unwrap(),
            r#"{"scope":"pending_runs"}"#
        );
        let retry_token = "a".repeat(32);
        assert!(build_sidecar_cleanup_payload(&serde_json::json!({ "retryId": retry_token })).is_err());
        assert!(build_sidecar_cleanup_payload(&serde_json::json!({ "scope": "skills", "retryId": retry_token })).is_err());
        assert!(build_sidecar_cleanup_payload(&serde_json::json!({ "scope": "skills", "path": "/etc/passwd" })).is_err());
        assert!(build_sidecar_cleanup_payload(&serde_json::json!({ "scope": "../etc" })).is_err());
        assert!(build_sidecar_cleanup_payload(&serde_json::json!({})).is_err());
    }

    #[test]
    fn restricts_desktop_commands_to_exact_sidecar_loopback_origin() {
        let expected = Url::parse("http://127.0.0.1:43123/").unwrap();
        assert!(is_local_viewer_url(
            Some(&Url::parse("http://127.0.0.1:43123/?lang=ko#case/1").unwrap()),
            Some(&expected)
        ));
        assert!(!is_local_viewer_url(
            Some(&Url::parse("http://127.0.0.1:43124/").unwrap()),
            Some(&expected)
        ));
        assert!(!is_local_viewer_url(
            Some(&Url::parse("https://127.0.0.1:43123/").unwrap()),
            Some(&expected)
        ));
        assert!(!is_local_viewer_url(
            Some(&Url::parse("http://example.com:43123/").unwrap()),
            Some(&expected)
        ));
        assert!(!is_local_viewer_url(
            Some(&Url::parse("tauri://localhost/index.html").unwrap()),
            Some(&expected)
        ));
        // When SidecarUrlState is not populated yet (None), NEVER accept arbitrary loopback ports!
        assert!(!is_local_viewer_url(
            Some(&Url::parse("http://127.0.0.1:43123/").unwrap()),
            None
        ));
        assert!(!is_local_viewer_url(None, Some(&expected)));
        assert!(!is_local_viewer_url(None, None));
    }

    #[test]
    fn every_default_capability_command_enforces_local_viewer_origin_guard() {
        let cap_src = include_str!("../capabilities/default.json");
        let cap: serde_json::Value = serde_json::from_str(cap_src).unwrap();
        let perms = cap["permissions"].as_array().unwrap();
        let app_commands: Vec<String> = perms
            .iter()
            .filter_map(|p| p.as_str())
            .filter_map(|p| p.strip_prefix("allow-"))
            .map(|cmd| cmd.replace('-', "_"))
            .collect();

        // Sanity-check key commands from capabilities/default.json are present.
        for required in [
            "get_autostart_enabled",
            "set_autostart_enabled",
            "print_report_html",
            "register_html_export",
            "reveal_in_finder",
            "get_desktop_state",
            "set_desktop_language",
            "set_runs_table_columns",
            "get_cli_updater_status",
            "check_for_cli_updates",
            "install_available_cli_update",
        ] {
            assert!(
                app_commands.iter().any(|c| c == required),
                "Expected {required} in capabilities/default.json"
            );
        }

        let combined_sources = format!(
            "{}\n{}\n{}",
            include_str!("lib.rs"),
            include_str!("export.rs"),
            include_str!("dashboard_open.rs")
        );
        for cmd in &app_commands {
            let fn_sig = format!("fn {cmd}(");
            let start = combined_sources
                .find(&fn_sig)
                .unwrap_or_else(|| panic!("Missing command definition for {cmd}"));
            let body_slice = &combined_sources[start..(start + 450).min(combined_sources.len())];
            if cmd == "start_window_dragging" || cmd == "toggle_window_maximize" {
                assert!(
                    body_slice.starts_with(&format!(
                        "fn {cmd}(window: WebviewWindow, app: AppHandle)"
                    )),
                    "Window chrome command `{cmd}` must operate strictly on caller window with no target label parameter"
                );
                assert!(
                    body_slice.contains("require_window_chrome_origin(&window, &app)?"),
                    "Window chrome command `{cmd}` MUST call require_window_chrome_origin(&window, &app)?"
                );
            } else {
                assert!(
                    body_slice.contains("require_local_viewer_origin(&window, &app)?"),
                    "Command `{cmd}` in capabilities/default.json MUST call require_local_viewer_origin(&window, &app)?"
                );
            }
        }
    }

    #[test]
    fn autostart_print_and_reveal_guards_reject_unregistered_or_mismatched_origins_and_allow_registered_main() {
        let registered = Url::parse("http://127.0.0.1:43123/").unwrap();
        let main_viewer = Url::parse("http://127.0.0.1:43123/?lang=ko#case/1").unwrap();
        let other_port = Url::parse("http://127.0.0.1:49999/").unwrap();
        let shell_url = Url::parse("tauri://localhost/index.html").unwrap();

        // 1. Pre-registration (SidecarUrlState = None) MUST reject without running inner action.
        let mut ran = false;
        assert!(run_guarded_viewer_action(MAIN_WINDOW_LABEL, Some(&main_viewer), None, || {
            ran = true;
            Ok(true)
        })
        .is_err());
        assert!(!ran, "Pre-registration call must not execute autostart/print/reveal logic");

        // 2. Non-main window label (e.g. hidden print window) MUST reject even on same origin.
        assert!(run_guarded_viewer_action("print-report-1", Some(&main_viewer), Some(&registered), || {
            ran = true;
            Ok(true)
        })
        .is_err());
        assert!(!ran);

        // 3. Different loopback port or bundled shell URL MUST reject.
        assert!(run_guarded_viewer_action(MAIN_WINDOW_LABEL, Some(&other_port), Some(&registered), || {
            ran = true;
            Ok(true)
        })
        .is_err());
        assert!(run_guarded_viewer_action(MAIN_WINDOW_LABEL, Some(&shell_url), Some(&registered), || {
            ran = true;
            Ok(true)
        })
        .is_err());
        assert!(!ran);

        // 4. Authorized main window on exact registered sidecar origin passes cleanly for:
        //    - get_autostart_enabled / set_autostart_enabled (simulated without touching macOS Login Items)
        let mut fake_autostart = false;
        let initial = run_guarded_viewer_action(
            MAIN_WINDOW_LABEL,
            Some(&main_viewer),
            Some(&registered),
            || Ok(fake_autostart),
        )
        .unwrap();
        assert!(!initial);
        let updated = run_guarded_viewer_action(
            MAIN_WINDOW_LABEL,
            Some(&main_viewer),
            Some(&registered),
            || {
                fake_autostart = true;
                Ok(fake_autostart)
            },
        )
        .unwrap();
        assert!(updated);

        //    - print_report_html entry guard + HTML validation (without spawning native print dialog)
        assert!(export::validate_guarded_print_entry(
            MAIN_WINDOW_LABEL,
            Some(&main_viewer),
            None,
            "<!doctype html><html></html>",
        )
        .is_err());
        assert!(export::validate_guarded_print_entry(
            MAIN_WINDOW_LABEL,
            Some(&other_port),
            Some(&registered),
            "<!doctype html><html></html>",
        )
        .is_err());
        assert!(export::validate_guarded_print_entry(
            MAIN_WINDOW_LABEL,
            Some(&main_viewer),
            Some(&registered),
            "<!doctype html><html></html>",
        )
        .is_ok());

        //    - reveal_in_finder entry guard (without invoking /usr/bin/open)
        assert!(export::validate_guarded_reveal_entry(
            MAIN_WINDOW_LABEL,
            Some(&main_viewer),
            None,
            "/tmp/report.html",
        )
        .is_err());
        assert!(export::validate_guarded_reveal_entry(
            "print-report-1",
            Some(&main_viewer),
            Some(&registered),
            "/tmp/report.html",
        )
        .is_err());
        assert!(export::validate_guarded_reveal_entry(
            MAIN_WINDOW_LABEL,
            Some(&main_viewer),
            Some(&registered),
            "/tmp/report.html",
        )
        .is_ok());
    }

    #[test]
    fn capabilities_grant_only_origin_guarded_window_chrome_commands_for_main_and_shell() {
        for (name, raw) in [
            ("default.json", include_str!("../capabilities/default.json")),
            ("shell.json", include_str!("../capabilities/shell.json")),
        ] {
            let cap: serde_json::Value = serde_json::from_str(raw).unwrap();
            let windows: Vec<&str> = cap["windows"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|w| w.as_str())
                .collect();
            assert_eq!(
                windows,
                vec![MAIN_WINDOW_LABEL],
                "{name} must stay scoped strictly to main window"
            );
            let perms: Vec<&str> = cap["permissions"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|p| p.as_str())
                .collect();
            assert!(
                perms.contains(&"allow-start-window-dragging"),
                "{name} must allow custom origin-guarded allow-start-window-dragging"
            );
            assert!(
                perms.contains(&"allow-toggle-window-maximize"),
                "{name} must allow custom origin-guarded allow-toggle-window-maximize"
            );
            assert!(
                !perms.contains(&"core:window:allow-start-dragging"),
                "{name} must not grant unguarded builtin core:window:allow-start-dragging"
            );
            assert!(
                !perms.contains(&"core:window:allow-internal-toggle-maximize"),
                "{name} must not grant unguarded builtin core:window:allow-internal-toggle-maximize"
            );
        }
    }

    #[test]
    fn window_chrome_origin_guard_allows_only_main_on_bundled_shell_or_active_sidecar() {
        let active_sidecar = Url::parse("http://127.0.0.1:43123/").unwrap();
        let active_viewer = Url::parse("http://127.0.0.1:43123/?lang=ko#dashboard").unwrap();
        let other_loopback = Url::parse("http://127.0.0.1:49999/").unwrap();
        let external_origin = Url::parse("https://example.com/").unwrap();
        let https_loopback = Url::parse("https://127.0.0.1:43123/").unwrap();
        let bundled_tauri = Url::parse("tauri://localhost/").unwrap();
        let bundled_http = Url::parse("http://tauri.localhost/index.html").unwrap();

        // 1. Bundled startup shell on main window: allowed (even before sidecar is registered)
        assert!(validate_window_chrome_origin(MAIN_WINDOW_LABEL, Some(&bundled_tauri), None).is_ok());
        assert!(validate_window_chrome_origin(MAIN_WINDOW_LABEL, Some(&bundled_http), None).is_ok());
        assert!(
            validate_window_chrome_origin(
                MAIN_WINDOW_LABEL,
                Some(&bundled_tauri),
                Some(&active_sidecar)
            )
            .is_ok()
        );

        // 2. Active sidecar exact loopback port on main window: allowed
        assert!(
            validate_window_chrome_origin(
                MAIN_WINDOW_LABEL,
                Some(&active_viewer),
                Some(&active_sidecar)
            )
            .is_ok()
        );

        // 3. Different loopback port or unregistered sidecar: rejected
        assert!(
            validate_window_chrome_origin(
                MAIN_WINDOW_LABEL,
                Some(&other_loopback),
                Some(&active_sidecar)
            )
            .is_err()
        );
        assert!(
            validate_window_chrome_origin(MAIN_WINDOW_LABEL, Some(&active_viewer), None).is_err()
        );

        // 4. External origin or non-http loopback: rejected
        assert!(
            validate_window_chrome_origin(
                MAIN_WINDOW_LABEL,
                Some(&external_origin),
                Some(&active_sidecar)
            )
            .is_err()
        );
        assert!(
            validate_window_chrome_origin(
                MAIN_WINDOW_LABEL,
                Some(&https_loopback),
                Some(&active_sidecar)
            )
            .is_err()
        );
        assert!(
            validate_window_chrome_origin(MAIN_WINDOW_LABEL, None, Some(&active_sidecar)).is_err()
        );

        // 5. Non-main window (e.g. hidden print window): rejected even on bundled shell or active sidecar
        assert!(
            validate_window_chrome_origin("print-report-1", Some(&bundled_tauri), None).is_err()
        );
        assert!(
            validate_window_chrome_origin(
                "print-report-1",
                Some(&active_viewer),
                Some(&active_sidecar)
            )
            .is_err()
        );
    }
}
