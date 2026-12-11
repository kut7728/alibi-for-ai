use crate::desktop_prefs::{load_desktop_prefs, update_desktop_prefs};
use crate::lifecycle::{AppLifecycle, MAIN_WINDOW_LABEL};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

pub const UPDATER_DISABLE_ENV: &str = "ALIBAI_DESKTOP_DISABLE_UPDATER";
pub const UPDATER_STATUS_EVENT: &str = "alibai://updater-status";
#[cfg_attr(not(test), allow(dead_code))]
pub const DEFAULT_UPDATER_ENDPOINT: &str =
    "https://github.com/kut7728/alibi-for-ai/releases/download/desktop-latest/latest.json";

const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(5);
const MIN_PUBKEY_LEN: usize = 16;
const MAX_RELEASE_NOTES_CHARS: usize = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdaterPhase {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Installing,
    Error,
    Unconfigured,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UpdaterOperation {
    Checking,
    Installing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterStatusSnapshot {
    pub phase: UpdaterPhase,
    pub current_version: String,
    pub available_version: Option<String>,
    pub release_notes: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub last_checked_at: Option<String>,
    pub auto_check_enabled: bool,
    pub configured: bool,
    pub error: Option<String>,
}

impl UpdaterStatusSnapshot {
    pub fn initial(
        current_version: String,
        configured: bool,
        auto_check_enabled: bool,
        last_checked_at: Option<String>,
    ) -> Self {
        Self {
            phase: if configured {
                UpdaterPhase::Idle
            } else {
                UpdaterPhase::Unconfigured
            },
            current_version,
            available_version: None,
            release_notes: None,
            downloaded_bytes: 0,
            total_bytes: None,
            last_checked_at,
            auto_check_enabled,
            configured,
            error: None,
        }
    }
}

#[derive(Default)]
struct UpdaterRuntimeData {
    active_op: Option<UpdaterOperation>,
    snapshot: Option<UpdaterStatusSnapshot>,
    pending_update: Option<Update>,
}

/// Shared concurrency coordinator for BOTH update checks (Settings, tray, startup)
/// and update installation (`download_and_install`) so checks and installs never overlap.
#[derive(Default)]
pub struct UpdaterState {
    runtime: Arc<Mutex<UpdaterRuntimeData>>,
}

struct UpdaterOpGuard {
    runtime: Arc<Mutex<UpdaterRuntimeData>>,
}

impl Drop for UpdaterOpGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.runtime.lock() {
            guard.active_op = None;
        }
    }
}

impl UpdaterState {
    fn try_acquire_check(&self) -> Option<UpdaterOpGuard> {
        let mut guard = self.runtime.lock().ok()?;
        if guard.active_op.is_some() {
            return None;
        }
        guard.active_op = Some(UpdaterOperation::Checking);
        Some(UpdaterOpGuard {
            runtime: Arc::clone(&self.runtime),
        })
    }

    fn try_acquire_install(&self) -> Result<(UpdaterOpGuard, Update), String> {
        let mut guard = self
            .runtime
            .lock()
            .map_err(|_| "Updater state lock poisoned.".to_owned())?;
        match guard.active_op {
            Some(UpdaterOperation::Installing) => {
                return Err("An update installation is already in progress.".to_owned());
            }
            Some(UpdaterOperation::Checking) => {
                return Err("An update check is currently in progress.".to_owned());
            }
            None => {}
        }
        let Some(update) = guard.pending_update.take() else {
            return Err("No available update is pending installation.".to_owned());
        };
        guard.active_op = Some(UpdaterOperation::Installing);
        Ok((
            UpdaterOpGuard {
                runtime: Arc::clone(&self.runtime),
            },
            update,
        ))
    }

    #[cfg(test)]
    fn try_acquire_install_lock_for_test(&self) -> Result<UpdaterOpGuard, String> {
        let mut guard = self
            .runtime
            .lock()
            .map_err(|_| "Updater state lock poisoned.".to_owned())?;
        if guard.active_op.is_some() {
            return Err("Another updater operation is already in progress.".to_owned());
        }
        guard.active_op = Some(UpdaterOperation::Installing);
        Ok(UpdaterOpGuard {
            runtime: Arc::clone(&self.runtime),
        })
    }

