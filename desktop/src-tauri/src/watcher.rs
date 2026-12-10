use crate::notifications;
use crate::tray::{self, is_valid_run_id, normalize_single_line, resolve_runs_dir, Verdict};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const RUNS_CHANGED_EVENT: &str = "alibai://runs-changed";
pub const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(400);
pub const MAX_DEBOUNCE_WAIT: Duration = Duration::from_millis(2000);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunStatus {
    Running,
    Finished,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunSnapshot {
    pub id: String,
    pub title: String,
    pub project_name: Option<String>,
    pub status: RunStatus,
    pub verdict: Verdict,
    pub created_at: String,
    pub updated_at: String,
    pub content_fingerprint: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunNotificationKind {
    NewRun,
    VerdictChanged { previous: Verdict },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunNotification {
    pub run_id: String,
    pub title: String,
    pub project_name: Option<String>,
    pub status: RunStatus,
    pub verdict: Verdict,
    pub kind: RunNotificationKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RunsDiff {
    pub added: Vec<String>,
    pub modified: Vec<String>,
    pub removed: Vec<String>,
    pub notifications: Vec<RunNotification>,
}

impl RunsDiff {
    pub fn is_empty(&self) -> bool {
        self.added.is_empty() && self.modified.is_empty() && self.removed.is_empty()
    }

    pub fn to_payload(&self) -> RunsChangedPayload {
        RunsChangedPayload {
            added: self.added.clone(),
            modified: self.modified.clone(),
            removed: self.removed.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunsChangedPayload {
    pub added: Vec<String>,
    pub modified: Vec<String>,
    pub removed: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredRunForWatch {
    format_version: u32,
    id: String,
    title: String,
    created_at: String,
    #[serde(default)]
    ended_at: Option<String>,
    #[serde(default)]
    verdict: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    project: Option<StoredProjectForWatch>,
    #[serde(default)]
    steps: Vec<StoredExhibitTimestamp>,
    #[serde(default)]
    checks: Vec<StoredExhibitTimestamp>,
}

#[derive(Debug, Deserialize)]
struct StoredProjectForWatch {
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredExhibitTimestamp {
    #[serde(default)]
    created_at: Option<String>,
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn read_run_snapshot(run_path: &Path, expected_id: &str) -> Option<RunSnapshot> {
    let raw = fs::read(run_path).ok()?;
    let meta: StoredRunForWatch = serde_json::from_slice(&raw).ok()?;
    if meta.id != expected_id {
        return None;
    }
    let title = normalize_single_line(&meta.title);
    let created_at = meta.created_at.trim();
    if title.is_empty() || created_at.is_empty() {
        return None;
    }

    let project_name = match meta.format_version {
        1 => {
            if meta.project.is_some() {
                return None;
            }
            None
        }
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

    // Per src/run.schema.json dependentRequired: verdict <-> summary, endedAt -> verdict.
    if verdict == Verdict::InProgress && (meta.summary.is_some() || meta.ended_at.is_some()) {
        return None;
    }

    let status = if verdict == Verdict::InProgress {
        RunStatus::Running
    } else {
        RunStatus::Finished
    };

    let updated_at = meta
        .ended_at
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            meta.steps
                .iter()
                .chain(meta.checks.iter())
                .filter_map(|item| item.created_at.as_deref().map(str::trim))
                .filter(|value| !value.is_empty())
                .max()
                .map(str::to_owned)
        })
        .unwrap_or_else(|| created_at.to_owned());

    Some(RunSnapshot {
        id: meta.id,
        title,
        project_name,
        status,
        verdict,
        created_at: created_at.to_owned(),
        updated_at,
        content_fingerprint: fnv1a_64(&raw),
    })
}

pub fn scan_run_snapshots(runs_dir: &Path) -> BTreeMap<String, RunSnapshot> {
    let entries = match fs::read_dir(runs_dir) {
        Ok(entries) => entries,
        Err(_) => return BTreeMap::new(),
    };

    let mut snapshots = BTreeMap::new();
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
        if let Some(snapshot) = read_run_snapshot(&run_path, &dir_name) {
            snapshots.insert(dir_name, snapshot);
        }
    }
    snapshots
}

pub fn diff_snapshots(
    previous: &BTreeMap<String, RunSnapshot>,
    current: &BTreeMap<String, RunSnapshot>,
) -> RunsDiff {
    let mut diff = RunsDiff::default();
    let mut pending_notifications: Vec<(String, RunNotification)> = Vec::new();

    for (id, curr) in current {
        match previous.get(id) {
            None => {
                diff.added.push(id.clone());
                pending_notifications.push((
                    curr.created_at.clone(),
                    RunNotification {
                        run_id: curr.id.clone(),
                        title: curr.title.clone(),
                        project_name: curr.project_name.clone(),
                        status: curr.status,
                        verdict: curr.verdict,
                        kind: RunNotificationKind::NewRun,
                    },
                ));
            }
            Some(prev) => {
                if prev.verdict != curr.verdict || prev.status != curr.status {
                    diff.modified.push(id.clone());
                    pending_notifications.push((
                        curr.updated_at.clone(),
                        RunNotification {
                            run_id: curr.id.clone(),
                            title: curr.title.clone(),
                            project_name: curr.project_name.clone(),
                            status: curr.status,
                            verdict: curr.verdict,
                            kind: RunNotificationKind::VerdictChanged {
                                previous: prev.verdict,
                            },
                        },
                    ));
                } else if prev != curr {
                    diff.modified.push(id.clone());
                }
            }
        }
    }

    for id in previous.keys() {
        if !current.contains_key(id) {
            diff.removed.push(id.clone());
        }
    }

    pending_notifications.sort_by(|(ts_a, notif_a), (ts_b, notif_b)| {
        ts_a.cmp(ts_b)
            .then_with(|| notif_a.run_id.cmp(&notif_b.run_id))
    });
    diff.notifications = pending_notifications
        .into_iter()
        .map(|(_, notif)| notif)
        .collect();

    diff
}

#[derive(Debug, Default)]
pub struct RunSnapshotStore {
    snapshots: BTreeMap<String, RunSnapshot>,
}

impl RunSnapshotStore {
    /// Seeds the initial snapshot map without producing any diff or notifications.
    pub fn seed_from_dir(runs_dir: &Path) -> Self {
        Self {
            snapshots: scan_run_snapshots(runs_dir),
        }
    }

    pub fn len(&self) -> usize {
        self.snapshots.len()
    }

    pub fn scan_and_diff(&mut self, runs_dir: &Path) -> RunsDiff {
        let current = scan_run_snapshots(runs_dir);
        let diff = diff_snapshots(&self.snapshots, &current);
        self.snapshots = current;
        diff
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchTarget {
    pub path: PathBuf,
    pub mode: RecursiveMode,
    pub is_runs_dir: bool,
    pub next_component: Option<OsString>,
}

/// Resolves the directory to watch: `runs_dir` recursively if it exists, otherwise the
/// nearest existing ancestor directory non-recursively along with the next path component
/// leading toward `runs_dir`.
pub fn resolve_watch_target(runs_dir: &Path) -> Option<WatchTarget> {
    if runs_dir.is_dir() {
        return Some(WatchTarget {
            path: runs_dir.to_path_buf(),
            mode: RecursiveMode::Recursive,
            is_runs_dir: true,
            next_component: None,
        });
    }

    let mut child = runs_dir;
    while let Some(parent) = child.parent() {
        if parent.is_dir() {
            return Some(WatchTarget {
                path: parent.to_path_buf(),
                mode: RecursiveMode::NonRecursive,
                is_runs_dir: false,
                next_component: child.file_name().map(OsString::from),
            });
        }
        child = parent;
    }

    None
}

fn should_signal_for_event(event: &Event, target: Option<&WatchTarget>, runs_dir: &Path) -> bool {
    if matches!(event.kind, EventKind::Access(_)) {
        return false;
    }

    let Some(target) = target else {
        return true;
    };

    if target.is_runs_dir {
        return true;
    }

    // Watching an ancestor directory because `runs_dir` does not exist yet.
    // Signal if `runs_dir` now exists, if the event carries no paths, or if any
    // changed path matches the next directory component on the chain to `runs_dir`.
    if runs_dir.is_dir() || event.paths.is_empty() {
        return true;
    }

    let Some(expected) = target.next_component.as_deref() else {
        return true;
    };

    event
        .paths
        .iter()
        .any(|path| path.file_name() == Some(expected) || path.components().any(|c| c.as_os_str() == expected))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatcherSignal {
    FsEvent,
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DebounceState {
    debounce: Duration,
    max_wait: Duration,
    burst_start: Option<Instant>,
    deadline: Option<Instant>,
}

impl DebounceState {
    fn new(debounce: Duration, max_wait: Duration) -> Self {
        Self {
            debounce,
            max_wait,
            burst_start: None,
            deadline: None,
        }
    }

    fn on_event(&mut self, now: Instant) {
        let start = *self.burst_start.get_or_insert(now);
        let cap = start + self.max_wait;
        self.deadline = Some((now + self.debounce).min(cap));
    }

    fn deadline(&self) -> Option<Instant> {
        self.deadline
    }

    fn on_timeout(&mut self) {
        self.burst_start = None;
        self.deadline = None;
    }
}

/// Trailing debounce loop: coalesces bursts of `WatcherSignal::FsEvent` within `debounce`
/// (capped at `max_wait` from the first event in a burst) into a single `on_tick()` call.
pub fn run_debounce_loop<F>(
    rx: mpsc::Receiver<WatcherSignal>,
    debounce: Duration,
    max_wait: Duration,
    mut on_tick: F,
) where
    F: FnMut(),
{
    let mut state = DebounceState::new(debounce, max_wait);

    loop {
        match state.deadline() {
            None => match rx.recv() {
                Ok(WatcherSignal::FsEvent) => state.on_event(Instant::now()),
                Ok(WatcherSignal::Shutdown) | Err(_) => break,
            },
            Some(target_time) => {
                let remaining = target_time.saturating_duration_since(Instant::now());
                match rx.recv_timeout(remaining) {
                    Ok(WatcherSignal::FsEvent) => state.on_event(Instant::now()),
                    Ok(WatcherSignal::Shutdown) | Err(RecvTimeoutError::Disconnected) => break,
                    Err(RecvTimeoutError::Timeout) => {
                        state.on_timeout();
                        on_tick();
                    }
                }
            }
        }
    }
}

fn sync_watch_target(
    watcher: &mut RecommendedWatcher,
    runs_dir: &Path,
    active_target: &Arc<Mutex<Option<WatchTarget>>>,
) {
    let desired = resolve_watch_target(runs_dir);
    let current = active_target.lock().ok().and_then(|guard| guard.clone());
    if current == desired {
        return;
    }

    if let Some(prev) = current {
        let _ = watcher.unwatch(&prev.path);
    }

    if let Some(ref next) = desired {
        match watcher.watch(&next.path, next.mode) {
            Ok(()) => {
                eprintln!(
                    "[alibai-desktop] watching {} ({:?}, runs_dir={})",
                    next.path.display(),
                    next.mode,
                    next.is_runs_dir
                );
                if let Ok(mut guard) = active_target.lock() {
                    *guard = desired;
                }
            }
            Err(err) => {
                eprintln!(
                    "[alibai-desktop] failed to watch {}: {err}",
                    next.path.display()
                );
                if let Ok(mut guard) = active_target.lock() {
                    *guard = None;
                }
            }
        }
    } else if let Ok(mut guard) = active_target.lock() {
        *guard = None;
    }
}

pub struct RunsWatcherHandle {
    tx: mpsc::Sender<WatcherSignal>,
    watcher: Option<RecommendedWatcher>,
    thread: Option<JoinHandle<()>>,
}

impl RunsWatcherHandle {
    pub fn start_with_callback<F>(
        runs_dir: PathBuf,
        debounce: Duration,
        max_wait: Duration,
        mut on_diff: F,
    ) -> Result<Self, String>
    where
        F: FnMut(RunsDiff) + Send + 'static,
    {
        let mut store = RunSnapshotStore::seed_from_dir(&runs_dir);
        eprintln!(
            "[alibai-desktop] seeded watcher with {} existing run(s) from {}",
            store.len(),
            runs_dir.display()
        );

        let (tx, rx) = mpsc::channel::<WatcherSignal>();
        let active_target: Arc<Mutex<Option<WatchTarget>>> = Arc::new(Mutex::new(None));

        let tx_events = tx.clone();
        let target_for_events = Arc::clone(&active_target);
        let runs_dir_for_events = runs_dir.clone();

        let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            match res {
                Ok(event) => {
                    let current = target_for_events.lock().ok().and_then(|g| g.clone());
                    if should_signal_for_event(&event, current.as_ref(), &runs_dir_for_events) {
                        let _ = tx_events.send(WatcherSignal::FsEvent);
                    }
                }
                Err(err) => {
                    eprintln!("[alibai-desktop] watcher error: {err}");
                    let _ = tx_events.send(WatcherSignal::FsEvent);
                }
            }
        })
        .map_err(|err| format!("Failed to create filesystem watcher: {err}"))?;

        sync_watch_target(&mut watcher, &runs_dir, &active_target);

        let watcher_for_thread = Arc::new(Mutex::new(Some(watcher)));
        let watcher_handle = Arc::clone(&watcher_for_thread);
        let target_for_thread = Arc::clone(&active_target);

        let thread = thread::Builder::new()
            .name("alibai-runs-watcher".into())
            .spawn(move || {
                run_debounce_loop(rx, debounce, max_wait, || {
                    if let Ok(mut guard) = watcher_for_thread.lock() {
                        if let Some(ref mut w) = *guard {
                            sync_watch_target(w, &runs_dir, &target_for_thread);
                        }
                    }
                    let diff = store.scan_and_diff(&runs_dir);
                    if !diff.is_empty() {
                        on_diff(diff);
                    }
                });
                if let Ok(mut guard) = watcher_for_thread.lock() {
                    guard.take();
                }
            })
            .map_err(|err| format!("Failed to spawn runs watcher thread: {err}"))?;

        // Retain the watcher inside the thread mutex; also keep a drop-safe shutdown path.
        let _ = watcher_handle;
        Ok(Self {
            tx,
            watcher: None,
            thread: Some(thread),
        })
    }

    pub fn shutdown(&mut self) {
        self.watcher.take();
        let _ = self.tx.send(WatcherSignal::Shutdown);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for RunsWatcherHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub struct RunsWatcherState(pub Mutex<Option<RunsWatcherHandle>>);

impl RunsWatcherState {
    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut handle) = guard.take() {
                handle.shutdown();
            }
        }
    }
}

/// Dispatches a watcher UI update asynchronously onto the main thread so the watcher
/// thread never blocks waiting for a main-thread response (avoiding deadlocks when
/// `RunEvent::Exit` calls `RunsWatcherHandle::shutdown()` / `join()` on the main thread).
/// Re-checks `is_quitting` inside the main-thread closure before running `update_ui`.
fn dispatch_ui_refresh_nonblocking<FQuitting, FSchedule, FUpdate>(
    is_quitting: FQuitting,
    schedule_on_main_thread: FSchedule,
    update_ui: FUpdate,
) where
    FQuitting: Fn() -> bool + Send + 'static,
    FSchedule: FnOnce(Box<dyn FnOnce() + Send>),
    FUpdate: FnOnce() + Send + 'static,
{
    if is_quitting() {
        return;
    }
    schedule_on_main_thread(Box::new(move || {
        if is_quitting() {
            return;
        }
        update_ui();
    }));
}

pub fn start_runs_watcher<R: Runtime>(app: AppHandle<R>) -> Result<RunsWatcherHandle, String> {
    let Some(runs_dir) = resolve_runs_dir() else {
        return Err("Unable to resolve central runs directory".to_string());
    };

    RunsWatcherHandle::start_with_callback(
        runs_dir,
        DEFAULT_DEBOUNCE,
        MAX_DEBOUNCE_WAIT,
        move |diff| {
            eprintln!(
                "[alibai-desktop] runs changed: added={} modified={} removed={} notifications={}",
                diff.added.len(),
                diff.modified.len(),
                diff.removed.len(),
                diff.notifications.len()
            );
            let payload = diff.to_payload();
            let run_notifications = diff.notifications;
            let app_for_check = app.clone();
            let app_for_schedule = app.clone();
            let app_for_update = app.clone();
            dispatch_ui_refresh_nonblocking(
                move || app_for_check.state::<crate::lifecycle::AppLifecycle>().is_quitting(),
                move |task| {
                    let _ = app_for_schedule.run_on_main_thread(task);
                },
                move || {
                    let _ = tray::refresh_recent_cases(&app_for_update);
                    let _ = app_for_update.emit(RUNS_CHANGED_EVENT, payload);
                    for notification in &run_notifications {
                        notifications::dispatch_run_notification(&app_for_update, notification);
                    }
                },
            );
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "alibai-watcher-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_run_json(runs_dir: &Path, id: &str, content: &str) {
        let run_dir = runs_dir.join(id);
        fs::create_dir_all(&run_dir).unwrap();
        let tmp = run_dir.join(".run.json.tmp");
        fs::write(&tmp, content).unwrap();
        fs::rename(&tmp, run_dir.join("run.json")).unwrap();
    }

    #[test]
    fn debounce_state_extends_caps_at_max_wait_and_resets_deterministically() {
        let debounce = Duration::from_millis(400);
        let max_wait = Duration::from_millis(2000);
        let mut state = DebounceState::new(debounce, max_wait);
        let t0 = Instant::now();

        assert_eq!(state.deadline(), None);

        // First event schedules deadline at t0 + debounce.
        state.on_event(t0);
        assert_eq!(state.deadline(), Some(t0 + Duration::from_millis(400)));

        // Subsequent event within the window slides the trailing deadline forward.
        state.on_event(t0 + Duration::from_millis(250));
        assert_eq!(state.deadline(), Some(t0 + Duration::from_millis(650)));

        // Continuous burst is capped at burst_start + max_wait.
        state.on_event(t0 + Duration::from_millis(1800));
        assert_eq!(state.deadline(), Some(t0 + Duration::from_millis(2000)));

        // Timeout resets both burst_start and deadline so the next burst starts fresh.
        state.on_timeout();
        assert_eq!(state.deadline(), None);

        let t1 = t0 + Duration::from_millis(2500);
        state.on_event(t1);
        assert_eq!(state.deadline(), Some(t1 + Duration::from_millis(400)));
    }

    #[test]
    fn debounce_coalesces_rapid_burst_into_single_tick() {
        let (tx, rx) = mpsc::channel();
        let (tick_tx, tick_rx) = mpsc::channel::<Instant>();
        let ticks = Arc::new(AtomicUsize::new(0));
        let ticks_clone = Arc::clone(&ticks);

        // Pre-queue the entire first burst before spawning the loop so OS thread
        // scheduling jitter cannot split the burst across debounce windows.
        let before_first_burst = Instant::now();
        for _ in 0..8 {
            tx.send(WatcherSignal::FsEvent).unwrap();
        }

        let handle = thread::spawn(move || {
            run_debounce_loop(
                rx,
                Duration::from_millis(200),
                Duration::from_secs(2),
                move || {
                    ticks_clone.fetch_add(1, Ordering::SeqCst);
                    let _ = tick_tx.send(Instant::now());
                },
            );
        });

        let first_tick_at = tick_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("first burst should coalesce into one tick");
        assert!(first_tick_at >= before_first_burst);
        assert_eq!(ticks.load(Ordering::SeqCst), 1);
        assert!(
            tick_rx.try_recv().is_err(),
            "first burst must not produce duplicate ticks"
        );

        // A second burst sent back-to-back after the first tick triggers a single second tick.
        let before_second_burst = Instant::now();
        for _ in 0..4 {
            tx.send(WatcherSignal::FsEvent).unwrap();
        }

        let second_tick_at = tick_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("second burst should trigger a second tick");
        assert!(second_tick_at >= before_second_burst);

        tx.send(WatcherSignal::Shutdown).unwrap();
        handle.join().unwrap();

        assert_eq!(ticks.load(Ordering::SeqCst), 2);
        assert!(
            tick_rx.try_recv().is_err(),
            "second burst must not produce extra ticks"
        );
    }

    #[test]
    fn initial_seed_and_snapshot_diff_transitions() {
        let root = make_temp_dir("diff");
        let runs_dir = root.join("runs");
        fs::create_dir_all(&runs_dir).unwrap();

        let id1 = "11111111-1111-4111-8111-000000000001";
        let id2 = "22222222-2222-4222-8222-000000000002";

        let run1_initial = format!(
            r#"{{"formatVersion":2,"id":"{id1}","title":"Existing case","createdAt":"2026-06-01T10:00:00.000Z","verdict":"pass","summary":"All checks pass","endedAt":"2026-06-01T10:01:00.000Z","project":{{"name":"demo-app","commonDir":"/tmp/d/.git","worktree":"/tmp/d"}}}}"#
        );
        write_run_json(&runs_dir, id1, &run1_initial);

        // Seed existing run: must fire 0 notifications and produce no diff on unchanged scan.
        let mut store = RunSnapshotStore::seed_from_dir(&runs_dir);
        assert_eq!(store.len(), 1);
        let unchanged = store.scan_and_diff(&runs_dir);
        assert!(unchanged.is_empty());
        assert!(unchanged.notifications.is_empty());

        // Re-save identical content: 0 duplicate notifications and 0 diffs.
        write_run_json(&runs_dir, id1, &run1_initial);
        let resaved = store.scan_and_diff(&runs_dir);
        assert!(resaved.is_empty());
        assert!(resaved.notifications.is_empty());

        // New in-progress run -> NewRun notification.
        let run2_running = format!(
            r#"{{"formatVersion":2,"id":"{id2}","title":"Checkout flow","createdAt":"2026-06-02T10:00:00.000Z","steps":[],"checks":[],"project":{{"name":"shop","commonDir":"/tmp/s/.git","worktree":"/tmp/s"}}}}"#
        );
        write_run_json(&runs_dir, id2, &run2_running);
        let added = store.scan_and_diff(&runs_dir);
        assert_eq!(added.added, vec![id2.to_string()]);
        assert!(added.modified.is_empty());
        assert!(added.removed.is_empty());
        assert_eq!(added.notifications.len(), 1);
        assert_eq!(added.notifications[0].kind, RunNotificationKind::NewRun);
        assert_eq!(added.notifications[0].verdict, Verdict::InProgress);
        assert_eq!(added.notifications[0].status, RunStatus::Running);
        assert_eq!(added.notifications[0].project_name.as_deref(), Some("shop"));

        // Adding a check while still running -> modified event, 0 notifications.
        let run2_with_check = format!(
            r#"{{"formatVersion":2,"id":"{id2}","title":"Checkout flow","createdAt":"2026-06-02T10:00:00.000Z","steps":[],"checks":[{{"id":"33333333-3333-4333-8333-000000000003","createdAt":"2026-06-02T10:00:30.000Z"}}],"project":{{"name":"shop","commonDir":"/tmp/s/.git","worktree":"/tmp/s"}}}}"#
        );
        write_run_json(&runs_dir, id2, &run2_with_check);
        let step_update = store.scan_and_diff(&runs_dir);
        assert_eq!(step_update.modified, vec![id2.to_string()]);
        assert!(step_update.notifications.is_empty());

        // Finishing run with verdict "fail" -> VerdictChanged notification.
        let run2_failed = format!(
            r#"{{"formatVersion":2,"id":"{id2}","title":"Checkout flow","createdAt":"2026-06-02T10:00:00.000Z","endedAt":"2026-06-02T10:02:00.000Z","verdict":"fail","summary":"Total mismatch","steps":[],"checks":[],"project":{{"name":"shop","commonDir":"/tmp/s/.git","worktree":"/tmp/s"}}}}"#
        );
        write_run_json(&runs_dir, id2, &run2_failed);
        let finished = store.scan_and_diff(&runs_dir);
        assert_eq!(finished.modified, vec![id2.to_string()]);
        assert_eq!(finished.notifications.len(), 1);
        assert_eq!(
            finished.notifications[0].kind,
            RunNotificationKind::VerdictChanged {
                previous: Verdict::InProgress
            }
        );
        assert_eq!(finished.notifications[0].verdict, Verdict::Fail);
        assert_eq!(finished.notifications[0].status, RunStatus::Finished);

        // Deleting run1 updates snapshot cleanly with 0 notifications.
        fs::remove_dir_all(runs_dir.join(id1)).unwrap();
        let deleted = store.scan_and_diff(&runs_dir);
        assert_eq!(deleted.removed, vec![id1.to_string()]);
        assert!(deleted.notifications.is_empty());
        assert_eq!(store.len(), 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ignores_temp_files_staging_dirs_and_invalid_json_safely() {
        let root = make_temp_dir("invalid");
        let runs_dir = root.join("runs");
        fs::create_dir_all(&runs_dir).unwrap();

        let mut store = RunSnapshotStore::seed_from_dir(&runs_dir);

        // Staging dir, .tmp file, invalid JSON, unknown verdict, mismatched id.
        fs::create_dir_all(runs_dir.join(".start-abc")).unwrap();
        fs::write(runs_dir.join(".run.json-123.tmp"), "{partial").unwrap();
        let bad_json_id = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
        fs::create_dir_all(runs_dir.join(bad_json_id)).unwrap();
        fs::write(runs_dir.join(bad_json_id).join("run.json"), "{ invalid").unwrap();

        let bad_verdict_id = "aaaaaaaa-aaaa-4aaa-8aaa-000000000002";
        write_run_json(
            &runs_dir,
            bad_verdict_id,
            &format!(
                r#"{{"formatVersion":1,"id":"{bad_verdict_id}","title":"Bad verdict","createdAt":"2026-06-02T10:00:00.000Z","verdict":"unknown","summary":"bad"}}"#
            ),
        );

        let diff = store.scan_and_diff(&runs_dir);
        assert!(diff.is_empty());
        assert!(diff.notifications.is_empty());
        assert_eq!(store.len(), 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_nearest_existing_ancestor_when_runs_dir_missing() {
        let root = make_temp_dir("ancestor");
        let runs_dir = root.join("nested").join("data").join("runs");

        let target = resolve_watch_target(&runs_dir).expect("root exists as ancestor");
        assert_eq!(target.path, root);
        assert_eq!(target.mode, RecursiveMode::NonRecursive);
        assert!(!target.is_runs_dir);
        assert_eq!(target.next_component, Some(OsString::from("nested")));

        fs::create_dir_all(&runs_dir).unwrap();
        let target_after = resolve_watch_target(&runs_dir).expect("runs_dir now exists");
        assert_eq!(target_after.path, runs_dir);
        assert_eq!(target_after.mode, RecursiveMode::Recursive);
        assert!(target_after.is_runs_dir);
        assert_eq!(target_after.next_component, None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn live_watcher_detects_missing_runs_dir_created_later_and_verdict_transition() {
        let root = make_temp_dir("live-missing");
        let runs_dir = root.join("alibai").join("runs");
        assert!(!runs_dir.exists());

        let (diff_tx, diff_rx) = mpsc::channel::<RunsDiff>();
        let mut handle = RunsWatcherHandle::start_with_callback(
            runs_dir.clone(),
            Duration::from_millis(60),
            Duration::from_millis(300),
            move |diff| {
                let _ = diff_tx.send(diff);
            },
        )
        .expect("watcher should start even when runs_dir is missing");

        // Give OS watcher a brief moment to attach.
        thread::sleep(Duration::from_millis(120));

        // Now create `alibai/runs/` and write a brand-new in-progress run.
        let run_id = "44444444-4444-4444-8444-000000000001";
        let run_running = format!(
            r#"{{"formatVersion":2,"id":"{run_id}","title":"Late-created dir run","createdAt":"2026-06-03T10:00:00.000Z","project":{{"name":"late-app","commonDir":"/tmp/l/.git","worktree":"/tmp/l"}}}}"#
        );
        write_run_json(&runs_dir, run_id, &run_running);

        let first = diff_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("watcher should detect run after runs_dir creation");
        assert_eq!(first.added, vec![run_id.to_string()]);
        assert_eq!(first.notifications.len(), 1);
        assert_eq!(first.notifications[0].kind, RunNotificationKind::NewRun);

        // Now update the run's verdict to pass -> should fire VerdictChanged.
        let run_passed = format!(
            r#"{{"formatVersion":2,"id":"{run_id}","title":"Late-created dir run","createdAt":"2026-06-03T10:00:00.000Z","endedAt":"2026-06-03T10:01:00.000Z","verdict":"pass","summary":"Looks good","project":{{"name":"late-app","commonDir":"/tmp/l/.git","worktree":"/tmp/l"}}}}"#
        );
        write_run_json(&runs_dir, run_id, &run_passed);

        let second = diff_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("watcher should detect verdict transition");
        assert_eq!(second.modified, vec![run_id.to_string()]);
        assert_eq!(second.notifications.len(), 1);
        assert_eq!(
            second.notifications[0].kind,
            RunNotificationKind::VerdictChanged {
                previous: Verdict::InProgress
            }
        );
        assert_eq!(second.notifications[0].verdict, Verdict::Pass);

        handle.shutdown();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn shutdown_join_completes_promptly_without_deadlock_when_ui_refresh_overlaps_quit() {
        use crate::lifecycle::AppLifecycle;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let root = make_temp_dir("quit-overlap");
        let runs_dir = root.join("alibai").join("runs");
        fs::create_dir_all(&runs_dir).unwrap();

        let lifecycle = Arc::new(AppLifecycle::new());
        let main_thread_queue: Arc<Mutex<Vec<Box<dyn FnOnce() + Send>>>> =
            Arc::new(Mutex::new(Vec::new()));
        let refresh_count = Arc::new(AtomicUsize::new(0));
        let (scheduled_tx, scheduled_rx) = mpsc::channel::<()>();

        let lifecycle_for_cb = Arc::clone(&lifecycle);
        let queue_for_cb = Arc::clone(&main_thread_queue);
        let refresh_for_cb = Arc::clone(&refresh_count);

        let mut handle = RunsWatcherHandle::start_with_callback(
            runs_dir.clone(),
            Duration::from_millis(50),
            Duration::from_millis(200),
            move |_diff| {
                let lifecycle_check = Arc::clone(&lifecycle_for_cb);
                let queue = Arc::clone(&queue_for_cb);
                let refreshes = Arc::clone(&refresh_for_cb);
                let tx = scheduled_tx.clone();
                dispatch_ui_refresh_nonblocking(
                    move || lifecycle_check.is_quitting(),
                    move |task| {
                        queue.lock().unwrap().push(task);
                        let _ = tx.send(());
                    },
                    move || {
                        refreshes.fetch_add(1, Ordering::SeqCst);
                    },
                );
            },
        )
        .expect("watcher should start");

        thread::sleep(Duration::from_millis(120));

        // Trigger a real filesystem change so the watcher callback runs and enqueues
        // a main-thread UI refresh while the simulated main thread is NOT draining its queue.
        let run_id = "55555555-5555-4555-8555-000000000001";
        let run_json = format!(
            r#"{{"formatVersion":2,"id":"{run_id}","title":"Quit overlap run","createdAt":"2026-06-04T10:00:00.000Z","project":{{"name":"quit-app","commonDir":"/tmp/q/.git","worktree":"/tmp/q"}}}}"#
        );
        write_run_json(&runs_dir, run_id, &run_json);

        scheduled_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("watcher should enqueue non-blocking main-thread UI update");

        // Simulate RunEvent::Exit on the main thread: mark quitting and join the watcher
        // thread BEFORE draining `main_thread_queue`. If the watcher thread had blocked
        // waiting on a synchronous main-thread response, this `shutdown()` would deadlock.
        lifecycle.request_quit();
        let started = Instant::now();
        handle.shutdown();
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "watcher shutdown/join should finish promptly without deadlocking, took {:?}",
            started.elapsed()
        );

        // Drain the queued main-thread closures after Quit: inner is_quitting() check must
        // skip executing the tray/UI refresh.
        let pending: Vec<_> = main_thread_queue.lock().unwrap().drain(..).collect();
        assert!(
            !pending.is_empty(),
            "at least one main-thread UI closure should have been queued"
        );
        for task in pending {
            task();
        }
        assert_eq!(
            refresh_count.load(Ordering::SeqCst),
            0,
            "queued UI refresh must skip execution once quitting is set"
        );

        // Confirm the non-quitting path still executes normally.
        let active_lifecycle = Arc::new(AppLifecycle::new());
        let active_refreshes = Arc::new(AtomicUsize::new(0));
        let active_check = Arc::clone(&active_lifecycle);
        let active_counter = Arc::clone(&active_refreshes);
        dispatch_ui_refresh_nonblocking(
            move || active_check.is_quitting(),
            |task| task(),
            move || {
                active_counter.fetch_add(1, Ordering::SeqCst);
            },
        );
        assert_eq!(active_refreshes.load(Ordering::SeqCst), 1);

        let _ = fs::remove_dir_all(&root);
    }
}
