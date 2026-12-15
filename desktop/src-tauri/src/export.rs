use crate::lifecycle::MAIN_WINDOW_LABEL;
use serde::Serialize;
use std::collections::hash_map::RandomState;
use std::collections::{HashMap, VecDeque};
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::webview::{DownloadEvent, PageLoadEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use url::Url;

pub const DOWNLOAD_FINISHED_EVENT: &str = "alibai://download-finished";
pub const PRINT_WINDOW_LABEL_PREFIX: &str = "print-report-";

const MAX_PRINT_HTML_BYTES: usize = 64 * 1024 * 1024;
const PRINT_LOAD_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_PENDING_DOWNLOADS: usize = 64;
const MAX_ALLOWED_DOWNLOADS: usize = 64;

static PRINT_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFinishedPayload {
    pub success: bool,
    pub path: Option<String>,
    pub display_path: Option<String>,
    pub request_id: Option<String>,
}

#[derive(Debug, Clone)]
struct PendingDownload {
    destination: PathBuf,
    request_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinishedDownload {
    pub path: Option<PathBuf>,
    pub request_id: Option<String>,
}

fn normalize_download_url(url: &str) -> &str {
    url.split('#').next().unwrap_or(url).trim()
}

pub fn validate_html_export_registration(
    request_id: &str,
    url: &str,
    sidecar_url: Option<&Url>,
) -> Result<(String, String), String> {
    let req = request_id.trim();
    if req.is_empty()
        || req.len() > 128
        || !req
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid HTML export request ID.".to_owned());
    }
    let normalized = normalize_download_url(url);
    let inner_str = normalized
        .strip_prefix("blob:")
        .ok_or_else(|| "HTML export URL must be a local blob URL.".to_owned())?;
    let inner_url =
        Url::parse(inner_str).map_err(|_| "Invalid HTML export blob URL.".to_owned())?;
    if !crate::is_local_viewer_url(Some(&inner_url), sidecar_url) {
        return Err("HTML export blob URL must match the local viewer origin.".to_owned());
    }
    Ok((req.to_owned(), normalized.to_owned()))
}

#[derive(Debug, Default)]
pub struct DownloadTracker {
    registered_requests: HashMap<String, String>,
    registered_order: VecDeque<String>,
    pending: HashMap<String, VecDeque<PendingDownload>>,
    pending_order: VecDeque<String>,
    allowed_paths: VecDeque<PathBuf>,
}

impl DownloadTracker {
    pub fn register_request(&mut self, url: &str, request_id: String) {
        let key = normalize_download_url(url);
        if key.is_empty() || request_id.trim().is_empty() {
            return;
        }
        if !self.registered_requests.contains_key(key)
            && self.registered_requests.len() >= MAX_PENDING_DOWNLOADS
        {
            while let Some(oldest) = self.registered_order.pop_front() {
                if self.registered_requests.remove(&oldest).is_some() {
                    break;
                }
            }
        }
        self.registered_requests
            .insert(key.to_owned(), request_id.trim().to_owned());
        if let Some(pos) = self.registered_order.iter().position(|entry| entry == key) {
            self.registered_order.remove(pos);
        }
        self.registered_order.push_back(key.to_owned());
    }

    pub fn record_requested(&mut self, url: &str, destination: PathBuf) {
        if !destination.is_absolute() {
            return;
        }
        let key = normalize_download_url(url);
        let request_id = self.registered_requests.remove(key);
        if request_id.is_some() {
            if let Some(pos) = self.registered_order.iter().position(|entry| entry == key) {
                self.registered_order.remove(pos);
            }
        }
        let total_pending: usize = self.pending.values().map(VecDeque::len).sum();
        if total_pending >= MAX_PENDING_DOWNLOADS {
            while let Some(oldest_url) = self.pending_order.pop_front() {
                if let Some(queue) = self.pending.get_mut(&oldest_url) {
                    queue.pop_front();
                    if queue.is_empty() {
                        self.pending.remove(&oldest_url);
                    }
                    break;
                }
            }
        }
        self.pending
            .entry(key.to_owned())
            .or_default()
            .push_back(PendingDownload {
                destination,
                request_id,
            });
        self.pending_order.push_back(key.to_owned());
    }

    pub fn finish(
        &mut self,
        url: &str,
        reported_path: Option<PathBuf>,
        success: bool,
    ) -> FinishedDownload {
        let key = normalize_download_url(url);
        let mapped = if let Some(queue) = self.pending.get_mut(key) {
            let item = queue.pop_front();
            if queue.is_empty() {
                self.pending.remove(key);
            }
            item
        } else {
            None
        };

        if let Some(pos) = self.pending_order.iter().position(|entry| entry == key) {
            self.pending_order.remove(pos);
        }

        let fallback_request_id = self.registered_requests.remove(key);
        if fallback_request_id.is_some() {
            if let Some(pos) = self.registered_order.iter().position(|entry| entry == key) {
                self.registered_order.remove(pos);
            }
        }

        let (mapped_path, request_id) = match mapped {
            Some(entry) => (Some(entry.destination), entry.request_id.or(fallback_request_id)),
            None => (None, fallback_request_id),
        };

        let resolved = reported_path.or(mapped_path);
        if success {
            if let Some(ref path) = resolved {
                self.allow_path(path.clone());
            }
        }
        FinishedDownload {
            path: resolved,
            request_id,
        }
    }

    fn allow_path(&mut self, path: PathBuf) {
        if !path.is_absolute() {
            return;
        }
        let normalized = std::fs::canonicalize(&path).unwrap_or(path);
        if let Some(pos) = self.allowed_paths.iter().position(|p| p == &normalized) {
            self.allowed_paths.remove(pos);
        }
        if self.allowed_paths.len() >= MAX_ALLOWED_DOWNLOADS {
            self.allowed_paths.pop_front();
        }
        self.allowed_paths.push_back(normalized);
    }

    pub fn resolve_allowed_path(&self, candidate: &Path) -> Option<PathBuf> {
        if !candidate.is_absolute() {
            return None;
        }
        let canonical = std::fs::canonicalize(candidate).ok();
        for allowed in self.allowed_paths.iter().rev() {
            if allowed == candidate {
                return Some(allowed.clone());
            }
            if let Some(ref canon) = canonical {
                if allowed == canon {
                    return Some(allowed.clone());
                }
                if let Ok(allowed_canon) = std::fs::canonicalize(allowed) {
                    if &allowed_canon == canon {
                        return Some(allowed_canon);
                    }
                }
            }
        }
        None
    }
}

pub struct ExportState {
    pub downloads: Mutex<DownloadTracker>,
    printing: AtomicBool,
}

impl Default for ExportState {
    fn default() -> Self {
        Self {
            downloads: Mutex::new(DownloadTracker::default()),
            printing: AtomicBool::new(false),
        }
    }
}

pub fn format_display_path(path: &Path, home: Option<&Path>) -> String {
    if let Some(home_dir) = home {
        if !home_dir.as_os_str().is_empty() {
            if let Ok(rel) = path.strip_prefix(home_dir) {
                if rel.as_os_str().is_empty() {
                    return "~".to_owned();
                }
                return format!("~/{}", rel.display());
            }
        }
    }
    path.display().to_string()
}

fn current_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub fn build_download_payload(
    path: Option<&Path>,
    success: bool,
    home: Option<&Path>,
    request_id: Option<String>,
) -> DownloadFinishedPayload {
    let path_str = path.map(|p| p.display().to_string());
    let display_path = path.map(|p| format_display_path(p, home));
    DownloadFinishedPayload {
        success,
        path: path_str,
        display_path,
        request_id,
    }
}

pub fn handle_download_event<R: Runtime>(webview: &Webview<R>, event: DownloadEvent<'_>) -> bool {
    let app = webview.app_handle();
    let state = app.state::<ExportState>();

    match event {
        DownloadEvent::Requested { url, destination } => {
            if let Ok(mut tracker) = state.downloads.lock() {
                tracker.record_requested(url.as_str(), destination.clone());
            }
            true
        }
        DownloadEvent::Finished { url, path, success } => {
            let finished = state
                .downloads
                .lock()
                .ok()
                .map(|mut tracker| tracker.finish(url.as_str(), path, success))
                .unwrap_or(FinishedDownload {
                    path: None,
                    request_id: None,
                });
            let home = current_home_dir();
            let payload = build_download_payload(
                finished.path.as_deref(),
                success,
                home.as_deref(),
                finished.request_id,
            );
            let _ = webview.emit(DOWNLOAD_FINISHED_EVENT, payload);
            true
        }
        _ => true,
    }
}

pub fn validate_print_html(html: &str) -> Result<(), String> {
    if html.trim().is_empty() {
        return Err("Report HTML is empty.".to_owned());
    }
    if html.len() > MAX_PRINT_HTML_BYTES {
        return Err(format!(
            "Report HTML exceeds the {} MiB limit.",
            MAX_PRINT_HTML_BYTES / (1024 * 1024)
        ));
    }
    Ok(())
}

fn generate_print_token(id: u64) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut h1 = RandomState::new().build_hasher();
    h1.write_u64(id);
    h1.write_u128(nanos);
    h1.write_u32(std::process::id());
    let part1 = h1.finish();

    let mut h2 = RandomState::new().build_hasher();
    h2.write_u64(part1);
    h2.write_u64(id.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    let part2 = h2.finish();

    format!("{part1:016x}{part2:016x}")
}

struct PrintHtmlServer {
    addr: SocketAddr,
    url: Url,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

impl PrintHtmlServer {
    fn start(html: Vec<u8>, id: u64) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|err| format!("Failed to bind local print server: {err}"))?;
        let addr = listener
            .local_addr()
            .map_err(|err| format!("Failed to inspect local print server address: {err}"))?;
        let token = generate_print_token(id);
        let expected_path = format!("/{token}.html");
        let url = Url::parse(&format!("http://127.0.0.1:{}{expected_path}", addr.port()))
            .map_err(|err| format!("Failed to build local print URL: {err}"))?;
        let stop = Arc::new(AtomicBool::new(false));
        let stop_thread = Arc::clone(&stop);
        let body = Arc::new(html);

        let handle = thread::spawn(move || {
            for incoming in listener.incoming() {
                if stop_thread.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = incoming else {
                    break;
                };
                serve_print_connection(stream, &expected_path, &body);
            }
        });

        Ok(Self {
            addr,
            url,
            stop,
            handle: Some(handle),
        })
    }

    fn url(&self) -> Url {
        self.url.clone()
    }
}

