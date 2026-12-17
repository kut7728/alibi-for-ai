use serde::Deserialize;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use url::Url;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(50);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);
pub const DESKTOP_SESSION_TOKEN_ENV: &str = "ALIBAI_DESKTOP_SESSION_TOKEN";

/// Generates a 256-bit (64 lowercase hex char) per-launch desktop session token
/// using the OS CSPRNG via `ring::rand::SystemRandom`.
pub fn generate_desktop_session_token() -> String {
    use ring::rand::{SecureRandom, SystemRandom};

    let mut bytes = [0u8; 32];
    let rng = SystemRandom::new();
    let filled = rng.fill(&mut bytes).is_ok() && !bytes.iter().all(|&b| b == 0);
    if !filled {
        #[cfg(unix)]
        {
            use std::io::Read;
            if let Ok(mut file) = std::fs::File::open("/dev/urandom") {
                let _ = file.read_exact(&mut bytes);
            }
        }
    }
    if bytes.iter().all(|&b| b == 0) {
        use std::collections::hash_map::RandomState;
        use std::hash::{BuildHasher, Hasher};
        for chunk in bytes.chunks_mut(8) {
            let v = RandomState::new().build_hasher().finish().to_ne_bytes();
            chunk.copy_from_slice(&v[..chunk.len()]);
        }
    }
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ReadyPayload {
    pub url: String,
    pub port: u16,
}

impl ReadyPayload {
    pub fn parsed_url(&self) -> Result<Url, String> {
        let parsed = Url::parse(&self.url)
            .map_err(|err| format!("Invalid sidecar URL '{}': {err}", self.url))?;
        if parsed.scheme() != "http" {
            return Err(format!("Sidecar URL must use http scheme: {}", self.url));
        }
        if parsed.host_str() != Some("127.0.0.1") {
            return Err(format!(
                "Sidecar URL must bind to 127.0.0.1 loopback: {}",
                self.url
            ));
        }
        if self.port == 0 || parsed.port() != Some(self.port) {
            return Err(format!(
                "Sidecar URL port does not match payload port {}: {}",
                self.port, self.url
            ));
        }
        Ok(parsed)
    }
}

pub fn parse_ready_line(line: &str) -> Result<ReadyPayload, String> {
    let trimmed = line.trim();
    let payload: ReadyPayload = serde_json::from_str(trimmed)
        .map_err(|err| format!("Failed to parse sidecar ready JSON '{trimmed}': {err}"))?;
    payload.parsed_url()?;
    Ok(payload)
}

pub fn resolve_sidecar_path() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("ALIBAI_SIDECAR_BIN") {
        let path = PathBuf::from(explicit.trim());
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "ALIBAI_SIDECAR_BIN points to a missing file: {}",
            path.display()
        ));
    }

    let bin_name = if cfg!(windows) {
        "alibai-sidecar.exe"
    } else {
        "alibai-sidecar"
    };

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = dir.join(bin_name);
            if bundled.is_file() {
                return Ok(bundled);
            }
        }
    }

    let triple_name = format!(
        "alibai-sidecar-{}{}",
        target_triple(),
        if cfg!(windows) { ".exe" } else { "" }
    );
    let dev_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("binaries")
        .join(triple_name);
    if dev_candidate.is_file() {
        return Ok(dev_candidate);
    }

    Err(format!(
        "Could not locate bundled sidecar '{bin_name}'. Run desktop/scripts/build-sidecar.sh first."
    ))
}

pub fn resolve_assets_dir(resource_dir: Option<&Path>) -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("ALIBAI_ASSETS_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }

    if let Some(dir) = resource_dir {
        if has_viewer_assets(dir) {
            return Some(dir.to_path_buf());
        }
    }

    let dev_resources = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources");
    if has_viewer_assets(&dev_resources) {
        return Some(dev_resources);
    }

    None
}

fn has_viewer_assets(dir: &Path) -> bool {
    dir.join("viewer").is_dir() && dir.join("browser").is_dir()
}

fn target_triple() -> &'static str {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "aarch64-apple-darwin"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "x86_64-apple-darwin"
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        "x86_64-unknown-linux-gnu"
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        "aarch64-unknown-linux-gnu"
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "x86_64-pc-windows-msvc"
    }
}

#[derive(Default)]
struct SidecarSlot {
    process: Option<SidecarProcess>,
    shutdown_requested: bool,
}

#[derive(Default)]
pub struct SidecarState(Mutex<SidecarSlot>);