    pub fn is_installing(&self) -> bool {
        self.runtime
            .lock()
            .map(|guard| guard.active_op == Some(UpdaterOperation::Installing))
            .unwrap_or(false)
    }

    fn snapshot_or_init(
        &self,
        current_version: String,
        configured: bool,
        auto_check_enabled: bool,
        last_checked_at: Option<String>,
    ) -> UpdaterStatusSnapshot {
        let Ok(mut guard) = self.runtime.lock() else {
            return UpdaterStatusSnapshot::initial(
                current_version,
                configured,
                auto_check_enabled,
                last_checked_at,
            );
        };
        let snapshot = guard.snapshot.get_or_insert_with(|| {
            UpdaterStatusSnapshot::initial(
                current_version.clone(),
                configured,
                auto_check_enabled,
                last_checked_at.clone(),
            )
        });
        snapshot.current_version = current_version;
        snapshot.configured = configured;
        snapshot.auto_check_enabled = auto_check_enabled;
        if snapshot.last_checked_at.is_none() {
            snapshot.last_checked_at = last_checked_at;
        }
        if !configured && snapshot.phase == UpdaterPhase::Idle {
            snapshot.phase = UpdaterPhase::Unconfigured;
        }
        snapshot.clone()
    }

    fn update_snapshot<F>(&self, fallback: UpdaterStatusSnapshot, mutate: F) -> UpdaterStatusSnapshot
    where
        F: FnOnce(&mut UpdaterStatusSnapshot),
    {
        let Ok(mut guard) = self.runtime.lock() else {
            let mut copy = fallback;
            mutate(&mut copy);
            return copy;
        };
        let snap = guard.snapshot.get_or_insert(fallback);
        mutate(snap);
        snap.clone()
    }

    fn store_pending_update(&self, update: Option<Update>) {
        if let Ok(mut guard) = self.runtime.lock() {
            guard.pending_update = update;
        }
    }
}

fn now_iso_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_seconds_iso(secs)
}

fn format_unix_seconds_iso(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

pub fn is_updater_configured(pubkey: Option<&str>) -> bool {
    let Some(raw) = pubkey else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed.len() < MIN_PUBKEY_LEN {
        return false;
    }
    if trimmed.chars().any(char::is_whitespace) {
        return false;
    }
    if trimmed.starts_with('<') || trimmed.ends_with('>') {
        return false;
    }

    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "todo"
            | "placeholder"
            | "replace_me"
            | "change_me"
            | "your_public_key"
            | "your_pubkey"
            | "unset"
            | "none"
    ) || lower.contains("placeholder")
        || lower.contains("replace_me")
        || lower.contains("your_public_key")
    {
        return false;
    }

    trimmed.is_ascii()
}

pub fn is_valid_updater_endpoint(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Ok(url) = Url::parse(trimmed) else {
        return false;
    };
    url.scheme() == "https" && url.host_str().is_some() && url.path().len() > 1
}

pub fn is_updater_ready(pubkey: Option<&str>, endpoints: &[String]) -> bool {
    is_updater_configured(pubkey)
        && !endpoints.is_empty()
        && endpoints.iter().all(|url| is_valid_updater_endpoint(url))
}

pub fn parse_desktop_release_version(tag: &str) -> Option<&str> {
    let version = tag.strip_prefix("desktop-v")?;
    if is_valid_semver_version(version) {
        Some(version)
    } else {
        None
    }
}

pub fn normalize_display_version(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(version) = parse_desktop_release_version(trimmed) {
        return version;
    }
    if let Some(version) = trimmed.strip_prefix('v') {
        if is_valid_semver_version(version) {
            return version;
        }
    }
    trimmed
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn is_desktop_release_tag(tag: &str) -> bool {
    parse_desktop_release_version(tag).is_some()
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn is_npm_release_tag(tag: &str) -> bool {
    tag.starts_with('v')
        && !tag.starts_with("desktop-v")
        && tag.strip_prefix('v').is_some_and(is_valid_semver_version)
}

fn is_valid_semver_version(version: &str) -> bool {
    if version.is_empty() || version.chars().any(char::is_whitespace) {
        return false;
    }
    let core = version.split(['-', '+']).next().unwrap_or_default();
    let mut parts = core.split('.');
    let Some(major) = parts.next() else {
        return false;
    };
    let Some(minor) = parts.next() else {
        return false;
    };
    let Some(patch) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    [major, minor, patch]
        .iter()
        .all(|segment| !segment.is_empty() && segment.bytes().all(|b| b.is_ascii_digit()))
}

pub fn startup_update_check_disabled() -> bool {
    is_disable_flag_set(std::env::var(UPDATER_DISABLE_ENV).ok().as_deref())
}

pub fn is_disable_flag_set(raw: Option<&str>) -> bool {
    matches!(
        raw.map(|value| value.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes")
    )
}

pub fn configured_pubkey<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("pubkey"))
        .and_then(|value| value.as_str())
        .map(|value| value.trim().to_owned())
}

pub fn configured_endpoints<R: Runtime>(app: &AppHandle<R>) -> Vec<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("endpoints"))
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(|s| s.trim().to_owned()))
                .collect()
        })
        .unwrap_or_default()
}