impl Drop for PrintHtmlServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.addr);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn serve_print_connection(mut stream: TcpStream, expected_path: &str, body: &[u8]) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let mut request_line = String::new();
    {
        let mut reader = BufReader::new(&stream);
        if reader.read_line(&mut request_line).is_err() {
            return;
        }
    }

    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    if (method == "GET" || method == "HEAD") && path == expected_path {
        let header = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = stream.write_all(header.as_bytes());
        if method == "GET" {
            let _ = stream.write_all(body);
        }
        let _ = stream.flush();
    } else {
        let _ = stream.write_all(
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        let _ = stream.flush();
    }
}

struct PrintLockGuard<'a>(&'a AtomicBool);

impl Drop for PrintLockGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[cfg(target_os = "macos")]
mod macos_print {
    use crate::lifecycle::MAIN_WINDOW_LABEL;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, Bool, NSObject, NSObjectProtocol};
    use objc2::{define_class, sel, AnyThread};
    use objc2_app_kit::{NSPrintInfo, NSPrintOperation, NSWindow};
    use objc2_foundation::NSCopying;
    use objc2_web_kit::WKWebView;
    use std::ffi::c_void;
    use std::sync::{mpsc, OnceLock};
    use tauri::{AppHandle, Manager, WebviewWindow};

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "AlibaiPrintDelegate"]
        pub struct AlibaiPrintDelegate;

        unsafe impl NSObjectProtocol for AlibaiPrintDelegate {}

        impl AlibaiPrintDelegate {
            #[unsafe(method(printOperationDidRun:success:contextInfo:))]
            fn print_operation_did_run(
                &self,
                _operation: &NSPrintOperation,
                _success: Bool,
                context_info: *mut c_void,
            ) {
                if !context_info.is_null() {
                    // SAFETY: context_info was allocated with Box::into_raw right before running the modal print operation.
                    let tx = unsafe {
                        Box::from_raw(context_info as *mut mpsc::Sender<Result<(), String>>)
                    };
                    let _ = tx.send(Ok(()));
                }
            }
        }
    );

    struct SendPtr(*const AnyObject);
    // SAFETY: AlibaiPrintDelegate is stateless and only accessed on the AppKit main thread.
    unsafe impl Send for SendPtr {}
    unsafe impl Sync for SendPtr {}

    static PRINT_DELEGATE: OnceLock<SendPtr> = OnceLock::new();

    fn shared_print_delegate() -> &'static AnyObject {
        let ptr = PRINT_DELEGATE
            .get_or_init(|| {
                let delegate: Retained<AlibaiPrintDelegate> =
                    unsafe { objc2::msg_send![AlibaiPrintDelegate::alloc(), init] };
                let raw = Retained::into_raw(delegate) as *const AnyObject;
                SendPtr(raw)
            })
            .0;
        // SAFETY: PRINT_DELEGATE retains the object for the lifetime of the process.
        unsafe { &*ptr }
    }

    pub fn run_native_print(
        app: &AppHandle,
        print_window: &WebviewWindow,
        done_tx: mpsc::Sender<Result<(), String>>,
    ) -> Result<(), String> {
        let app_handle = app.clone();
        print_window
            .with_webview(move |platform_webview| {
                let wk_ptr = platform_webview.inner().cast::<WKWebView>();
                if wk_ptr.is_null() {
                    let _ = done_tx.send(Err("Print webview handle is unavailable.".to_owned()));
                    return;
                }

                // SAFETY: with_webview runs on the macOS main thread with a valid WKWebView pointer.
                unsafe {
                    let wk_webview: &WKWebView = &*wk_ptr;
                    if !wk_webview.respondsToSelector(sel!(printOperationWithPrintInfo:)) {
                        let _ = done_tx.send(Err(
                            "WKWebView print operation is unavailable on this macOS version."
                                .to_owned(),
                        ));
                        return;
                    }

                    let print_info = NSPrintInfo::sharedPrintInfo().copy();
                    let print_operation = wk_webview.printOperationWithPrintInfo(&print_info);
                    print_operation.setCanSpawnSeparateThread(true);

                    let main_ns_window = app_handle
                        .get_webview_window(MAIN_WINDOW_LABEL)
                        .filter(|win| win.is_visible().unwrap_or(false))
                        .and_then(|win| win.ns_window().ok())
                        .and_then(|ptr| {
                            if ptr.is_null() {
                                None
                            } else {
                                Some(&*(ptr.cast::<NSWindow>()))
                            }
                        });

                    if let Some(doc_window) = main_ns_window {
                        let delegate = shared_print_delegate();
                        let ctx = Box::into_raw(Box::new(done_tx)) as *mut c_void;
                        print_operation
                            .runOperationModalForWindow_delegate_didRunSelector_contextInfo(
                                doc_window,
                                Some(delegate),
                                Some(sel!(printOperationDidRun:success:contextInfo:)),
                                ctx,
                            );
                    } else {
                        let _ = print_operation.runOperation();
                        let _ = done_tx.send(Ok(()));
                    }
                }
            })
            .map_err(|err| format!("Failed to access print webview: {err}"))
    }
}

