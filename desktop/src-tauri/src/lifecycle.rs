use crate::deeplink::{self, DeepLinkAction, DeepLinkState};
use crate::tray::is_valid_run_id;
use crate::SidecarUrlState;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;
use tauri::{AppHandle, LogicalSize, Manager, Runtime, WebviewWindow};
use tauri_plugin_window_state::StateFlags;
use url::Url;

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const DEFAULT_WINDOW_WIDTH: f64 = 1280.0;
pub const DEFAULT_WINDOW_HEIGHT: f64 = 840.0;
pub const MIN_WINDOW_WIDTH: f64 = 640.0;
pub const MIN_WINDOW_HEIGHT: f64 = 480.0;
pub const MACOS_TRAFFIC_LIGHT_X: f64 = 14.0;
pub const MACOS_TRAFFIC_LIGHT_Y: f64 = 22.0;
pub const MACOS_OVERLAY_INIT_SCRIPT: &str = r#"(function(){function apply(){var root=document.documentElement;if(!root)return false;if(location.protocol==="tauri:"||location.hostname==="tauri.localhost"){root.classList.add("is-macos-overlay");}return true;}if(!apply()){document.addEventListener("DOMContentLoaded",apply,{once:true});}})();"#;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MainWindowChromeConfig {
    pub platform: &'static str,
    pub macos_overlay_titlebar: bool,
    pub hidden_title: bool,
    pub traffic_light_position: Option<(f64, f64)>,
}

pub fn main_window_chrome_config_for(target_os: &str) -> MainWindowChromeConfig {
    match target_os {
        "macos" => MainWindowChromeConfig {
            platform: "macos",
            macos_overlay_titlebar: true,
            hidden_title: true,
            traffic_light_position: Some((MACOS_TRAFFIC_LIGHT_X, MACOS_TRAFFIC_LIGHT_Y)),
        },
        "windows" => MainWindowChromeConfig {
            platform: "windows",
            macos_overlay_titlebar: false,
            hidden_title: false,
            traffic_light_position: None,
        },
        "linux" => MainWindowChromeConfig {
            platform: "linux",
            macos_overlay_titlebar: false,
            hidden_title: false,
            traffic_light_position: None,
        },
        _ => MainWindowChromeConfig {
            platform: "other",
            macos_overlay_titlebar: false,
            hidden_title: false,
            traffic_light_position: None,
        },
    }
}

pub fn current_window_chrome_config() -> MainWindowChromeConfig {
    main_window_chrome_config_for(std::env::consts::OS)
}