fn emit_updater_status<R: Runtime>(app: &AppHandle<R>, snapshot: &UpdaterStatusSnapshot) {
    let _ = app.emit_to(MAIN_WINDOW_LABEL, UPDATER_STATUS_EVENT, snapshot);
}

pub fn current_updater_snapshot<R: Runtime>(app: &AppHandle<R>) -> UpdaterStatusSnapshot {
    let prefs = load_desktop_prefs();
    let configured = is_updater_ready(configured_pubkey(app).as_deref(), &configured_endpoints(app));
    let current_version = app.package_info().version.to_string();
    app.state::<UpdaterState>().snapshot_or_init(
        current_version,
        configured,
        prefs.auto_check_updates,
        prefs.last_update_check_at,
    )
}

pub fn set_auto_check_updates<R: Runtime>(
    app: &AppHandle<R>,
    enabled: bool,
) -> Result<UpdaterStatusSnapshot, String> {
    update_desktop_prefs(|prefs| {
        prefs.auto_check_updates = enabled;
    })?;
    let fallback = current_updater_snapshot(app);
    let updated = app.state::<UpdaterState>().update_snapshot(fallback, |snap| {
        snap.auto_check_enabled = enabled;
    });
    emit_updater_status(app, &updated);
    Ok(updated)
}

/// Non-blocking IPC update check triggered from Settings -> Updates tab or menubar tray.
/// Serialized with `install_available_update_via_ipc` under one shared lock so an in-flight
/// download/install is never overwritten or duplicated.
pub fn check_for_updates_via_ipc<R: Runtime>(app: &AppHandle<R>) -> UpdaterStatusSnapshot {
    let fallback = current_updater_snapshot(app);
    if !fallback.configured {
        let snap = app.state::<UpdaterState>().update_snapshot(fallback, |s| {
            s.phase = UpdaterPhase::Unconfigured;
            s.error = Some(
                "Automatic updates are not configured in this build (missing updater signing key)."
                    .to_owned(),
            );
        });
        emit_updater_status(app, &snap);
        return snap;
    }

    let Some(guard) = app.state::<UpdaterState>().try_acquire_check() else {
        // Another check or an active download/install is already in progress: preserve its status.
        return current_updater_snapshot(app);
    };

    let checking = app
        .state::<UpdaterState>()
        .update_snapshot(fallback.clone(), |s| {
            s.phase = UpdaterPhase::Checking;
            s.error = None;
            s.downloaded_bytes = 0;
            s.total_bytes = None;
        });
    emit_updater_status(app, &checking);

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let _guard = guard;
        let checked_at = now_iso_utc();
        let _ = update_desktop_prefs(|prefs| {
            prefs.last_update_check_at = Some(checked_at.clone());
        });

        let updater = match app_handle.updater() {
            Ok(u) => u,
            Err(err) => {
                let snap = app_handle.state::<UpdaterState>().update_snapshot(
                    current_updater_snapshot(&app_handle),
                    |s| {
                        s.phase = UpdaterPhase::Error;
                        s.last_checked_at = Some(checked_at.clone());
                        s.error = Some(err.to_string());
                    },
                );
                emit_updater_status(&app_handle, &snap);
                return;
            }
        };

        match updater.check().await {
            Ok(Some(update)) => {
                let available_version = normalize_display_version(&update.version).to_owned();
                let notes = update.body.clone();
                app_handle
                    .state::<UpdaterState>()
                    .store_pending_update(Some(update));
                let snap = app_handle.state::<UpdaterState>().update_snapshot(
                    current_updater_snapshot(&app_handle),
                    |s| {
                        s.phase = UpdaterPhase::Available;
                        s.available_version = Some(available_version);
                        s.release_notes = notes;
                        s.last_checked_at = Some(checked_at.clone());
                        s.error = None;
                    },
                );
                emit_updater_status(&app_handle, &snap);
            }
            Ok(None) => {
                app_handle.state::<UpdaterState>().store_pending_update(None);
                let snap = app_handle.state::<UpdaterState>().update_snapshot(
                    current_updater_snapshot(&app_handle),
                    |s| {
                        s.phase = UpdaterPhase::UpToDate;
                        s.available_version = None;
                        s.release_notes = None;
                        s.last_checked_at = Some(checked_at.clone());
                        s.error = None;
                    },
                );
                emit_updater_status(&app_handle, &snap);
            }
            Err(err) => {
                let snap = app_handle.state::<UpdaterState>().update_snapshot(
                    current_updater_snapshot(&app_handle),
                    |s| {
                        s.phase = UpdaterPhase::Error;
                        s.last_checked_at = Some(checked_at.clone());
                        s.error = Some(err.to_string());
                    },
                );
                emit_updater_status(&app_handle, &snap);
            }
        }
    });

    checking
}