impl SidecarState {
    /// Installs a newly spawned sidecar process unless shutdown has already been requested.
    /// If shutdown was already requested, immediately terminates `process` and returns `false`.
    pub fn install(&self, mut process: SidecarProcess) -> bool {
        let previous = {
            let Ok(mut guard) = self.0.lock() else {
                process.shutdown();
                return false;
            };
            if guard.shutdown_requested {
                drop(guard);
                process.shutdown();
                return false;
            }
            guard.process.replace(process)
        };
        if let Some(mut prev) = previous {
            prev.shutdown();
        }
        true
    }

    pub fn shutdown(&self) {
        let existing = {
            let Ok(mut guard) = self.0.lock() else {
                return;
            };
            guard.shutdown_requested = true;
            guard.process.take()
        };
        if let Some(mut proc) = existing {
            proc.shutdown();
        }
    }
}

pub struct SidecarProcess {
    child: Child,
    // Keeping stdin open lets `alibai serve` exit cleanly on EOF even if the parent terminates abruptly.
    stdin: Option<ChildStdin>,
    exited: bool,
}

impl SidecarProcess {
    pub fn spawn_cancellable(
        sidecar_bin: &Path,
        assets_dir: Option<&Path>,
        port: u16,
        session_token: Option<&str>,
        cancel: &AtomicBool,
    ) -> Result<(Self, ReadyPayload), String> {
        if cancel.load(Ordering::SeqCst) {
            return Err("Sidecar startup cancelled".to_string());
        }

        let mut command = Command::new(sidecar_bin);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        command
            .args([
                "serve",
                "--port",
                &port.to_string(),
                "--no-browser",
                "--json",
            ])
            .current_dir(std::env::temp_dir())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if let Some(dir) = assets_dir {
            command.env("ALIBAI_ASSETS_DIR", dir);
        }
        if let Some(token) = session_token.map(str::trim).filter(|t| !t.is_empty()) {
            command.env(DESKTOP_SESSION_TOKEN_ENV, token);
        }

        Self::spawn_command_cancellable(command, STARTUP_TIMEOUT, cancel)
    }

    fn spawn_command_cancellable(
        mut command: Command,
        timeout: Duration,
        cancel: &AtomicBool,
    ) -> Result<(Self, ReadyPayload), String> {
        if cancel.load(Ordering::SeqCst) {
            return Err("Sidecar startup cancelled".to_string());
        }

        let mut child = command
            .spawn()
            .map_err(|err| format!("Failed to spawn alibai sidecar: {err}"))?;

        let stdin = child.stdin.take();
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Sidecar stdout pipe was not captured".to_string())?;
        let stderr = child.stderr.take();

        if let Some(stderr) = stderr {
            thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    eprintln!("[alibai-sidecar] {line}");
                }
            });
        }

        let (tx, rx) = mpsc::channel::<Result<String, String>>();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut first_line = String::new();
            let result = match reader.read_line(&mut first_line) {
                Ok(0) => Err("Sidecar exited before printing a ready JSON line".to_string()),
                Ok(_) => Ok(first_line),
                Err(err) => Err(format!("Failed reading sidecar stdout: {err}")),
            };
            let _ = tx.send(result);
            // Drain any remaining stdout lines so the child never blocks on a full pipe.
            let mut sink = String::new();
            while matches!(reader.read_line(&mut sink), Ok(n) if n > 0) {
                sink.clear();
            }
        });

        let mut process = Self {
            child,
            stdin,
            exited: false,
        };

        let deadline = Instant::now() + timeout;
        let ready_line = loop {
            if cancel.load(Ordering::SeqCst) {
                process.shutdown();
                return Err("Sidecar startup cancelled".to_string());
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                process.shutdown();
                return Err(format!(
                    "Timed out after {}s waiting for sidecar ready JSON",
                    timeout.as_secs()
                ));
            }

            let step = remaining.min(CANCEL_POLL_INTERVAL);
            match rx.recv_timeout(step) {
                Ok(Ok(line)) => break line,
                Ok(Err(err)) => {
                    process.shutdown();
                    return Err(err);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    process.shutdown();
                    return Err("Sidecar exited before printing a ready JSON line".to_string());
                }
            }
        };

        if cancel.load(Ordering::SeqCst) {
            process.shutdown();
            return Err("Sidecar startup cancelled".to_string());
        }

        match parse_ready_line(&ready_line) {
            Ok(payload) => Ok((process, payload)),
            Err(err) => {
                process.shutdown();
                Err(err)
            }
        }
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn shutdown(&mut self) {
        if self.exited {
            return;
        }
        // Close stdin first so `alibai serve` triggers its clean EOF shutdown path.
        self.stdin.take();

        let deadline = Instant::now() + SHUTDOWN_GRACE;
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(_)) => {
                    self.exited = true;
                    return;
                }
                Ok(None) => thread::sleep(Duration::from_millis(20)),
                Err(_) => break,
            }
        }

        let _ = self.child.kill();
        let _ = self.child.wait();
        self.exited = true;
    }
}