#[cfg(not(target_os = "macos"))]
mod fallback_print {
    use std::sync::mpsc;
    use tauri::{AppHandle, WebviewWindow};

    pub fn run_native_print(
        _app: &AppHandle,
        print_window: &WebviewWindow,
        done_tx: mpsc::Sender<Result<(), String>>,
    ) -> Result<(), String> {
        let result = print_window
            .print()
            .map_err(|err| format!("Failed to open print dialog: {err}"));
        let _ = done_tx.send(result);
        Ok(())
    }
}

#[cfg(test)]
pub(crate) fn validate_guarded_print_entry(
    window_label: &str,
    current_url: Option<&Url>,
    sidecar_url: Option<&Url>,
    html: &str,
) -> Result<(), String> {
    crate::validate_local_viewer_origin(window_label, current_url, sidecar_url)?;
    validate_print_html(html)
}

#[cfg(test)]
pub(crate) fn validate_guarded_reveal_entry(
    window_label: &str,
    current_url: Option<&Url>,
    sidecar_url: Option<&Url>,
    path: &str,
) -> Result<(), String> {
    crate::validate_local_viewer_origin(window_label, current_url, sidecar_url)?;
    if path.trim().is_empty() {
        return Err("Download path is empty.".to_owned());
    }
    Ok(())
}

