use crate::lifecycle::AppLifecycle;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};
use url::Url;

pub const UPDATER_DISABLE_ENV: &str = "ALIBAI_DESKTOP_DISABLE_UPDATER";
#[cfg_attr(not(test), allow(dead_code))]
pub const DEFAULT_UPDATER_ENDPOINT: &str =
    "https://github.com/kut7728/alibi-for-ai/releases/download/desktop-latest/latest.json";

const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(5);
const MIN_PUBKEY_LEN: usize = 16;
const MAX_RELEASE_NOTES_CHARS: usize = 600;

#[derive(Default)]
pub struct UpdaterState {
    checking: Arc<AtomicBool>,
}

impl UpdaterState {
    fn try_acquire(&self) -> Option<CheckInFlightGuard> {
        self.checking
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()?;
        Some(CheckInFlightGuard {
            flag: Arc::clone(&self.checking),
        })
    }
}

struct CheckInFlightGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for CheckInFlightGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

/// Returns true only when `pubkey` is a non-empty, non-placeholder public key string.
/// Empty or placeholder keys (such as local dev builds before a signing keypair is configured)
/// return false so the app starts cleanly without attempting unsigned update verification.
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

/// Validates that an updater manifest endpoint is an HTTPS URL with a non-empty host and path.
pub fn is_valid_updater_endpoint(raw: &str) -> bool {
    let trimmed = raw.trim();
    let Ok(url) = Url::parse(trimmed) else {
        return false;
    };
    url.scheme() == "https" && url.host_str().is_some() && url.path().len() > 1
}

/// Returns true when both a valid signing public key and at least one valid HTTPS endpoint exist.
pub fn is_updater_ready(pubkey: Option<&str>, endpoints: &[String]) -> bool {
    is_updater_configured(pubkey)
        && !endpoints.is_empty()
        && endpoints.iter().all(|url| is_valid_updater_endpoint(url))
}

/// Parses a desktop release tag (`desktop-vX.Y.Z` or `desktop-vX.Y.Z-prerelease`)
/// and returns the SemVer version portion when valid.
pub fn parse_desktop_release_version(tag: &str) -> Option<&str> {
    let version = tag.strip_prefix("desktop-v")?;
    if is_valid_semver_version(version) {
        Some(version)
    } else {
        None
    }
}

/// Normalizes a version string or desktop/npm tag (`desktop-v0.2.0`, `v0.2.0`, `0.2.0`)
/// into a clean SemVer display string without leading `v` / `desktop-v`.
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

/// Returns true when `tag` matches the desktop release workflow tag prefix (`desktop-v*`).
#[cfg_attr(not(test), allow(dead_code))]
pub fn is_desktop_release_tag(tag: &str) -> bool {
    parse_desktop_release_version(tag).is_some()
}

/// Mirrors `.github/workflows/publish-npm.yml`'s release tag guard:
/// npm releases use `v*` and must never match `desktop-v*` or `desktop-latest`.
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
            tauri::async_runtime::spawn(async move {
                let display_version = normalize_display_version(&new_version).to_owned();
                eprintln!("[alibai-desktop] downloading verified update v{display_version}");
                match update
                    .download_and_install(
                        |_chunk_length, _content_length| {},
                        || {
                            eprintln!(
                                "[alibai-desktop] update v{display_version} verified; installing"
                            );
                        },
                    )
                    .await
                {
                    Ok(()) => {
                        app_handle.state::<AppLifecycle>().request_quit();
                        app_handle.restart();
                    }
                    Err(err) => {
                        eprintln!("[alibai-desktop] update install failed: {err}");
                        show_message(
                            &app_handle,
                            MessageDialogKind::Error,
                            "Update Failed",
                            format!("Could not install Alibai v{display_version}.\n\n{err}"),
                        );
                    }
                }
            });
        });
}

/// Interactive update check triggered from the menubar tray (`Check for Updates...`).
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

    let Some(guard) = app.state::<UpdaterState>().try_acquire() else {
        eprintln!("[alibai-desktop] update check already in progress");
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

/// Non-blocking startup update check. Runs only when `plugins.updater.pubkey` and endpoints
/// are configured and `ALIBAI_DESKTOP_DISABLE_UPDATER` is not enabled.
pub fn spawn_startup_update_check<R: Runtime>(app: &AppHandle<R>) {
    if startup_update_check_disabled() {
        eprintln!("[alibai-desktop] startup update check disabled via {UPDATER_DISABLE_ENV}");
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
            let Some(guard) = app_handle.state::<UpdaterState>().try_acquire() else {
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

            match updater.check().await {
                Ok(Some(update)) => {
                    prompt_and_install_update(app_handle, update);
                }
                Ok(None) => {}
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
    fn updater_state_prevents_overlapping_checks() {
        let state = UpdaterState::default();
        let guard = state.try_acquire();
        assert!(guard.is_some());
        assert!(state.try_acquire().is_none());
        drop(guard);
        assert!(state.try_acquire().is_some());
    }
}