/// Downloads, verifies signature, installs the pending update, and restarts Alibai.
/// Holds the shared updater operation lock for the entire download + install lifecycle,
/// releasing it cleanly on error so retries succeed.
pub fn install_available_update_via_ipc<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<UpdaterStatusSnapshot, String> {
    let (guard, update) = app.state::<UpdaterState>().try_acquire_install()?;

    let downloading = app.state::<UpdaterState>().update_snapshot(
        current_updater_snapshot(app),
        |s| {
            s.phase = UpdaterPhase::Downloading;
            s.downloaded_bytes = 0;
            s.total_bytes = None;
            s.error = None;
        },
    );
    emit_updater_status(app, &downloading);

    let app_handle = app.clone();
    let display_version = normalize_display_version(&update.version).to_owned();
    tauri::async_runtime::spawn(async move {
        let _guard = guard;
        let progress_app = app_handle.clone();
        let finish_app = app_handle.clone();
        match update
            .download_and_install(
                move |chunk_length, content_length| {
                    let snap = progress_app.state::<UpdaterState>().update_snapshot(
                        current_updater_snapshot(&progress_app),
                        |s| {
                            s.phase = UpdaterPhase::Downloading;
                            s.downloaded_bytes =
                                s.downloaded_bytes.saturating_add(chunk_length as u64);
                            if content_length.is_some() {
                                s.total_bytes = content_length;
                            }
                        },
                    );
                    emit_updater_status(&progress_app, &snap);
                },
                move || {
                    let snap = finish_app.state::<UpdaterState>().update_snapshot(
                        current_updater_snapshot(&finish_app),
                        |s| {
                            s.phase = UpdaterPhase::Installing;
                        },
                    );
                    emit_updater_status(&finish_app, &snap);
                },
            )
            .await
        {
            Ok(()) => {
                eprintln!("[alibai-desktop] update v{display_version} verified; restarting");
                app_handle.state::<AppLifecycle>().request_quit();
                app_handle.restart();
            }
            Err(err) => {
                eprintln!("[alibai-desktop] update install failed: {err}");
                let snap = app_handle.state::<UpdaterState>().update_snapshot(
                    current_updater_snapshot(&app_handle),
                    |s| {
                        s.phase = UpdaterPhase::Error;
                        s.error = Some(err.to_string());
                    },
                );
                emit_updater_status(&app_handle, &snap);
            }
        }
    });

    Ok(downloading)
}

#[allow(dead_code)]
pub fn format_update_prompt(
    current_version: &str,
    new_version: &str,
    release_notes: Option<&str>,
) -> String {
    let current = normalize_display_version(current_version);
    let next = normalize_display_version(new_version);
    let mut message = format!("Alibai v{next} is available (you currently have v{current}).");

    if let Some(notes) = release_notes
        .map(str::trim)
        .filter(|notes| !notes.is_empty())
    {
        let clipped = if notes.chars().count() > MAX_RELEASE_NOTES_CHARS {
            let prefix: String = notes.chars().take(MAX_RELEASE_NOTES_CHARS - 1).collect();
            format!("{}…", prefix.trim_end())
        } else {
            notes.to_owned()
        };
        message.push_str("\n\nRelease notes:\n");
        message.push_str(&clipped);
    }

    message.push_str("\n\nDownload, verify signature, and restart Alibai to install?");
    message
}