#[tauri::command]
pub async fn print_report_html(
    window: WebviewWindow,
    app: AppHandle,
    html: String,
) -> Result<(), String> {
    crate::require_local_viewer_origin(&window, &app)?;
    validate_print_html(&html)?;

    let state = app.state::<ExportState>();
    if state
        .printing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("A print dialog is already open.".to_owned());
    }
    let _print_guard = PrintLockGuard(&state.printing);

    let id = PRINT_COUNTER.fetch_add(1, Ordering::Relaxed);
    let label = format!("{PRINT_WINDOW_LABEL_PREFIX}{id}");
    let server = PrintHtmlServer::start(html.into_bytes(), id)?;
    let target_url = server.url();

    let (load_tx, load_rx) = mpsc::channel::<Result<(), String>>();
    let (done_tx, done_rx) = mpsc::channel::<Result<(), String>>();

    let load_triggered = Arc::new(AtomicBool::new(false));
    let load_triggered_cb = Arc::clone(&load_triggered);
    let expected_url = target_url.clone();
    let app_for_load = app.clone();
    let load_tx_cb = load_tx.clone();
    let done_tx_cb = done_tx.clone();

    let print_window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(target_url))
        .title("Print Report")
        .inner_size(1056.0, 840.0)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .on_page_load(move |window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            if payload.url().as_str() != expected_url.as_str() {
                return;
            }
            if load_triggered_cb.swap(true, Ordering::SeqCst) {
                return;
            }

            let launch_result = {
                #[cfg(target_os = "macos")]
                {
                    macos_print::run_native_print(&app_for_load, &window, done_tx_cb.clone())
                }
                #[cfg(not(target_os = "macos"))]
                {
                    fallback_print::run_native_print(&app_for_load, &window, done_tx_cb.clone())
                }
            };

            let _ = load_tx_cb.send(launch_result);
        })
        .build()
        .map_err(|err| format!("Failed to create hidden print window: {err}"))?;

    let done_tx_destroyed = done_tx.clone();
    let load_tx_destroyed = load_tx.clone();
    print_window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = load_tx_destroyed.send(Err("Print window closed before loading.".to_owned()));
            let _ = done_tx_destroyed.send(Ok(()));
        }
    });

    let result = tauri::async_runtime::spawn_blocking(move || {
        match load_rx.recv_timeout(PRINT_LOAD_TIMEOUT) {
            Ok(Ok(())) => {}
            Ok(Err(err)) => return Err(err),
            Err(_) => return Err("Timed out preparing report for printing.".to_owned()),
        }

        match done_rx.recv() {
            Ok(res) => res,
            Err(_) => Ok(()),
        }
    })
    .await
    .map_err(|err| format!("Print task failed: {err}"))?;

    let _ = print_window.destroy();
    drop(server);

    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if main_window.is_visible().unwrap_or(false) {
            let _ = main_window.set_focus();
        }
    }

    result
}

