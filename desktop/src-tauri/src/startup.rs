use crate::deeplink::{DeepLinkAction, DeepLinkState};
use crate::lifecycle;
use crate::SidecarUrlState;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use url::Url;

pub const STARTUP_STATE_EVENT: &str = "alibai://startup-state";
pub const SHELL_READY_FALLBACK_TIMEOUT: Duration = Duration::from_secs(2);
pub const SHELL_READY_FALLBACK_POLL: Duration = Duration::from_millis(50);

const MAX_ERROR_MESSAGE_CHARS: usize = 240;
const FALLBACK_ERROR_MESSAGE: &str = "The local Alibai viewer service failed to start.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum StartupStatus {
    Starting { attempt: u64 },
    Ready { attempt: u64, url: String },
    Failed { attempt: u64, message: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingViewerTransition {
    pub attempt: u64,
    pub url: Url,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidecarReadyOutcome {
    /// Both shell-ready and sidecar-ready gates are satisfied; schedule the single
    /// main-thread handoff now.
    TransitionNow(PendingViewerTransition),
    /// Sidecar is ready, but the bundled startup shell has not signaled first paint yet.
    /// Keep `SidecarUrlState` unpublished and wait for `mark_shell_ready` (or bounded fallback).
    WaitForShell { attempt: u64 },
    /// Attempt was stale or the application is already quitting/transitioned.
    Ignored,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerNavigationPlan {
    pub target_url: Url,
    pub should_show_and_focus: bool,
}

#[derive(Debug)]
struct StartupInner {
    status: StartupStatus,
    attempt: u64,
    in_flight: bool,
    quitting: bool,
    shell_ready: bool,
    sidecar_ready: Option<(u64, Url)>,
    transition_scheduled: bool,
    transition_committed: bool,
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
                shell_ready: false,
                sidecar_ready: None,
                transition_scheduled: false,
                transition_committed: false,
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
    /// if a startup is already in flight, sidecar is already ready, or the app is quitting.
    pub fn begin_attempt(&self) -> Option<u64> {
        let mut guard = self.inner.lock().ok()?;
        if guard.quitting
            || guard.in_flight
            || guard.sidecar_ready.is_some()
            || guard.transition_scheduled
            || guard.transition_committed
        {
            return None;
        }
        guard.attempt += 1;
        guard.in_flight = true;
        guard.status = StartupStatus::Starting {
            attempt: guard.attempt,
        };
        Some(guard.attempt)
    }

    /// Records that the sidecar is listening for `attempt`.
    /// Does NOT publish `SidecarUrlState` or consume `DeepLinkState` — both stay deferred
    /// until the single main-thread handoff runs after BOTH gates (`sidecar_ready` and
    /// `shell_ready`) are satisfied.
    pub fn record_sidecar_ready(&self, attempt: u64, url: Url) -> SidecarReadyOutcome {
        let Ok(mut guard) = self.inner.lock() else {
            return SidecarReadyOutcome::Ignored;
        };
        if guard.quitting
            || !guard.in_flight
            || guard.attempt != attempt
            || guard.transition_scheduled
            || guard.transition_committed
        {
            return SidecarReadyOutcome::Ignored;
        }

        guard.in_flight = false;
        guard.sidecar_ready = Some((attempt, url.clone()));
        guard.status = StartupStatus::Ready {
            attempt,
            url: url.as_str().to_owned(),
        };

        if guard.shell_ready {
            guard.transition_scheduled = true;
            SidecarReadyOutcome::TransitionNow(PendingViewerTransition { attempt, url })
        } else {
            SidecarReadyOutcome::WaitForShell { attempt }
        }
    }

    /// Marks the bundled startup shell as loaded and painted (or releases the gate via
    /// window-hide / bounded fallback timeout).
    /// Returns `Some(PendingViewerTransition)` at most once if the sidecar is already ready.
    pub fn mark_shell_ready(&self) -> Option<PendingViewerTransition> {
        let mut guard = self.inner.lock().ok()?;
        guard.shell_ready = true;
        if guard.quitting || guard.transition_scheduled || guard.transition_committed {
            return None;
        }
        let (attempt, url) = guard.sidecar_ready.clone()?;
        if attempt != guard.attempt {
            return None;
        }
        guard.transition_scheduled = true;
        Some(PendingViewerTransition { attempt, url })
    }

    /// Returns true once the viewer transition has been scheduled, committed, or cancelled.
    pub fn is_transition_scheduled_or_quitting(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
            || self
                .inner
                .lock()
                .map(|guard| {
                    guard.quitting || guard.transition_scheduled || guard.transition_committed
                })
                .unwrap_or(true)
    }

    /// Atomically commits the initial viewer handoff on the main thread:
    /// 1. Verifies the app is not quitting, has not already committed, and matches `attempt`.
    /// 2. Publishes `SidecarUrlState`.
    /// 3. Consumes any pending deep-link / tray / notification target from `DeepLinkState`.
    /// 4. Returns the resolved `ViewerNavigationPlan` for immediate `window.navigate()`.
    ///
    /// Keeping steps 1-4 together on the main thread guarantees that no deep-link or tray
    /// Recent Cases click can navigate before the initial viewer load and then get overwritten.
    pub fn commit_ready_handoff(
        &self,
        attempt: u64,
        sidecar_url_state: &SidecarUrlState,
        deep_link_state: &DeepLinkState,
        now: Instant,
    ) -> Option<ViewerNavigationPlan> {
        let base_url = {
            let mut guard = self.inner.lock().ok()?;
            if guard.quitting || guard.transition_committed {
                return None;
            }
            let (ready_attempt, url) = guard.sidecar_ready.clone()?;
            if ready_attempt != attempt || guard.attempt != attempt {
                return None;
            }
            guard.transition_committed = true;
            url
        };

        if let Ok(mut url_guard) = sidecar_url_state.0.lock() {
            *url_guard = Some(base_url.clone());
        } else {
            return None;
        }

        let pending = deep_link_state.mark_ready_and_take_pending(now);
        let (target_url, should_show_and_focus) = resolve_ready_target(&base_url, pending);
        Some(ViewerNavigationPlan {
            target_url,
            should_show_and_focus,
        })
    }

    /// Marks the given startup attempt failed immediately without waiting for `shell_ready`,
    /// returning the sanitized `StartupStatus::Failed` snapshot if the attempt is still active.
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
        Some(DeepLinkAction::OpenRun(run_id)) => {
            (lifecycle::format_run_url(base_url, &run_id), true)
        }
        Some(DeepLinkAction::OpenDashboard) => {
            (lifecycle::format_hash_url(base_url, "dashboard"), true)
        }
        Some(DeepLinkAction::OpenCases) => {
            (lifecycle::format_hash_url(base_url, "cases"), true)
        }
        Some(DeepLinkAction::OpenApp) => (base_url.clone(), true),
        None => (base_url.clone(), false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_RUN_1: &str = "11111111-1111-4111-8111-111111111111";
    const VALID_RUN_2: &str = "22222222-2222-4222-8222-222222222222";

    #[test]
    fn two_gate_shell_before_sidecar_transitions_when_sidecar_completes() {
        let coord = StartupCoordinator::new();
        assert_eq!(coord.begin_attempt(), Some(1));
        assert_eq!(coord.begin_attempt(), None);

        // Shell paints first while sidecar is still starting -> no transition yet.
        assert_eq!(coord.mark_shell_ready(), None);

        let url = Url::parse("http://127.0.0.1:43123/").unwrap();
        // Wrong attempt is ignored.
        assert_eq!(
            coord.record_sidecar_ready(99, url.clone()),
            SidecarReadyOutcome::Ignored
        );
        // Active attempt triggers immediate transition because shell is already painted.
        assert_eq!(
            coord.record_sidecar_ready(1, url.clone()),
            SidecarReadyOutcome::TransitionNow(PendingViewerTransition {
                attempt: 1,
                url: url.clone(),
            })
        );
        assert_eq!(
            coord.status(),
            StartupStatus::Ready {
                attempt: 1,
                url: "http://127.0.0.1:43123/".into()
            }
        );
        // Duplicate shell-ready signal cannot schedule a second transition.
        assert_eq!(coord.mark_shell_ready(), None);
        assert_eq!(coord.begin_attempt(), None);
    }

    #[test]
    fn two_gate_sidecar_before_shell_waits_and_transitions_once_on_shell_ready() {
        let coord = StartupCoordinator::new();
        assert_eq!(coord.begin_attempt(), Some(1));

        let url = Url::parse("http://127.0.0.1:43124/").unwrap();
        // Sidecar becomes ready before the bundled shell has painted -> must wait!
        assert_eq!(
            coord.record_sidecar_ready(1, url.clone()),
            SidecarReadyOutcome::WaitForShell { attempt: 1 }
        );
        assert!(!coord.is_transition_scheduled_or_quitting());

        // Once the shell reports first paint (or fallback fires), transition is scheduled once.
        assert_eq!(
            coord.mark_shell_ready(),
            Some(PendingViewerTransition {
                attempt: 1,
                url: url.clone(),
            })
        );
        assert!(coord.is_transition_scheduled_or_quitting());
        // Fallback/second call is a no-op.
        assert_eq!(coord.mark_shell_ready(), None);
    }

    #[test]
    fn failure_before_shell_never_stalls_and_retry_increments_attempt() {
        let coord = StartupCoordinator::new();
        assert_eq!(coord.begin_attempt(), Some(1));

        // Failure before shell_ready records immediately without waiting for the shell.
        let failed = coord
            .mark_failed(1, "  Missing sidecar binary\n\tcheck installation ")
            .expect("attempt 1 should record failure immediately");
        assert_eq!(
            failed,
            StartupStatus::Failed {
                attempt: 1,
                message: "Missing sidecar binary check installation".into(),
            }
        );

        // Shell paints the error screen and calls mark_shell_ready -> stays on error screen.
        assert_eq!(coord.mark_shell_ready(), None);

        // Retry bumps attempt to 2 and resets status to Starting.
        assert_eq!(coord.begin_attempt(), Some(2));
        assert_eq!(coord.status(), StartupStatus::Starting { attempt: 2 });
        // Stale attempt 1 cannot overwrite attempt 2.
        assert_eq!(coord.mark_failed(1, "stale error"), None);

        // Attempt 2 succeeds -> transitions immediately because shell_ready is already true.
        let url = Url::parse("http://127.0.0.1:43125/").unwrap();
        assert_eq!(
            coord.record_sidecar_ready(2, url.clone()),
            SidecarReadyOutcome::TransitionNow(PendingViewerTransition {
                attempt: 2,
                url: url.clone(),
            })
        );
    }

    #[test]
    fn atomic_handoff_preserves_late_pending_target_and_commits_once() {
        let coord = StartupCoordinator::new();
        let sidecar_url_state = SidecarUrlState(Mutex::new(None));
        let deep_link_state = DeepLinkState::default();
        let t0 = Instant::now();

        assert_eq!(coord.begin_attempt(), Some(1));

        // Cold-start target #1 arrives early.
        assert_eq!(
            deep_link_state.record_or_dispatch(DeepLinkAction::OpenRun(VALID_RUN_1.into()), t0),
            None
        );

        // Sidecar becomes ready before shell paints; SidecarUrlState must remain None!
        let url = Url::parse("http://127.0.0.1:43126/").unwrap();
        assert_eq!(
            coord.record_sidecar_ready(1, url.clone()),
            SidecarReadyOutcome::WaitForShell { attempt: 1 }
        );
        assert!(sidecar_url_state.0.lock().unwrap().is_none());

        // Tray/deep-link target #2 arrives AFTER sidecar ready but BEFORE main-thread handoff.
        // Because DeepLinkState is still not ready and SidecarUrlState is unpublished, target #2
        // queues cleanly instead of racing ahead and getting overwritten!
        assert_eq!(
            deep_link_state.record_or_dispatch(
                DeepLinkAction::OpenRun(VALID_RUN_2.into()),
                t0 + Duration::from_millis(10),
            ),
            None
        );

        // Shell signals ready -> schedules single atomic main-thread handoff.
        let transition = coord
            .mark_shell_ready()
            .expect("shell ready should release waiting sidecar transition");
        assert_eq!(transition.attempt, 1);

        // Main-thread handoff publishes SidecarUrlState and consumes latest pending run atomically.
        let plan = coord
            .commit_ready_handoff(
                transition.attempt,
                &sidecar_url_state,
                &deep_link_state,
                t0 + Duration::from_millis(20),
            )
            .expect("first commit should succeed");
        assert_eq!(
            plan,
            ViewerNavigationPlan {
                target_url: Url::parse(&format!("http://127.0.0.1:43126/#case/{VALID_RUN_2}"))
                    .unwrap(),
                should_show_and_focus: true,
            }
        );
        assert_eq!(sidecar_url_state.0.lock().unwrap().as_ref(), Some(&url));

        // Second commit is rejected (cannot overwrite subsequent navigations).
        assert_eq!(
            coord.commit_ready_handoff(
                transition.attempt,
                &sidecar_url_state,
                &deep_link_state,
                t0 + Duration::from_millis(30),
            ),
            None
        );

        // Subsequent deep links dispatch immediately now that handoff has committed.
        assert_eq!(
            deep_link_state.record_or_dispatch(
                DeepLinkAction::OpenRun(VALID_RUN_1.into()),
                t0 + Duration::from_millis(40),
            ),
            Some(DeepLinkAction::OpenRun(VALID_RUN_1.into()))
        );
    }

    #[test]
    fn startup_coordinator_quit_cancels_flag_and_blocks_handoff() {
        let coord = StartupCoordinator::new();
        let sidecar_url_state = SidecarUrlState(Mutex::new(None));
        let deep_link_state = DeepLinkState::default();
        let cancel = coord.cancel_flag();
        assert!(!cancel.load(Ordering::SeqCst));
        assert_eq!(coord.begin_attempt(), Some(1));

        let url = Url::parse("http://127.0.0.1:43127/").unwrap();
        assert_eq!(
            coord.record_sidecar_ready(1, url.clone()),
            SidecarReadyOutcome::WaitForShell { attempt: 1 }
        );

        // Quit arrives before shell-ready handoff runs.
        coord.request_quit();
        assert!(cancel.load(Ordering::SeqCst));
        assert!(coord.is_quitting());
        assert!(coord.is_transition_scheduled_or_quitting());
        assert_eq!(coord.mark_shell_ready(), None);
        assert_eq!(
            coord.commit_ready_handoff(1, &sidecar_url_state, &deep_link_state, Instant::now()),
            None
        );
        assert!(sidecar_url_state.0.lock().unwrap().is_none());
        assert_eq!(coord.begin_attempt(), None);
    }

    #[test]
    fn resolves_ready_target_with_and_without_pending_deep_link() {
        let base = Url::parse("http://127.0.0.1:43123/").unwrap();

        assert_eq!(resolve_ready_target(&base, None), (base.clone(), false));
        assert_eq!(
            resolve_ready_target(&base, Some(DeepLinkAction::OpenApp)),
            (base.clone(), true)
        );
        assert_eq!(
            resolve_ready_target(&base, Some(DeepLinkAction::OpenRun(VALID_RUN_1.into()))),
            (
                Url::parse(&format!("http://127.0.0.1:43123/#case/{VALID_RUN_1}")).unwrap(),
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
            "allow-mark-startup-shell-ready",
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