#[allow(dead_code)]
fn show_message<R: Runtime>(
    app: &AppHandle<R>,
    kind: MessageDialogKind,
    title: impl Into<String>,
    message: impl Into<String>,
) {
    app.dialog()
        .message(message.into())
        .title(title.into())
        .kind(kind)
        .show(|_| {});
}

#[allow(dead_code)]
fn prompt_and_install_update<R: Runtime>(app: AppHandle<R>, update: Update) {
    let current_version = app.package_info().version.to_string();
    let new_version = update.version.clone();
    let prompt = format_update_prompt(&current_version, &new_version, update.body.as_deref());

    let app_for_install = app.clone();
    app.dialog()
        .message(prompt)
        .title("Update Available")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Install & Restart".to_owned(),
            "Later".to_owned(),
        ))
        .show(move |confirmed| {
            if !confirmed {
                return;
            }
            let app_handle = app_for_install.clone();
            app_handle
                .state::<UpdaterState>()
                .store_pending_update(Some(update));
            if let Err(err) = install_available_update_via_ipc(&app_handle) {
                show_message(&app_handle, MessageDialogKind::Error, "Update Failed", err);
            }
        });
}

#[allow(dead_code)]
pub fn check_for_updates_interactive<R: Runtime>(app: &AppHandle<R>) {
    let pubkey = configured_pubkey(app);
    let endpoints = configured_endpoints(app);
    if !is_updater_ready(pubkey.as_deref(), &endpoints) {
        show_message(
            app,
            MessageDialogKind::Info,
            "Updates Not Configured",
            "Automatic updates are disabled in this build because the updater signing public key is not configured yet.\n\nDownload signed releases from GitHub Releases or set plugins.updater.pubkey before building a release.",
        );
        return;
    }

    let Some(guard) = app.state::<UpdaterState>().try_acquire_check() else {
        eprintln!("[alibai-desktop] updater busy (check or install already in progress)");
        return;
    };

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let _guard = guard;
        let current_version = app_handle.package_info().version.to_string();

        let updater = match app_handle.updater() {
            Ok(updater) => updater,
            Err(err) => {
                eprintln!("[alibai-desktop] failed to initialize updater: {err}");
                show_message(
                    &app_handle,
                    MessageDialogKind::Error,
                    "Update Check Failed",
                    format!("Could not initialize the updater.\n\n{err}"),
                );
                return;
            }
        };

        match updater.check().await {
            Ok(Some(update)) => {
                prompt_and_install_update(app_handle, update);
            }
            Ok(None) => {
                show_message(
                    &app_handle,
                    MessageDialogKind::Info,
                    "Alibai Is Up to Date",
                    format!("Alibai v{current_version} is currently the latest version."),
                );
            }
            Err(err) => {
                eprintln!("[alibai-desktop] update check failed: {err}");
                show_message(
                    &app_handle,
                    MessageDialogKind::Error,
                    "Update Check Failed",
                    format!("Could not check for updates right now.\n\n{err}"),
                );
            }
        }
    });
}