impl Drop for SidecarProcess {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_distinct_256_bit_hex_session_tokens() {
        let first = generate_desktop_session_token();
        let second = generate_desktop_session_token();
        assert_eq!(first.len(), 64);
        assert_eq!(second.len(), 64);
        assert!(first.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert!(second.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        assert_ne!(first, second);
    }

    #[test]
    fn parses_valid_loopback_ready_payload() {
        let payload = parse_ready_line(r#"{"url":"http://127.0.0.1:43123","port":43123}"#)
            .expect("valid ready JSON should parse");
        assert_eq!(payload.port, 43123);
        assert_eq!(payload.url, "http://127.0.0.1:43123");
        assert_eq!(
            payload.parsed_url().unwrap().as_str(),
            "http://127.0.0.1:43123/"
        );
    }

    #[test]
    fn parses_valid_ready_payload_with_query() {
        let payload =
            parse_ready_line(r#"{"url":"http://127.0.0.1:43123/?lang=ko","port":43123}"#)
                .expect("valid ready JSON with query should parse");
        assert_eq!(
            payload.parsed_url().unwrap().as_str(),
            "http://127.0.0.1:43123/?lang=ko"
        );
    }

    #[test]
    fn rejects_non_loopback_or_mismatched_payloads() {
        for bad in [
            r#"{"url":"http://0.0.0.0:43123","port":43123}"#,
            r#"{"url":"https://127.0.0.1:43123","port":43123}"#,
            r#"{"url":"http://example.com:43123","port":43123}"#,
            r#"{"url":"http://127.0.0.1:43124","port":43123}"#,
            r#"{"url":"http://127.0.0.1:0","port":0}"#,
            r#"not json"#,
        ] {
            assert!(
                parse_ready_line(bad).is_err(),
                "expected error for payload: {bad}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn spawns_reads_ready_json_and_exits_on_stdin_eof() {
        let cancel = AtomicBool::new(false);
        let mut cmd = Command::new("/bin/sh");
        cmd.args([
            "-c",
            r#"printf '{"url":"http://127.0.0.1:41234","port":41234}\n'; cat >/dev/null"#,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        let (mut proc, payload) =
            SidecarProcess::spawn_command_cancellable(cmd, Duration::from_secs(5), &cancel)
                .expect("spawn mock sidecar");
        assert_eq!(payload.port, 41234);
        assert!(proc.pid() > 0);
        proc.shutdown();
        assert!(proc.exited);
    }

    #[cfg(unix)]
    #[test]
    fn cancels_in_flight_spawn_and_terminates_child_cleanly() {
        use std::sync::Arc;

        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_trigger = Arc::clone(&cancel);
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(80));
            cancel_trigger.store(true, Ordering::SeqCst);
        });

        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "sleep 30"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let started = Instant::now();
        let err = SidecarProcess::spawn_command_cancellable(cmd, Duration::from_secs(10), &cancel)
            .err()
            .expect("cancelled spawn must return error");
        assert!(err.contains("cancelled"), "unexpected error: {err}");
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "cancelled spawn should abort promptly, took {:?}",
            started.elapsed()
        );
    }

    #[cfg(unix)]
    #[test]
    fn sidecar_state_install_after_shutdown_immediately_stops_process() {
        let cancel = AtomicBool::new(false);
        let mut cmd = Command::new("/bin/sh");
        cmd.args([
            "-c",
            r#"printf '{"url":"http://127.0.0.1:41235","port":41235}\n'; cat >/dev/null"#,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        let (proc, _) =
            SidecarProcess::spawn_command_cancellable(cmd, Duration::from_secs(5), &cancel)
                .expect("spawn mock sidecar");
        let state = SidecarState::default();
        state.shutdown();
        assert!(
            !state.install(proc),
            "install after shutdown must reject and shut down the late sidecar"
        );
        assert!(state.0.lock().unwrap().process.is_none());
    }
}
