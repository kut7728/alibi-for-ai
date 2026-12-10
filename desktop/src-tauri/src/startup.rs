use crate::deeplink::DeepLinkAction;
use crate::lifecycle;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use url::Url;

pub const STARTUP_STATE_EVENT: &str = "alibai://startup-state";

const MAX_ERROR_MESSAGE_CHARS: usize = 240;
const FALLBACK_ERROR_MESSAGE: &str = "The local Alibai viewer service failed to start.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum StartupStatus {
    Starting { attempt: u64 },
    Ready { url: String },
    Failed { attempt: u64, message: String },
}

#[derive(Debug)]
struct StartupInner {
    status: StartupStatus,
    attempt: u64,
    in_flight: bool,
    quitting: bool,
}

#[derive(Debug)]
pub struct StartupCoordinator {
    inner: Mutex<StartupInner>,
    cancel: Arc<AtomicBool>,
}

impl Default for StartupCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl StartupCoordinator {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(StartupInner {
                status: StartupStatus::Starting { attempt: 0 },
                attempt: 0,
                in_flight: false,
                quitting: false,
            }),
            cancel: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn cancel_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancel)
    }

    pub fn status(&self) -> StartupStatus {
        self.inner
            .lock()
            .map(|guard| guard.status.clone())
            .unwrap_or_else(|_| StartupStatus::Failed {
                attempt: 0,
                message: FALLBACK_ERROR_MESSAGE.to_owned(),
            })
    }

    /// Starts the initial startup attempt or retries after a failure.
    /// Returns `Some(attempt)` when a new background spawn should be started, or `None`
    /// if a startup is already in flight, already ready, or the app is quitting.
    pub fn begin_attempt(&self) -> Option<u64> {
        let mut guard = self.inner.lock().ok()?;
        if guard.quitting || guard.in_flight || matches!(guard.status, StartupStatus::Ready { .. }) {
            return None;
        }
        guard.attempt += 1;
        guard.in_flight = true;
        guard.status = StartupStatus::Starting {
            attempt: guard.attempt,
        };
        Some(guard.attempt)
    }

    /// Marks the given startup attempt ready if it is still the active attempt and the app
    /// is not quitting.
    pub fn mark_ready(&self, attempt: u64, url: &Url) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        if guard.quitting || !guard.in_flight || guard.attempt != attempt {
            return false;
        }
        guard.in_flight = false;
        guard.status = StartupStatus::Ready {
            url: url.as_str().to_owned(),
        };
        true
    }

    /// Marks the given startup attempt failed if it is still the active attempt and the app
    /// is not quitting, returning the sanitized `StartupStatus::Failed` snapshot.
    pub fn mark_failed(&self, attempt: u64, raw_error: &str) -> Option<StartupStatus> {
        let mut guard = self.inner.lock().ok()?;
        if guard.quitting || !guard.in_flight || guard.attempt != attempt {
            return None;
        }
        guard.in_flight = false;
        let status = StartupStatus::Failed {
            attempt,
            message: sanitize_startup_error(raw_error),
        };
        guard.status = status.clone();
        Some(status)
    }

    pub fn request_quit(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.inner.lock() {
            guard.quitting = true;
            guard.in_flight = false;
        }
    }

    pub fn is_quitting(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
            || self.inner.lock().map(|guard| guard.quitting).unwrap_or(true)
    }
}

/// Sanitizes an error string before showing it in the bundled startup shell UI.
pub fn sanitize_startup_error(raw: &str) -> String {
    let normalized = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");

    if normalized.is_empty() {
        return FALLBACK_ERROR_MESSAGE.to_owned();
    }

    let count = normalized.chars().count();
    if count <= MAX_ERROR_MESSAGE_CHARS {
        return normalized;
    }

    let prefix: String = normalized
        .chars()
        .take(MAX_ERROR_MESSAGE_CHARS - 1)
        .collect();
    format!("{}…", prefix.trim_end())
}

/// Returns true only when `url` is served by Tauri's bundled local shell origin
/// (`tauri://localhost` on macOS/Linux or `http(s)://tauri.localhost` on Windows/Linux).
/// Never matches the loopback sidecar (`http://127.0.0.1:*`).
pub fn is_bundled_shell_url(url: Option<&Url>) -> bool {
    let Some(url) = url else {
        return false;
    };
    match (url.scheme(), url.host_str()) {
        ("tauri", Some("localhost")) => true,
        ("http" | "https", Some("tauri.localhost")) => true,
        _ => false,
    }
}

