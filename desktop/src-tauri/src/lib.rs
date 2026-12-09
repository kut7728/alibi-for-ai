mod cli_install;
mod deeplink;
mod export;
mod lifecycle;
mod notifications;
mod sidecar;
mod tray;
mod updater;
mod watcher;

use deeplink::{DeepLinkAction, DeepLinkState};
use export::ExportState;

use lifecycle::{
    AppLifecycle, CloseAction, ReopenAction, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH,
    MAIN_WINDOW_LABEL, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH,
};
use notifications::NotificationState;
use sidecar::{resolve_assets_dir, resolve_sidecar_path, SidecarProcess};
use std::sync::Mutex;
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager, RunEvent, Runtime, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt as AutostartManagerExt};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_window_state::{AppHandleExt as WindowStateAppExt, WindowExt as WindowStateExt};
use tray::TrayMenuState;
use url::Url;
use watcher::RunsWatcherState;

pub const AUTOSTART_CHANGED_EVENT: &str = "alibai://autostart-changed";

struct SidecarState(Mutex<Option<SidecarProcess>>);

impl SidecarState {
    fn shutdown(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut proc) = guard.take() {
                proc.shutdown();
            }
        }
    }
}

pub(crate) struct SidecarUrlState(pub Mutex<Option<Url>>);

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

#[tauri::command]
fn get_autostart_enabled(app: AppHandle) -> Result<bool, String> {
    app.autolaunch()
        .is_enabled()
        .map_err(|err| format!("Failed to read launch at login state: {err}"))
}

#[tauri::command]
fn set_autostart_enabled(app: AppHandle, enabled: bool) -> Result<bool, String> {
    set_autostart_state(&app, enabled)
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
        .manage(SidecarState(Mutex::new(None)))
        .manage(SidecarUrlState(Mutex::new(None)))
        .manage(AppLifecycle::new())
        .manage(TrayMenuState::default())
        .manage(NotificationState::default())
        .manage(ExportState::default())
        .manage(DeepLinkState::default())
        .manage(updater::UpdaterState::default())
        .manage(RunsWatcherState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            get_autostart_enabled,
            set_autostart_enabled,
            export::print_report_html,
            export::reveal_in_finder
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Regular);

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

            let sidecar_bin = resolve_sidecar_path()?;
            let resource_dir = app.path().resource_dir().ok();
            let assets_dir = resolve_assets_dir(resource_dir.as_deref());
            let (sidecar, ready) =
                SidecarProcess::spawn(&sidecar_bin, assets_dir.as_deref(), configured_port())?;
            let url = ready.parsed_url()?;

            eprintln!(
                "[alibai-desktop] sidecar pid={} listening at {}",
                sidecar.pid(),
                url
            );

            {
                let state = app.state::<SidecarState>();
                let mut guard = state
                    .0
                    .lock()
                    .map_err(|_| "Failed to lock sidecar state".to_string())?;
                *guard = Some(sidecar);
            }
            {
                let url_state = app.state::<SidecarUrlState>();
                let mut guard = url_state
                    .0
                    .lock()
                    .map_err(|_| "Failed to lock sidecar URL state".to_string())?;
                *guard = Some(url.clone());
            }

            let initial_pending = app.state::<DeepLinkState>().peek_pending();
            let initial_url = match &initial_pending {
                Some(DeepLinkAction::OpenRun(run_id)) => lifecycle::format_run_url(&url, run_id),
                _ => url.clone(),
            };

            let window = WebviewWindowBuilder::new(
                app,
                MAIN_WINDOW_LABEL,
                WebviewUrl::External(initial_url),
            )
            .title("Alibai")
            .inner_size(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT)
            .min_inner_size(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
            .visible(false)
            .on_download(|webview, event| export::handle_download_event(&webview, event))
            .build()?;

            let _ = window.restore_state(lifecycle::window_state_flags());
            lifecycle::ensure_valid_window_size(&window);
            let _ = window.show();
            let _ = window.set_focus();

            if let Some(pending) = app
                .state::<DeepLinkState>()
                .mark_ready_and_take_pending(Instant::now())
            {
                if initial_pending.as_ref() != Some(&pending) {
                    deeplink::dispatch_action_now(app.handle(), pending);
                }
            }

            let app_handle = app.handle().clone();
            let window_for_events = window.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if app_handle.state::<AppLifecycle>().on_close_requested()
                        == CloseAction::HideToTray
                    {
                        let _ = app_handle.save_window_state(lifecycle::window_state_flags());
                        api.prevent_close();
                        let _ = window_for_events.hide();
                    }
                }
                WindowEvent::Focused(true) => {
                    let _ = tray::refresh_recent_cases(&app_handle);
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
            app_handle.state::<AppLifecycle>().request_quit();
        }
        RunEvent::Exit => {
            app_handle.state::<RunsWatcherState>().shutdown();
            app_handle.state::<SidecarState>().shutdown();
        }
        _ => {}
    });
}
