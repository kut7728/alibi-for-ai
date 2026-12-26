use crate::lifecycle;
use crate::tray::{self, is_valid_run_id};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime};
use url::Url;

pub const DEEP_LINK_SCHEME: &str = "alibai";
pub const DEDUP_WINDOW: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeepLinkAction {
    OpenApp,
    OpenDashboard,
    OpenCases,
    OpenRun(String),
}

#[derive(Debug, Default)]
struct DeepLinkInner {
    ready: bool,
    pending: Option<DeepLinkAction>,
    last_dispatched: Option<(DeepLinkAction, Instant)>,
}

impl DeepLinkInner {
    fn queue_pending(&mut self, action: DeepLinkAction) {
        match (&self.pending, &action) {
            // Preserve a more specific run target if a generic OpenApp arrives before startup finishes.
            (Some(DeepLinkAction::OpenRun(_)), DeepLinkAction::OpenApp) => {}
            _ => self.pending = Some(action),
        }
    }
}

#[derive(Debug, Default)]
pub struct DeepLinkState {
    inner: Mutex<DeepLinkInner>,
}

impl DeepLinkState {
    pub fn record_or_dispatch(
        &self,
        action: DeepLinkAction,
        now: Instant,
    ) -> Option<DeepLinkAction> {
        let mut guard = self.inner.lock().ok()?;
        if !guard.ready {
            guard.queue_pending(action);
            return None;
        }
        if let Some((last_action, last_at)) = &guard.last_dispatched {
            if last_action == &action && now.saturating_duration_since(*last_at) < DEDUP_WINDOW {
                return None;
            }
        }
        guard.last_dispatched = Some((action.clone(), now));
        Some(action)
    }

    #[cfg(test)]
    pub fn peek_pending(&self) -> Option<DeepLinkAction> {
        self.inner
            .lock()
            .ok()
            .and_then(|guard| guard.pending.clone())
    }

    pub fn mark_ready_and_take_pending(&self, now: Instant) -> Option<DeepLinkAction> {
        let mut guard = self.inner.lock().ok()?;
        guard.ready = true;
        let pending = guard.pending.take();
        if let Some(ref action) = pending {
            guard.last_dispatched = Some((action.clone(), now));
        }
        pending
    }
}

fn has_forbidden_raw_syntax(raw: &str) -> bool {
    raw.is_empty()
        || raw.chars().any(|ch| ch.is_whitespace() || ch.is_control())
        || raw.contains('\\')
        || raw.contains('%')
        || raw.contains('?')
        || raw.contains('#')
        || raw.contains("..")
}

/// Strictly parses a raw deep-link string (`alibai://`, `alibai://open`, `alibai://run/<uuid>`).
/// Rejects whitespace, percent-encoding, query/fragment, path traversal, and unexpected hosts/schemes.
pub fn parse_deep_link_str(raw: &str) -> Option<DeepLinkAction> {
    if has_forbidden_raw_syntax(raw) {
        return None;
    }
    let prefix = raw.get(..9)?;
    if !prefix.eq_ignore_ascii_case("alibai://") {
        return None;
    }
    let rest = &raw[9..];
    if rest.contains("//") || rest.contains("/.") {
        return None;
    }
    let parsed = Url::parse(raw).ok()?;
    parse_deep_link_url(&parsed)
}

/// Strictly parses an already-parsed `url::Url` delivered by Tauri or macOS Apple Events.
pub fn parse_deep_link_url(url: &Url) -> Option<DeepLinkAction> {
    if !url.scheme().eq_ignore_ascii_case(DEEP_LINK_SCHEME) || url.cannot_be_a_base() {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return None;
    }
    if url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    let raw = url.as_str();
    if has_forbidden_raw_syntax(raw) {
        return None;
    }
    let rest = raw.get(9..)?;
    if rest.contains("//") || rest.contains("/.") {
        return None;
    }

    match (url.host_str(), url.path()) {
        (None | Some(""), "" | "/") => Some(DeepLinkAction::OpenApp),
        (Some(host), "" | "/") if host.eq_ignore_ascii_case("open") => {
            Some(DeepLinkAction::OpenApp)
        }
        (Some(host), "" | "/") if host.eq_ignore_ascii_case("dashboard") => {
            Some(DeepLinkAction::OpenDashboard)
        }
        (Some(host), "" | "/") if host.eq_ignore_ascii_case("cases") => {
            Some(DeepLinkAction::OpenCases)
        }
        (Some(host), path) if host.eq_ignore_ascii_case("run") => {
            let stripped = path.strip_prefix('/')?;
            let id = stripped.strip_suffix('/').unwrap_or(stripped);
            if id.contains('/') || !is_valid_run_id(id) {
                return None;
            }
            Some(DeepLinkAction::OpenRun(id.to_owned()))
        }
        _ => None,
    }
}