#[tauri::command]
pub fn register_html_export(
    window: WebviewWindow,
    app: AppHandle,
    state: tauri::State<'_, ExportState>,
    request_id: String,
    url: String,
) -> Result<(), String> {
    crate::require_local_viewer_origin(&window, &app)?;
    let expected = app
        .state::<crate::SidecarUrlState>()
        .0
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    let (valid_request_id, valid_url) =
        validate_html_export_registration(&request_id, &url, expected.as_ref())?;
    state
        .downloads
        .lock()
        .map_err(|_| "Failed to lock download state.".to_owned())?
        .register_request(&valid_url, valid_request_id);
    Ok(())
}

#[tauri::command]
pub fn reveal_in_finder(
    window: WebviewWindow,
    app: AppHandle,
    state: tauri::State<'_, ExportState>,
    path: String,
) -> Result<(), String> {
    crate::require_local_viewer_origin(&window, &app)?;
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Download path is empty.".to_owned());
    }
    let candidate = PathBuf::from(trimmed);
    let allowed = state
        .downloads
        .lock()
        .map_err(|_| "Failed to lock download state.".to_owned())?
        .resolve_allowed_path(&candidate)
        .ok_or_else(|| "Path is not in the recent downloads allow-list.".to_owned())?;

    if !allowed.exists() {
        return Err("Downloaded file no longer exists.".to_owned());
    }

    reveal_path_in_os(&allowed)
}