pub fn window_state_flags() -> StateFlags {
    // Exclude VISIBLE and FULLSCREEN so closing to tray or quitting while hidden
    // never traps the window invisible on the next launch.
    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    HideToTray,
    AllowClose,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReopenAction {
    ShowMainWindow,
    NoOp,
}

#[derive(Debug, Default)]
pub struct AppLifecycle {
    explicit_quit: AtomicBool,
}

impl AppLifecycle {
    pub fn new() -> Self {
        Self {
            explicit_quit: AtomicBool::new(false),
        }
    }

    pub fn request_quit(&self) {
        self.explicit_quit.store(true, Ordering::SeqCst);
    }

    pub fn is_quitting(&self) -> bool {
        self.explicit_quit.load(Ordering::SeqCst)
    }

    pub fn on_close_requested(&self) -> CloseAction {
        if self.is_quitting() {
            CloseAction::AllowClose
        } else {
            CloseAction::HideToTray
        }
    }

    pub fn on_reopen(&self, has_visible_windows: bool) -> ReopenAction {
        if has_visible_windows || self.is_quitting() {
            ReopenAction::NoOp
        } else {
            ReopenAction::ShowMainWindow
        }
    }
}

pub fn format_run_url(base_url: &Url, run_id: &str) -> Url {
    let mut target = base_url.clone();
    target.set_fragment(Some(&format!("case/{run_id}")));
    target
}

pub fn format_hash_url(base_url: &Url, fragment: &str) -> Url {
    let mut target = base_url.clone();
    target.set_fragment(Some(fragment));
    target
}

pub fn resolve_hash_navigation_url(
    current_url: Option<&Url>,
    sidecar_base_url: &Url,
    fragment: &str,
) -> Url {
    if let Some(current) = current_url {
        if current.scheme() == sidecar_base_url.scheme()
            && current.host_str() == sidecar_base_url.host_str()
            && current.port_or_known_default() == sidecar_base_url.port_or_known_default()
        {
            return format_hash_url(current, fragment);
        }
    }
    format_hash_url(sidecar_base_url, fragment)
}

pub fn open_hash_in_window<R: Runtime>(app: &AppHandle<R>, fragment: &str) {
    let base_url = app
        .state::<SidecarUrlState>()
        .0
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    let current = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .and_then(|window| window.url().ok());
    if let Some(base) = base_url {
        let target = resolve_hash_navigation_url(current.as_ref(), &base, fragment);
        if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            let _ = window.navigate(target);
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        activate_macos_app();
    } else {
        show_and_focus_main_window(app);
    }
}

pub fn open_dashboard_in_window<R: Runtime>(
    app: &AppHandle<R>,
    request_id: Option<&str>,
    session_id: Option<&str>,
) {
    let fragment = match (request_id, session_id) {
        (Some(req), Some(sel)) if !req.is_empty() && !sel.is_empty() => {
            format!("dashboard/req/{req}?sel={sel}")
        }
        (Some(req), _) if !req.is_empty() => format!("dashboard/req/{req}"),
        _ => "dashboard".to_owned(),
    };
    open_hash_in_window(app, &fragment);
}

pub fn open_cases_in_window<R: Runtime>(app: &AppHandle<R>) {
    open_hash_in_window(app, "cases");
}

pub fn resolve_navigation_url(
    current_url: Option<&Url>,
    sidecar_base_url: &Url,
    run_id: &str,
) -> Url {
    if let Some(current) = current_url {
        if current.scheme() == sidecar_base_url.scheme()
            && current.host_str() == sidecar_base_url.host_str()
            && current.port_or_known_default() == sidecar_base_url.port_or_known_default()
        {
            return format_run_url(current, run_id);
        }
    }
    format_run_url(sidecar_base_url, run_id)
}

pub fn is_valid_window_dimensions(logical_width: f64, logical_height: f64) -> bool {
    logical_width.is_finite()
        && logical_height.is_finite()
        && logical_width >= MIN_WINDOW_WIDTH
        && logical_height >= MIN_WINDOW_HEIGHT
}

pub fn ensure_valid_window_size<R: Runtime>(window: &WebviewWindow<R>) {
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let valid = window
        .inner_size()
        .map(|size| {
            let logical_w = f64::from(size.width) / scale;
            let logical_h = f64::from(size.height) / scale;
            is_valid_window_dimensions(logical_w, logical_h)
        })
        .unwrap_or(false);

    if !valid {
        let _ = window.set_size(LogicalSize::new(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT));
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunClickAction {
    NavigateAndShow(Url),
    ShowMainWindowOnly,
    IgnoreInvalidRunId,
}

pub fn resolve_run_click_target(
    current_url: Option<&Url>,
    sidecar_base_url: Option<&Url>,
    run_id: &str,
) -> RunClickAction {
    if !is_valid_run_id(run_id) {
        return RunClickAction::IgnoreInvalidRunId;
    }
    match sidecar_base_url {
        Some(base_url) => {
            RunClickAction::NavigateAndShow(resolve_navigation_url(current_url, base_url, run_id))
        }
        None => RunClickAction::ShowMainWindowOnly,
    }
}

#[cfg(target_os = "macos")]
fn activate_macos_app() {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;

    if let Some(mtm) = MainThreadMarker::new() {
        let app = NSApplication::sharedApplication(mtm);
        #[allow(deprecated)]
        app.activateIgnoringOtherApps(true);
    }
}

#[cfg(not(target_os = "macos"))]
fn activate_macos_app() {}

pub fn show_and_focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    activate_macos_app();
}

/// Shared helper used by both the menubar tray and native notification click handlers
/// to bring the main window to the foreground (even when hidden in tray) and open a
/// specific run (`#case/<run_id>`).
pub fn open_run_in_window<R: Runtime>(app: &AppHandle<R>, run_id: &str) {
    let base_url = app
        .state::<SidecarUrlState>()
        .0
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    let current = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .and_then(|window| window.url().ok());

    match resolve_run_click_target(current.as_ref(), base_url.as_ref(), run_id) {
        RunClickAction::NavigateAndShow(target) => {
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                let _ = window.navigate(target);
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            activate_macos_app();
        }
        RunClickAction::ShowMainWindowOnly => {
            // Sidecar is not ready yet: queue the valid run target so the readiness
            // transition navigates directly to `#case/<run_id>` (or dispatch immediately
            // if readiness completed concurrently).
            if let Some(action) = app.state::<DeepLinkState>().record_or_dispatch(
                DeepLinkAction::OpenRun(run_id.to_owned()),
                Instant::now(),
            ) {
                deeplink::dispatch_action_now(app, action);
            } else {
                show_and_focus_main_window(app);
            }
        }
        RunClickAction::IgnoreInvalidRunId => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_hides_to_tray_until_explicit_quit() {
        let lifecycle = AppLifecycle::new();
        assert!(!lifecycle.is_quitting());
        assert_eq!(lifecycle.on_close_requested(), CloseAction::HideToTray);
        assert_eq!(lifecycle.on_reopen(false), ReopenAction::ShowMainWindow);
        assert_eq!(lifecycle.on_reopen(true), ReopenAction::NoOp);

        lifecycle.request_quit();
        assert!(lifecycle.is_quitting());
        assert_eq!(lifecycle.on_close_requested(), CloseAction::AllowClose);
        assert_eq!(lifecycle.on_reopen(false), ReopenAction::NoOp);
    }

    #[test]
    fn formats_viewer_case_hash_url() {
        let base = Url::parse("http://127.0.0.1:43123/").unwrap();
        let url = format_run_url(&base, "11111111-1111-4111-8111-111111111111");
        assert_eq!(
            url.as_str(),
            "http://127.0.0.1:43123/#case/11111111-1111-4111-8111-111111111111"
        );
    }

    #[test]
    fn preserves_same_origin_query_when_navigating_to_run() {
        let base = Url::parse("http://127.0.0.1:43123/").unwrap();
        let current = Url::parse("http://127.0.0.1:43123/?lang=ko#targets/app").unwrap();
        let resolved = resolve_navigation_url(
            Some(&current),
            &base,
            "22222222-2222-4222-8222-222222222222",
        );
        assert_eq!(
            resolved.as_str(),
            "http://127.0.0.1:43123/?lang=ko#case/22222222-2222-4222-8222-222222222222"
        );
    }

    #[test]
    fn falls_back_to_sidecar_base_url_for_other_origin() {
        let base = Url::parse("http://127.0.0.1:43123/").unwrap();
        let other = Url::parse("http://127.0.0.1:9999/?lang=ja").unwrap();
        let resolved = resolve_navigation_url(
            Some(&other),
            &base,
            "33333333-3333-4333-8333-333333333333",
        );
        assert_eq!(
            resolved.as_str(),
            "http://127.0.0.1:43123/#case/33333333-3333-4333-8333-333333333333"
        );
    }

    #[test]
    fn window_state_flags_exclude_visible_and_fullscreen() {
        let flags = window_state_flags();
        assert!(flags.contains(StateFlags::SIZE));
        assert!(flags.contains(StateFlags::POSITION));
        assert!(flags.contains(StateFlags::MAXIMIZED));
        assert!(!flags.contains(StateFlags::VISIBLE));
        assert!(!flags.contains(StateFlags::FULLSCREEN));
    }

    #[test]
    fn validates_window_dimensions_against_minimums() {
        assert!(!is_valid_window_dimensions(0.0, 0.0));
        assert!(!is_valid_window_dimensions(639.0, 480.0));
        assert!(!is_valid_window_dimensions(640.0, 479.0));
        assert!(!is_valid_window_dimensions(f64::NAN, 600.0));
        assert!(is_valid_window_dimensions(640.0, 480.0));
        assert!(is_valid_window_dimensions(1280.0, 840.0));
    }

    #[test]
    fn resolves_notification_and_tray_run_click_targets() {
        let base = Url::parse("http://127.0.0.1:43123/").unwrap();
        let current = Url::parse("http://127.0.0.1:43123/?lang=ja#case/00000000-0000-4000-8000-000000000000").unwrap();
        let run_id = "11111111-1111-4111-8111-111111111111";

        assert_eq!(
            resolve_run_click_target(Some(&current), Some(&base), run_id),
            RunClickAction::NavigateAndShow(
                Url::parse("http://127.0.0.1:43123/?lang=ja#case/11111111-1111-4111-8111-111111111111")
                    .unwrap()
            )
        );
        assert_eq!(
            resolve_run_click_target(None, Some(&base), run_id),
            RunClickAction::NavigateAndShow(
                Url::parse("http://127.0.0.1:43123/#case/11111111-1111-4111-8111-111111111111")
                    .unwrap()
            )
        );
        assert_eq!(
            resolve_run_click_target(None, None, run_id),
            RunClickAction::ShowMainWindowOnly
        );
        assert_eq!(
            resolve_run_click_target(Some(&current), Some(&base), "../escape"),
            RunClickAction::IgnoreInvalidRunId
        );
    }

    #[test]
    fn enables_overlay_titlebar_and_hidden_title_only_on_macos() {
        let mac = main_window_chrome_config_for("macos");
        assert_eq!(mac.platform, "macos");
        assert!(mac.macos_overlay_titlebar);
        assert!(mac.hidden_title);
        assert_eq!(
            mac.traffic_light_position,
            Some((MACOS_TRAFFIC_LIGHT_X, MACOS_TRAFFIC_LIGHT_Y))
        );

        for (os, expected_platform) in [
            ("windows", "windows"),
            ("linux", "linux"),
            ("freebsd", "other"),
        ] {
            let cfg = main_window_chrome_config_for(os);
            assert_eq!(cfg.platform, expected_platform);
            assert!(!cfg.macos_overlay_titlebar);
            assert!(!cfg.hidden_title);
            assert_eq!(cfg.traffic_light_position, None);
        }
    }
}
