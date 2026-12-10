mod cli_install;
mod deeplink;
mod export;
mod lifecycle;
mod notifications;
mod sidecar;
mod startup;
mod tray;
mod updater;
mod watcher;

use deeplink::DeepLinkState;
use export::ExportState;

use lifecycle::{
    AppLifecycle, CloseAction, ReopenAction, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH,
    MAIN_WINDOW_LABEL, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH,
};
use notifications::NotificationState;
use sidecar::{resolve_assets_dir, resolve_sidecar_path, SidecarProcess, SidecarState};
use startup::{
    is_bundled_shell_url, PendingViewerTransition, SidecarReadyOutcome, StartupCoordinator,
    StartupStatus, SHELL_READY_FALLBACK_POLL, SHELL_READY_FALLBACK_TIMEOUT, STARTUP_STATE_EVENT,
};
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
use url::Url;
use watcher::RunsWatcherState;

pub const AUTOSTART_CHANGED_EVENT: &str = "alibai://autostart-changed";

pub(crate) struct SidecarUrlState(pub Mutex<Option<Url>>);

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
    let app_handle = app.clone();

    std::thread::spawn(move || {
        let result = (|| -> Result<(SidecarProcess, Url), String> {
            let sidecar_bin = resolve_sidecar_path()?;
            let assets_dir = resolve_assets_dir(resource_dir.as_deref());
            let (sidecar, ready) = SidecarProcess::spawn_cancellable(
                &sidecar_bin,
                assets_dir.as_deref(),
                port,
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
        .manage(StartupCoordinator::new())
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
            get_startup_state,
            mark_startup_shell_ready,
            retry_sidecar_startup,
            quit_desktop_app,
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

            let window = WebviewWindowBuilder::new(
                app,
                MAIN_WINDOW_LABEL,
                WebviewUrl::App("index.html".into()),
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
            if let Ok(initial_shell_url) = window.url() {
                eprintln!("[alibai-desktop] startup shell opened at {initial_shell_url}");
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
                        // Release the shell-ready gate when the user hides the startup window
                        // so macOS rAF pausing does not delay background viewer navigation.
                        if let Some(transition) =
                            app_handle.state::<StartupCoordinator>().mark_shell_ready()
                        {
                            schedule_viewer_transition(&app_handle, transition);
                        }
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