#[cfg(target_os = "macos")]
fn reveal_path_in_os(path: &Path) -> Result<(), String> {
    let status = std::process::Command::new("/usr/bin/open")
        .arg("-R")
        .arg(path)
        .status()
        .map_err(|err| format!("Failed to invoke Finder: {err}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Finder exited with status {status}"))
    }
}

#[cfg(not(target_os = "macos"))]
fn reveal_path_in_os(_path: &Path) -> Result<(), String> {
    Err("Reveal in Finder is only supported on macOS.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Read;

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "alibai-export-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn tracks_requested_downloads_and_enforces_allow_list() {
        let root = make_temp_dir("tracker");
        let saved_file = root.join("alibai-12345678.html");
        let unrelated_file = root.join("secret.txt");
        fs::write(&saved_file, "<!doctype html>").unwrap();
        fs::write(&unrelated_file, "do not reveal").unwrap();

        let mut tracker = DownloadTracker::default();
        let blob_url = "blob:http://127.0.0.1:43123/11111111-1111-4111-8111-111111111111";

        tracker.record_requested(blob_url, saved_file.clone());

        // Not allowed until download actually finishes successfully.
        assert_eq!(tracker.resolve_allowed_path(&saved_file), None);

        // macOS wry passes path = None on Finished; tracker must return recorded destination.
        let finished = tracker.finish(blob_url, None, true);
        assert_eq!(finished.path.as_deref(), Some(saved_file.as_path()));
        assert_eq!(finished.request_id, None);

        // Completed file is now allowed; arbitrary or relative paths are strictly rejected.
        assert!(tracker.resolve_allowed_path(&saved_file).is_some());
        assert_eq!(tracker.resolve_allowed_path(&unrelated_file), None);
        assert_eq!(
            tracker.resolve_allowed_path(Path::new("relative/alibai.html")),
            None
        );
        assert_eq!(tracker.resolve_allowed_path(Path::new("/etc/passwd")), None);

        // Failed downloads are NOT added to the allow-list.
        let failed_file = root.join("alibai-failed.html");
        fs::write(&failed_file, "partial").unwrap();
        let failed_url = "blob:http://127.0.0.1:43123/22222222-2222-4222-8222-222222222222";
        tracker.record_requested(failed_url, failed_file.clone());
        let failed_finished = tracker.finish(failed_url, None, false);
        assert_eq!(failed_finished.path.as_deref(), Some(failed_file.as_path()));
        assert_eq!(failed_finished.request_id, None);
        assert_eq!(tracker.resolve_allowed_path(&failed_file), None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn correlates_html_export_request_ids_even_out_of_order() {
        let root = make_temp_dir("request-id");
        let file1 = root.join("attempt-1.html");
        let file2 = root.join("attempt-2.html");
        fs::write(&file1, "<!doctype html>1").unwrap();
        fs::write(&file2, "<!doctype html>2").unwrap();

        let sidecar = Url::parse("http://127.0.0.1:43123/").unwrap();
        let blob1 = "blob:http://127.0.0.1:43123/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let blob2 = "blob:http://127.0.0.1:43123/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

        let (req1, url1) =
            validate_html_export_registration("req-attempt-1", blob1, Some(&sidecar)).unwrap();
        let (req2, url2) =
            validate_html_export_registration("req-attempt-2", blob2, Some(&sidecar)).unwrap();

        // Reject cross-origin blob URLs and invalid request IDs.
        assert!(validate_html_export_registration("", blob1, Some(&sidecar)).is_err());
        assert!(validate_html_export_registration("req 1", blob1, Some(&sidecar)).is_err());
        assert!(validate_html_export_registration(
            "req-ok",
            "blob:http://127.0.0.1:99999/other",
            Some(&sidecar)
        )
        .is_err());
        assert!(validate_html_export_registration(
            "req-ok",
            "https://evil.example/file.html",
            Some(&sidecar)
        )
        .is_err());

        let mut tracker = DownloadTracker::default();
        tracker.register_request(&url1, req1.clone());
        tracker.record_requested(&url1, file1.clone());

        tracker.register_request(&url2, req2.clone());
        tracker.record_requested(&url2, file2.clone());

        // Attempt #2 finishes before stale Attempt #1 -> each must echo its exact requestId!
        let fin2 = tracker.finish(&url2, None, true);
        assert_eq!(fin2.request_id.as_deref(), Some("req-attempt-2"));
        assert_eq!(fin2.path.as_deref(), Some(file2.as_path()));

        let fin1 = tracker.finish(&url1, None, true);
        assert_eq!(fin1.request_id.as_deref(), Some("req-attempt-1"));
        assert_eq!(fin1.path.as_deref(), Some(file1.as_path()));

        let payload = build_download_payload(fin1.path.as_deref(), true, None, fin1.request_id);
        assert_eq!(payload.request_id.as_deref(), Some("req-attempt-1"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn allow_list_is_bounded_and_evicts_oldest() {
        let root = make_temp_dir("bounded");
        let mut tracker = DownloadTracker::default();
        let mut paths = Vec::new();

        for idx in 0..(MAX_ALLOWED_DOWNLOADS + 5) {
            let p = root.join(format!("report-{idx}.html"));
            let url = format!("blob:http://127.0.0.1:43123/{idx}");
            tracker.record_requested(&url, p.clone());
            tracker.finish(&url, None, true);
            paths.push(p);
        }

        // Oldest 5 entries should be evicted.
        for evicted in &paths[..5] {
            assert_eq!(tracker.resolve_allowed_path(evicted), None);
        }
        // Most recent entries remain allowed.
        for retained in &paths[5..] {
            assert!(tracker.resolve_allowed_path(retained).is_some());
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn formats_home_abbreviated_display_paths() {
        let home = Path::new("/Users/tester");
        assert_eq!(
            format_display_path(Path::new("/Users/tester/Downloads/alibai-abc12345.html"), Some(home)),
            "~/Downloads/alibai-abc12345.html"
        );
        assert_eq!(
            format_display_path(Path::new("/tmp/alibai-abc12345.html"), Some(home)),
            "/tmp/alibai-abc12345.html"
        );
        assert_eq!(
            format_display_path(Path::new("/Users/tester/Downloads/alibai.html"), None),
            "/Users/tester/Downloads/alibai.html"
        );
    }

    #[test]
    fn validates_print_html_size_and_emptiness() {
        assert!(validate_print_html("").is_err());
        assert!(validate_print_html("   \n\t ").is_err());
        assert!(validate_print_html("<!doctype html><html></html>").is_ok());
    }

    #[test]
    fn one_shot_print_server_serves_only_tokenized_html() {
        let html = "<!doctype html><html><body>Print Test</body></html>";
        let server = PrintHtmlServer::start(html.as_bytes().to_vec(), 42).unwrap();
        let url = server.url();
        let addr = SocketAddr::from(([127, 0, 0, 1], url.port().unwrap()));

        // Valid tokenized path returns 200 with HTML body.
        let mut stream = TcpStream::connect(addr).unwrap();
        write!(
            stream,
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            url.path()
        )
        .unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).unwrap();
        assert!(resp.starts_with("HTTP/1.1 200 OK\r\n"));
        assert!(resp.contains("Content-Type: text/html; charset=utf-8"));
        assert!(resp.ends_with(html));

        // Unknown path returns 404.
        let mut bad_stream = TcpStream::connect(addr).unwrap();
        write!(
            bad_stream,
            "GET /wrong.html HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut bad_resp = String::new();
        bad_stream.read_to_string(&mut bad_resp).unwrap();
        assert!(bad_resp.starts_with("HTTP/1.1 404 Not Found\r\n"));

        drop(server);
    }
}