/// Resolves the initial navigation URL and whether the main window should be brought forward
/// once the sidecar becomes ready.
pub fn resolve_ready_target(
    base_url: &Url,
    pending_action: Option<DeepLinkAction>,
) -> (Url, bool) {
    match pending_action {
        Some(DeepLinkAction::OpenRun(run_id)) => (lifecycle::format_run_url(base_url, &run_id), true),
        Some(DeepLinkAction::OpenApp) => (base_url.clone(), true),
        None => (base_url.clone(), false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_RUN_ID: &str = "11111111-1111-4111-8111-111111111111";

    #[test]
    fn startup_coordinator_initial_to_ready_and_rejects_duplicate_attempts() {
        let coord = StartupCoordinator::new();
        assert_eq!(coord.begin_attempt(), Some(1));
        assert_eq!(coord.status(), StartupStatus::Starting { attempt: 1 });
        // Duplicate while in flight is rejected.
        assert_eq!(coord.begin_attempt(), None);

        let url = Url::parse("http://127.0.0.1:43123/").unwrap();
        // Wrong attempt number is ignored.
        assert!(!coord.mark_ready(99, &url));
        assert!(coord.mark_ready(1, &url));
        assert_eq!(
            coord.status(),
            StartupStatus::Ready {
                url: "http://127.0.0.1:43123/".into()
            }
        );
        // Once ready, no new attempt may start.
        assert_eq!(coord.begin_attempt(), None);
    }

    #[test]
    fn startup_coordinator_failure_retry_and_stale_attempt_guard() {
        let coord = StartupCoordinator::new();
        assert_eq!(coord.begin_attempt(), Some(1));

        let failed = coord
            .mark_failed(1, "  Missing sidecar binary\n\tcheck installation ")
            .expect("attempt 1 should record failure");
        assert_eq!(
            failed,
            StartupStatus::Failed {
                attempt: 1,
                message: "Missing sidecar binary check installation".into(),
            }
        );

        // Retry increments attempt and resets status to Starting.
        assert_eq!(coord.begin_attempt(), Some(2));
        assert_eq!(coord.status(), StartupStatus::Starting { attempt: 2 });
        // Stale attempt 1 cannot overwrite attempt 2.
        assert_eq!(coord.mark_failed(1, "stale error"), None);

        let url = Url::parse("http://127.0.0.1:43124/").unwrap();
        assert!(coord.mark_ready(2, &url));
        assert_eq!(
            coord.status(),
            StartupStatus::Ready {
                url: "http://127.0.0.1:43124/".into()
            }
        );
    }

    #[test]
    fn startup_coordinator_quit_cancels_flag_and_blocks_further_transitions() {
        let coord = StartupCoordinator::new();
        let cancel = coord.cancel_flag();
        assert!(!cancel.load(Ordering::SeqCst));
        assert_eq!(coord.begin_attempt(), Some(1));

        coord.request_quit();
        assert!(cancel.load(Ordering::SeqCst));
        assert!(coord.is_quitting());

        let url = Url::parse("http://127.0.0.1:43125/").unwrap();
        assert!(!coord.mark_ready(1, &url));
        assert_eq!(coord.mark_failed(1, "should be suppressed"), None);
        assert_eq!(coord.begin_attempt(), None);
    }

    #[test]
    fn resolves_ready_target_with_and_without_pending_deep_link() {
        let base = Url::parse("http://127.0.0.1:43123/").unwrap();

        assert_eq!(
            resolve_ready_target(&base, None),
            (base.clone(), false)
        );
        assert_eq!(
            resolve_ready_target(&base, Some(DeepLinkAction::OpenApp)),
            (base.clone(), true)
        );
        assert_eq!(
            resolve_ready_target(&base, Some(DeepLinkAction::OpenRun(VALID_RUN_ID.into()))),
            (
                Url::parse(&format!("http://127.0.0.1:43123/#case/{VALID_RUN_ID}")).unwrap(),
                true
            )
        );
    }

    #[test]
    fn validates_bundled_shell_urls_and_rejects_loopback_sidecar() {
        let allowed = [
            "tauri://localhost/index.html",
            "tauri://localhost/",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/index.html",
        ];
        for raw in allowed {
            let url = Url::parse(raw).unwrap();
            assert!(is_bundled_shell_url(Some(&url)), "expected allowed for {raw}");
        }

        let denied = [
            "http://127.0.0.1:43123/",
            "http://127.0.0.1:43123/#case/11111111-1111-4111-8111-111111111111",
            "https://example.com/",
            "file:///index.html",
            "tauri://evil.example/index.html",
        ];
        for raw in denied {
            let url = Url::parse(raw).unwrap();
            assert!(!is_bundled_shell_url(Some(&url)), "expected denied for {raw}");
        }
        assert!(!is_bundled_shell_url(None));
    }

    #[test]
    fn sanitizes_and_truncates_startup_error_messages() {
        assert_eq!(sanitize_startup_error("   \n\t\r  "), FALLBACK_ERROR_MESSAGE);
        assert_eq!(
            sanitize_startup_error("Line 1\n\x07Line\t\t2"),
            "Line 1 Line 2"
        );
        let long = "a".repeat(MAX_ERROR_MESSAGE_CHARS + 50);
        let sanitized = sanitize_startup_error(&long);
        assert_eq!(sanitized.chars().count(), MAX_ERROR_MESSAGE_CHARS);
        assert!(sanitized.ends_with('…'));
    }

    #[test]
    fn capabilities_isolate_shell_commands_from_remote_loopback_origin() {
        let default_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json"))
                .expect("valid capabilities/default.json");
        let default_perms = default_cap["permissions"]
            .as_array()
            .expect("default permissions array");
        for shell_perm in [
            "allow-get-startup-state",
            "allow-retry-sidecar-startup",
            "allow-quit-desktop-app",
        ] {
            assert!(
                !default_perms.iter().any(|p| p.as_str() == Some(shell_perm)),
                "remote capability default.json must not grant shell-only permission {shell_perm}"
            );
        }

        let shell_cap: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/shell.json"))
                .expect("valid capabilities/shell.json");
        assert!(
            shell_cap.get("remote").is_none(),
            "shell.json must remain local-only without remote URLs"
        );
        assert_eq!(shell_cap.get("local").and_then(|v| v.as_bool()), Some(true));
    }
}