/// Picks the best valid deep-link action from a list of URLs (preferring the last `OpenRun`).
pub fn parse_deep_link_from_urls(urls: &[Url]) -> Option<DeepLinkAction> {
    let mut selected: Option<DeepLinkAction> = None;
    for url in urls {
        if let Some(action) = parse_deep_link_url(url) {
            match (&selected, &action) {
                (Some(DeepLinkAction::OpenRun(_)), DeepLinkAction::OpenApp) => {}
                _ => selected = Some(action),
            }
        }
    }
    selected
}

/// Scans process arguments (for cold-start CLI args or single-instance secondary launches)
/// for a valid `alibai://` deep link.
pub fn parse_deep_link_from_args<S: AsRef<str>>(args: &[S]) -> Option<DeepLinkAction> {
    let mut selected: Option<DeepLinkAction> = None;
    for arg in args {
        if let Some(action) = parse_deep_link_str(arg.as_ref()) {
            match (&selected, &action) {
                (Some(DeepLinkAction::OpenRun(_)), DeepLinkAction::OpenApp) => {}
                _ => selected = Some(action),
            }
        }
    }
    selected
}

pub fn dispatch_action_now<R: Runtime>(app: &AppHandle<R>, action: DeepLinkAction) {
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || match action {
        DeepLinkAction::OpenRun(run_id) => {
            eprintln!("[alibai-desktop] deep-link opening run: {run_id}");
            lifecycle::open_run_in_window(&app_handle, &run_id);
            let _ = tray::refresh_recent_cases(&app_handle);
        }
        DeepLinkAction::OpenDashboard => {
            eprintln!("[alibai-desktop] deep-link opening dashboard");
            lifecycle::open_dashboard_in_window(&app_handle, None, None);
            let _ = tray::refresh_recent_cases(&app_handle);
        }
        DeepLinkAction::OpenCases => {
            eprintln!("[alibai-desktop] deep-link opening cases");
            lifecycle::open_cases_in_window(&app_handle);
            let _ = tray::refresh_recent_cases(&app_handle);
        }
        DeepLinkAction::OpenApp => {
            eprintln!("[alibai-desktop] deep-link opening app");
            lifecycle::show_and_focus_main_window(&app_handle);
            let _ = tray::refresh_recent_cases(&app_handle);
        }
    });
}