pub fn spawn_startup_update_check<R: Runtime>(app: &AppHandle<R>) {
    if startup_update_check_disabled() {
        eprintln!("[alibai-desktop] startup update check disabled via {UPDATER_DISABLE_ENV}");
        return;
    }

    if !load_desktop_prefs().auto_check_updates {
        eprintln!("[alibai-desktop] startup update check disabled by user preference");
        return;
    }

    let pubkey = configured_pubkey(app);
    let endpoints = configured_endpoints(app);
    if !is_updater_ready(pubkey.as_deref(), &endpoints) {
        return;
    }

    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(STARTUP_CHECK_DELAY);

        tauri::async_runtime::spawn(async move {
            let Some(guard) = app_handle.state::<UpdaterState>().try_acquire_check() else {
                return;
            };
            let _guard = guard;

            let updater = match app_handle.updater() {
                Ok(updater) => updater,
                Err(err) => {
                    eprintln!("[alibai-desktop] startup updater init failed: {err}");
                    return;
                }
            };

            let checked_at = now_iso_utc();
            match updater.check().await {
                Ok(Some(update)) => {
                    let available_version = normalize_display_version(&update.version).to_owned();
                    let notes = update.body.clone();
                    app_handle
                        .state::<UpdaterState>()
                        .store_pending_update(Some(update));
                    let snap = app_handle.state::<UpdaterState>().update_snapshot(
                        current_updater_snapshot(&app_handle),
                        |s| {
                            s.phase = UpdaterPhase::Available;
                            s.available_version = Some(available_version);
                            s.release_notes = notes;
                            s.last_checked_at = Some(checked_at.clone());
                            s.error = None;
                        },
                    );
                    let _ = update_desktop_prefs(|prefs| {
                        prefs.last_update_check_at = Some(checked_at);
                    });
                    emit_updater_status(&app_handle, &snap);
                }
                Ok(None) => {
                    let snap = app_handle.state::<UpdaterState>().update_snapshot(
                        current_updater_snapshot(&app_handle),
                        |s| {
                            s.phase = UpdaterPhase::UpToDate;
                            s.available_version = None;
                            s.release_notes = None;
                            s.last_checked_at = Some(checked_at.clone());
                            s.error = None;
                        },
                    );
                    let _ = update_desktop_prefs(|prefs| {
                        prefs.last_update_check_at = Some(checked_at);
                    });
                    emit_updater_status(&app_handle, &snap);
                }
                Err(err) => {
                    eprintln!("[alibai-desktop] background update check skipped: {err}");
                }
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_whitespace_and_placeholder_pubkeys() {
        assert!(!is_updater_configured(None));
        assert!(!is_updater_configured(Some("")));
        assert!(!is_updater_configured(Some("   \n\t  ")));
        assert!(!is_updater_configured(Some("short")));
        assert!(!is_updater_configured(Some("<YOUR_TAURI_PUBLIC_KEY>")));
        assert!(!is_updater_configured(Some("PLACEHOLDER_PUBKEY_VALUE")));
        assert!(!is_updater_configured(Some("key with spaces in middle")));
        assert!(!is_updater_configured(Some("YOUR_PUBLIC_KEY_HERE")));
    }

    #[test]
    fn accepts_realistic_base64_minisign_pubkey() {
        let sample_pubkey =
            "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDAxMjM0NTY3ODlBQkNERUYKUldURVNU";
        assert!(is_updater_configured(Some(sample_pubkey)));
        assert!(is_updater_configured(Some(&format!("  {sample_pubkey}\n"))));
    }

    #[test]
    fn validates_updater_endpoints_and_readiness() {
        assert!(is_valid_updater_endpoint(DEFAULT_UPDATER_ENDPOINT));
        assert!(!is_valid_updater_endpoint(""));
        assert!(!is_valid_updater_endpoint(
            "http://github.com/kut7728/alibi-for-ai/releases/download/desktop-latest/latest.json"
        ));
        assert!(!is_valid_updater_endpoint("https://example.com"));
        assert!(!is_valid_updater_endpoint("https://example.com/"));
        assert!(!is_valid_updater_endpoint("not-a-url"));

        let sample_pubkey =
            "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDAxMjM0NTY3ODlBQkNERUYKUldURVNU";
        let valid_endpoints = vec![DEFAULT_UPDATER_ENDPOINT.to_owned()];
        assert!(is_updater_ready(Some(sample_pubkey), &valid_endpoints));
        assert!(!is_updater_ready(Some(""), &valid_endpoints));
        assert!(!is_updater_ready(Some(sample_pubkey), &[]));
        assert!(!is_updater_ready(
            Some(sample_pubkey),
            &["http://insecure.example.com/latest.json".to_owned()]
        ));
    }

    #[test]
    fn tauri_conf_uses_dedicated_desktop_latest_endpoint() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let endpoints = conf["plugins"]["updater"]["endpoints"]
            .as_array()
            .expect("updater endpoints array");
        assert_eq!(endpoints.len(), 1);
        let endpoint = endpoints[0].as_str().expect("endpoint string");
        assert_eq!(endpoint, DEFAULT_UPDATER_ENDPOINT);
        assert!(is_valid_updater_endpoint(endpoint));
        assert_eq!(conf["bundle"]["createUpdaterArtifacts"], false);
    }

    #[test]
    fn separates_desktop_and_npm_release_tags() {
        assert_eq!(parse_desktop_release_version("desktop-v0.1.0"), Some("0.1.0"));
        assert_eq!(
            parse_desktop_release_version("desktop-v0.10.0-rc.1"),
            Some("0.10.0-rc.1")
        );
        assert!(is_desktop_release_tag("desktop-v0.1.0"));
        assert!(!is_desktop_release_tag("v0.10.0"));
        assert!(!is_desktop_release_tag("desktop-latest"));
        assert!(!is_desktop_release_tag("desktop-v"));
        assert!(!is_desktop_release_tag("desktop-v1.2"));

        assert!(is_npm_release_tag("v0.10.0"));
        assert!(is_npm_release_tag("v0.10.0-beta.1"));
        assert!(!is_npm_release_tag("desktop-v0.1.0"));
        assert!(!is_npm_release_tag("desktop-latest"));
        assert!(!is_npm_release_tag("0.10.0"));

        assert_eq!(normalize_display_version("desktop-v0.2.0"), "0.2.0");
        assert_eq!(normalize_display_version("v0.2.0"), "0.2.0");
        assert_eq!(normalize_display_version("0.2.0"), "0.2.0");
    }

    #[test]
    fn respects_disable_env_flag_values() {
        assert!(!is_disable_flag_set(None));
        assert!(!is_disable_flag_set(Some("")));
        assert!(!is_disable_flag_set(Some("0")));
        assert!(!is_disable_flag_set(Some("false")));
        assert!(is_disable_flag_set(Some("1")));
        assert!(is_disable_flag_set(Some("true")));
        assert!(is_disable_flag_set(Some(" YES ")));
    }

    #[test]
    fn formats_update_prompt_with_and_without_notes() {
        let without_notes = format_update_prompt("0.1.0", "desktop-v0.2.0", None);
        assert!(without_notes.contains("Alibai v0.2.0 is available (you currently have v0.1.0)."));
        assert!(!without_notes.contains("Release notes:"));

        let with_notes = format_update_prompt("0.1.0", "0.2.0", Some("  - Added updater\n"));
        assert!(with_notes.contains("Release notes:\n- Added updater"));

        let long_notes = "a".repeat(MAX_RELEASE_NOTES_CHARS + 50);
        let clipped = format_update_prompt("0.1.0", "0.2.0", Some(&long_notes));
        assert!(clipped.contains('…'));
    }

    #[test]
    fn updater_state_serializes_checks_and_installs_under_one_shared_lock() {
        let state = UpdaterState::default();

        // 1. Active check blocks both overlapping check AND concurrent install.
        let check_guard = state.try_acquire_check();
        assert!(check_guard.is_some());
        assert!(state.try_acquire_check().is_none());
        assert!(state.try_acquire_install().is_err());
        assert!(state.try_acquire_install_lock_for_test().is_err());
        drop(check_guard);

        // 2. Active install blocks both concurrent check (e.g. menubar tray) AND duplicate install.
        let install_guard = state
            .try_acquire_install_lock_for_test()
            .expect("install lock acquired");
        assert!(state.is_installing());
        assert!(state.try_acquire_check().is_none());
        assert!(state.try_acquire_install().is_err());
        assert!(state.try_acquire_install_lock_for_test().is_err());

        // 3. Releasing install guard (on failure/cancellation) unlocks cleanly for retry.
        drop(install_guard);
        assert!(!state.is_installing());
        assert!(state.try_acquire_check().is_some());

        let initial = state.snapshot_or_init("0.1.0".into(), true, true, None);
        assert_eq!(initial.phase, UpdaterPhase::Idle);
        let updated = state.update_snapshot(initial, |s| {
            s.phase = UpdaterPhase::Available;
            s.available_version = Some("0.2.0".into());
        });
        assert_eq!(updated.phase, UpdaterPhase::Available);
        assert_eq!(updated.available_version.as_deref(), Some("0.2.0"));

        let unconfigured = UpdaterStatusSnapshot::initial("0.1.0".into(), false, true, None);
        assert_eq!(unconfigured.phase, UpdaterPhase::Unconfigured);
    }

    #[test]
    fn formats_iso_utc_timestamps_cleanly() {
        assert_eq!(format_unix_seconds_iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_unix_seconds_iso(1_765_432_800), "2025-12-11T06:00:00Z");
    }
}
