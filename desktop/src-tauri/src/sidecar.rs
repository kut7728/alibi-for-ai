use serde::Deserialize;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use url::Url;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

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

pub struct SidecarProcess {
    child: Child,
    // Keeping stdin open lets `alibai serve` exit cleanly on EOF even if the parent terminates abruptly.
    stdin: Option<ChildStdin>,
    exited: bool,
}

impl SidecarProcess {
    pub fn spawn(
        sidecar_bin: &Path,
        assets_dir: Option<&Path>,
        port: u16,
    ) -> Result<(Self, ReadyPayload), String> {
        let mut command = Command::new(sidecar_bin);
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

        Self::spawn_command(command, STARTUP_TIMEOUT)
    }

    fn spawn_command(
        mut command: Command,
        timeout: Duration,
    ) -> Result<(Self, ReadyPayload), String> {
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

        let ready_line = match rx.recv_timeout(timeout) {
            Ok(Ok(line)) => line,
            Ok(Err(err)) => {
                process.shutdown();
                return Err(err);
            }
            Err(_) => {
                process.shutdown();
                return Err(format!(
                    "Timed out after {}s waiting for sidecar ready JSON",
                    timeout.as_secs()
                ));
            }
        };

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
        let mut cmd = Command::new("/bin/sh");
        cmd.args([
            "-c",
            r#"printf '{"url":"http://127.0.0.1:41234","port":41234}\n'; cat >/dev/null"#,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

        let (mut proc, payload) =
            SidecarProcess::spawn_command(cmd, Duration::from_secs(5)).expect("spawn mock sidecar");
        assert_eq!(payload.port, 41234);
        assert!(proc.pid() > 0);
        proc.shutdown();
        assert!(proc.exited);
    }
}