pub fn handle_deep_link_action<R: Runtime>(app: &AppHandle<R>, action: DeepLinkAction) {
    if let Some(to_dispatch) = app
        .state::<DeepLinkState>()
        .record_or_dispatch(action, Instant::now())
    {
        dispatch_action_now(app, to_dispatch);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_RUN_1: &str = "11111111-1111-4111-8111-111111111111";
    const VALID_RUN_2: &str = "22222222-2222-4222-8222-222222222222";

    #[test]
    fn parses_open_app_variants() {
        for raw in [
            "alibai://",
            "alibai:///",
            "ALIBAI://",
            "Alibai://open",
            "alibai://open",
            "alibai://open/",
            "ALIBAI://OPEN/",
        ] {
            assert_eq!(
                parse_deep_link_str(raw),
                Some(DeepLinkAction::OpenApp),
                "expected OpenApp for {raw:?}"
            );
        }
        assert_eq!(
            parse_deep_link_str("alibai://dashboard"),
            Some(DeepLinkAction::OpenDashboard)
        );
        assert_eq!(
            parse_deep_link_str("alibai://cases/"),
            Some(DeepLinkAction::OpenCases)
        );
    }

    #[test]
    fn parses_valid_run_deep_links() {
        for raw in [
            format!("alibai://run/{VALID_RUN_1}"),
            format!("alibai://run/{VALID_RUN_1}/"),
            format!("ALIBAI://run/{VALID_RUN_1}"),
            format!("Alibai://RUN/{VALID_RUN_1}/"),
        ] {
            assert_eq!(
                parse_deep_link_str(&raw),
                Some(DeepLinkAction::OpenRun(VALID_RUN_1.to_owned())),
                "expected OpenRun for {raw:?}"
            );
        }
    }

    #[test]
    fn rejects_invalid_malformed_and_unsafe_urls() {
        let invalid = [
            "",
            "   ",
            "alibai:",
            "alibai:/",
            "alibai:run/11111111-1111-4111-8111-111111111111",
            "https://alibai.dev/run/11111111-1111-4111-8111-111111111111",
            "http://127.0.0.1:43123/#case/11111111-1111-4111-8111-111111111111",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "alibai://evil.com",
            "alibai://evil.com/run/11111111-1111-4111-8111-111111111111",
            "alibai://open/extra",
            "alibai://run",
            "alibai://run/",
            "alibai://run/not-a-uuid",
            "alibai://run/11111111-1111-4111-8111-11111111111",
            "alibai://run/11111111-1111-4111-8111-1111111111110",
            "alibai://run/11111111-1111-4111-8111-11111111111G",
            "alibai://run/11111111-1111-4111-8111-11111111111A",
            "alibai://run/11111111-1111-4111-8111-111111111111/extra",
            "alibai://run/11111111-1111-4111-8111-111111111111//",
            "alibai://run//11111111-1111-4111-8111-111111111111",
            "alibai://run/../11111111-1111-4111-8111-111111111111",
            "alibai://run/foo/../11111111-1111-4111-8111-111111111111",
            "alibai://run/./11111111-1111-4111-8111-111111111111",
            "alibai://run/../../etc/passwd",
            "alibai://run/%2e%2e/11111111-1111-4111-8111-111111111111",
            "alibai://run/11111111-1111-4111-8111-111111111111?foo=bar",
            "alibai://run/11111111-1111-4111-8111-111111111111#frag",
            "alibai://user@run/11111111-1111-4111-8111-111111111111",
            "alibai://run:8080/11111111-1111-4111-8111-111111111111",
            "alibai://run/ 11111111-1111-4111-8111-111111111111",
            "alibai://run/11111111-1111-4111-8111-111111111111 ",
            " alibai://open",
            "alibai://open\n",
            "alibai://run\\11111111-1111-4111-8111-111111111111",
        ];

        for raw in invalid {
            assert_eq!(
                parse_deep_link_str(raw),
                None,
                "expected None for invalid deep link {raw:?}"
            );
        }
    }

    #[test]
    fn scans_args_and_prefers_specific_run_action() {
        let args = vec![
            "/Applications/Alibai.app/Contents/MacOS/alibai-desktop",
            "--ignored",
            "alibai://",
            "alibai://run/invalid",
            "alibai://run/22222222-2222-4222-8222-222222222222",
            "alibai://open",
        ];
        assert_eq!(
            parse_deep_link_from_args(&args),
            Some(DeepLinkAction::OpenRun(VALID_RUN_2.to_owned()))
        );
    }

    #[test]
    fn queues_pending_action_on_cold_start_and_deduplicates_immediate_replay() {
        let state = DeepLinkState::default();
        let t0 = Instant::now();

        // Cold start: sidecar/window not ready yet -> queued instead of dispatched.
        assert_eq!(
            state.record_or_dispatch(DeepLinkAction::OpenRun(VALID_RUN_1.to_owned()), t0),
            None
        );
        // Generic OpenApp arriving before ready must not clobber OpenRun.
        assert_eq!(
            state.record_or_dispatch(DeepLinkAction::OpenApp, t0),
            None
        );
        assert_eq!(
            state.peek_pending(),
            Some(DeepLinkAction::OpenRun(VALID_RUN_1.to_owned()))
        );

        // Sidecar and main window become ready -> pending action is returned once.
        let t1 = t0 + Duration::from_millis(50);
        assert_eq!(
            state.mark_ready_and_take_pending(t1),
            Some(DeepLinkAction::OpenRun(VALID_RUN_1.to_owned()))
        );
        assert_eq!(state.peek_pending(), None);

        // Duplicate delivery from a second callback (e.g. RunEvent::Opened + on_open_url)
        // inside DEDUP_WINDOW is suppressed.
        assert_eq!(
            state.record_or_dispatch(
                DeepLinkAction::OpenRun(VALID_RUN_1.to_owned()),
                t1 + Duration::from_millis(20),
            ),
            None
        );

        // A different run immediately dispatches.
        assert_eq!(
            state.record_or_dispatch(
                DeepLinkAction::OpenRun(VALID_RUN_2.to_owned()),
                t1 + Duration::from_millis(30),
            ),
            Some(DeepLinkAction::OpenRun(VALID_RUN_2.to_owned()))
        );

        // Re-opening the same run after DEDUP_WINDOW dispatches again.
        assert_eq!(
            state.record_or_dispatch(
                DeepLinkAction::OpenRun(VALID_RUN_2.to_owned()),
                t1 + Duration::from_millis(30) + DEDUP_WINDOW,
            ),
            Some(DeepLinkAction::OpenRun(VALID_RUN_2.to_owned()))
        );
    }

    #[test]
    fn selects_best_action_from_url_list_and_handles_empty_cold_start() {
        let urls = vec![
            Url::parse("https://example.com/ignored").unwrap(),
            Url::parse("alibai://open").unwrap(),
            Url::parse("alibai://run/not-a-uuid").unwrap(),
            Url::parse(&format!("alibai://run/{VALID_RUN_1}")).unwrap(),
            Url::parse("alibai://").unwrap(),
        ];
        assert_eq!(
            parse_deep_link_from_urls(&urls),
            Some(DeepLinkAction::OpenRun(VALID_RUN_1.to_owned()))
        );

        let only_invalid = vec![
            Url::parse("https://example.com").unwrap(),
            Url::parse("alibai://run/invalid").unwrap(),
        ];
        assert_eq!(parse_deep_link_from_urls(&only_invalid), None);

        let state = DeepLinkState::default();
        let now = Instant::now();
        assert_eq!(state.mark_ready_and_take_pending(now), None);
        assert_eq!(
            state.record_or_dispatch(DeepLinkAction::OpenApp, now),
            Some(DeepLinkAction::OpenApp)
        );
    }
}
