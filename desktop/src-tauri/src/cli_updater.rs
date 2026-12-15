use crate::cli_install::{
    allow_elevated_override_path, configured_extra_search_dirs, configured_target_link_path,
    current_home_dir, current_path_dirs, current_user_is_admin,
    format_manual_install_command_with_force, inspect_cli_status_with_managed_root,
    is_app_managed_status, load_cli_install_receipt, managed_cli_current_link,
    managed_cli_root_dir, managed_cli_staging_dir, managed_cli_state_path,
    managed_cli_versions_dir, perform_elevated_link_to_target, points_to_canonical_target,
    probe_cli_version, replace_symlink_atomic, run_elevated_macos_install,
    save_cli_install_receipt, CliInstallReceipt, CliSourceKind, CliStatus, CliStatusKind,
    ElevatedExecResult, ElevatedLinkError,
};
use crate::lifecycle::MAIN_WINDOW_LABEL;
use crate::sidecar::resolve_sidecar_path;
use crate::updater::{configured_pubkey, is_updater_configured};
use base64::Engine as _;
use flate2::read::GzDecoder;
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tar::Archive;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use url::Url;

pub const CLI_UPDATER_STATUS_EVENT: &str = "alibai://cli-updater-status";
pub const DEFAULT_CLI_MANIFEST_URL: &str =
    "https://github.com/kut7728/alibi-for-ai/releases/download/cli-latest/cli-latest.json";
pub const DEFAULT_CLI_MANIFEST_SIG_URL: &str =
    "https://github.com/kut7728/alibi-for-ai/releases/download/cli-latest/cli-latest.json.sig";

#[cfg(any(test, feature = "qa-cli-updater-override"))]
pub const CLI_UPDATER_MANIFEST_URL_ENV: &str = "ALIBAI_CLI_UPDATER_MANIFEST_URL";
#[cfg(any(test, feature = "qa-cli-updater-override"))]
pub const CLI_UPDATER_MANIFEST_SIG_URL_ENV: &str = "ALIBAI_CLI_UPDATER_MANIFEST_SIG_URL";
#[cfg(any(test, feature = "qa-cli-updater-override"))]
pub const CLI_UPDATER_PUBKEY_ENV: &str = "ALIBAI_CLI_UPDATER_PUBKEY";
#[cfg(any(test, feature = "qa-cli-updater-override"))]
pub const CLI_UPDATER_ALLOW_ADHOC_ENV: &str = "ALIBAI_CLI_UPDATER_ALLOW_ADHOC_CODESIGN";

const MANIFEST_SCHEMA_VERSION: u32 = 1;
const MAX_MANIFEST_BYTES: usize = 512 * 1024;
const MAX_SIGNATURE_BYTES: usize = 16 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 200 * 1024 * 1024;
const MAX_EXTRACTED_BYTES: u64 = 300 * 1024 * 1024;
const MAX_EXTRACTED_FILES: usize = 2048;
const MAX_REDIRECTS: usize = 5;
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const TRUSTED_REPO_PREFIX: &str = "/kut7728/alibi-for-ai/releases/download/";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliUpdaterPhase {
    Idle,
    Checking,
    UpToDate,
    Available,
    Incompatible,
    Downloading,
    Verifying,
    Installing,
    Updated,
    AuthCanceled,
    PermissionDenied,
    Error,
    Unconfigured,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CliUpdaterOp {
    Checking,
    Installing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliUpdaterStatusSnapshot {
    pub phase: CliUpdaterPhase,
    pub current_cli_version: Option<String>,
    pub current_cli_source: Option<CliSourceKind>,
    pub bundled_cli_version: Option<String>,
    pub current_app_version: String,
    pub available_version: Option<String>,
    pub min_app_version: Option<String>,
    pub max_app_version: Option<String>,
    pub release_notes: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub last_checked_at: Option<String>,
    pub configured: bool,
    pub can_update_cli: bool,
    pub requires_one_time_admin: bool,
    pub manual_command: Option<String>,
    pub error: Option<String>,
    pub error_code: Option<String>,
}

impl CliUpdaterStatusSnapshot {
    pub fn from_cli_status(
        cli: &CliStatus,
        current_app_version: String,
        configured: bool,
    ) -> Self {
        let can_update_cli = is_app_managed_status(cli.status);
        let requires_one_time_admin =
            cli.status == CliStatusKind::InstalledBundled && cli.requires_admin;
        Self {
            phase: if configured {
                CliUpdaterPhase::Idle
            } else {
                CliUpdaterPhase::Unconfigured
            },
            current_cli_version: cli.active_version.clone(),
            current_cli_source: cli.cli_source,
            bundled_cli_version: cli.bundled_version.clone(),
            current_app_version,
            available_version: None,
            min_app_version: None,
            max_app_version: None,
            release_notes: None,
            downloaded_bytes: 0,
            total_bytes: None,
            last_checked_at: None,
            configured,
            can_update_cli,
            requires_one_time_admin,
            manual_command: None,
            error: None,
            error_code: None,
        }
    }

    fn refresh_cli_fields(&mut self, cli: &CliStatus) {
        self.current_cli_version = cli.active_version.clone();
        self.current_cli_source = cli.cli_source;
        self.bundled_cli_version = cli.bundled_version.clone();
        self.can_update_cli = is_app_managed_status(cli.status);
        self.requires_one_time_admin =
            cli.status == CliStatusKind::InstalledBundled && cli.requires_admin;
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliPlatformArtifact {
    pub platform: String,
    pub arch: String,
    pub url: String,
    pub sha256: String,
    pub signature: String,
    #[serde(default)]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliReleaseManifest {
    pub schema_version: u32,
    pub version: String,
    #[serde(default)]
    pub pub_date: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    pub min_app_version: String,
    #[serde(default)]
    pub max_app_version: Option<String>,
    #[serde(default)]
    pub min_macos_version: Option<String>,
    pub platforms: BTreeMap<String, CliPlatformArtifact>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedCliStateFile {
    version: String,
    sha256: String,
    updated_at: String,
}

#[derive(Debug, Clone)]
pub struct PendingCliUpdate {
    pub manifest: CliReleaseManifest,
    pub artifact: CliPlatformArtifact,
}

#[derive(Default)]
struct CliUpdaterRuntime {
    active_op: Option<CliUpdaterOp>,
    snapshot: Option<CliUpdaterStatusSnapshot>,
    pending_update: Option<PendingCliUpdate>,
}

/// Single-flight concurrency coordinator for standalone CLI update checks and installs.
#[derive(Default)]
pub struct CliUpdaterState {
    runtime: Arc<Mutex<CliUpdaterRuntime>>,
}

pub(crate) struct CliUpdaterOpGuard {
    runtime: Arc<Mutex<CliUpdaterRuntime>>,
}

impl Drop for CliUpdaterOpGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.runtime.lock() {
            guard.active_op = None;
        }
    }
}

impl CliUpdaterState {
    pub(crate) fn try_acquire_check(&self) -> Option<CliUpdaterOpGuard> {
        let mut guard = self.runtime.lock().ok()?;
        if guard.active_op.is_some() {
            return None;
        }
        guard.active_op = Some(CliUpdaterOp::Checking);
        Some(CliUpdaterOpGuard {
            runtime: Arc::clone(&self.runtime),
        })
    }

    pub(crate) fn try_acquire_install(
        &self,
    ) -> Result<(CliUpdaterOpGuard, Option<PendingCliUpdate>), String> {
        let mut guard = self
            .runtime
            .lock()
            .map_err(|_| "CLI updater state lock poisoned.".to_owned())?;
        match guard.active_op {
            Some(CliUpdaterOp::Installing) => {
                return Err("A CLI update installation is already in progress.".to_owned());
            }
            Some(CliUpdaterOp::Checking) => {
                return Err("A CLI update check is currently in progress.".to_owned());
            }
            None => {}
        }
        let pending = guard.pending_update.clone();
        guard.active_op = Some(CliUpdaterOp::Installing);
        Ok((
            CliUpdaterOpGuard {
                runtime: Arc::clone(&self.runtime),
            },
            pending,
        ))
    }

    fn snapshot_or_init(
        &self,
        cli: &CliStatus,
        current_app_version: String,
        configured: bool,
    ) -> CliUpdaterStatusSnapshot {
        let Ok(mut guard) = self.runtime.lock() else {
            return CliUpdaterStatusSnapshot::from_cli_status(cli, current_app_version, configured);
        };
        let snap = guard.snapshot.get_or_insert_with(|| {
            CliUpdaterStatusSnapshot::from_cli_status(cli, current_app_version.clone(), configured)
        });
        snap.current_app_version = current_app_version;
        snap.configured = configured;
        snap.refresh_cli_fields(cli);
        if !configured && snap.phase == CliUpdaterPhase::Idle {
            snap.phase = CliUpdaterPhase::Unconfigured;
        }
        snap.clone()
    }

    fn update_snapshot<F>(
        &self,
        fallback: CliUpdaterStatusSnapshot,
        mutate: F,
    ) -> CliUpdaterStatusSnapshot
    where
        F: FnOnce(&mut CliUpdaterStatusSnapshot),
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

    fn store_pending(&self, pending: Option<PendingCliUpdate>) {
        if let Ok(mut guard) = self.runtime.lock() {
            guard.pending_update = pending;
        }
    }
}

#[derive(Debug, Clone)]
pub struct CliFeedConfig {
    pub manifest_url: String,
    pub manifest_sig_url: String,
    pub pubkey: String,
    pub allow_test_override: bool,
    pub allow_adhoc_codesign: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompatVerdict {
    Compatible,
    AppTooOld { required_min: String },
    AppTooNew { required_max: String },
    OsTooOld { required_min_macos: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BinaryVerificationMode {
    StrictMacOs {
        expected_team_id: Option<String>,
        allow_adhoc: bool,
    },
    #[cfg(test)]
    TestScript,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliUpdaterError {
    pub code: &'static str,
    pub message: String,
    pub manual_command: Option<String>,
    pub auth_canceled: bool,
    pub permission_denied: bool,
}

impl CliUpdaterError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            manual_command: None,
            auth_canceled: false,
            permission_denied: false,
        }
    }
}

struct StagingGuard {
    path: PathBuf,
}

impl StagingGuard {
    fn new(staging_root: &Path) -> Result<Self, CliUpdaterError> {
        ensure_private_real_dir(staging_root)?;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = staging_root.join(format!("stage-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).map_err(|err| {
            CliUpdaterError::new(
                "staging_failed",
                format!("Failed to create staging directory {}: {err}", dir.display()),
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        }
        Ok(Self { path: dir })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for StagingGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn ensure_private_real_dir(dir: &Path) -> Result<(), CliUpdaterError> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CliUpdaterError::new(
                    "unsafe_managed_dir",
                    format!(
                        "Refusing to use symlinked managed CLI directory: {}",
                        dir.display()
                    ),
                ));
            }
            if !meta.is_dir() {
                return Err(CliUpdaterError::new(
                    "unsafe_managed_dir",
                    format!(
                        "Managed CLI path exists and is not a directory: {}",
                        dir.display()
                    ),
                ));
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            fs::create_dir_all(dir).map_err(|create_err| {
                CliUpdaterError::new(
                    "managed_dir_failed",
                    format!(
                        "Failed to create managed CLI directory {}: {create_err}",
                        dir.display()
                    ),
                )
            })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
            }
        }
        Err(err) => {
            return Err(CliUpdaterError::new(
                "managed_dir_failed",
                format!(
                    "Failed to inspect managed CLI directory {}: {err}",
                    dir.display()
                ),
            ));
        }
    }
    Ok(())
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

pub fn allow_cli_updater_test_override() -> bool {
    cfg!(any(test, feature = "qa-cli-updater-override"))
}

fn is_trusted_github_redirect_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "github.com"
        || lower.ends_with(".github.com")
        || lower.ends_with(".githubusercontent.com")
}

fn is_loopback_test_url(url: &Url) -> bool {
    url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port().is_some()
}

pub fn validate_feed_url(raw: &str, allow_test_override: bool) -> Result<Url, CliUpdaterError> {
    let url = Url::parse(raw.trim()).map_err(|err| {
        CliUpdaterError::new("invalid_url", format!("Invalid CLI feed URL: {err}"))
    })?;
    if allow_test_override && is_loopback_test_url(&url) {
        return Ok(url);
    }
    if url.scheme() != "https" {
        return Err(CliUpdaterError::new(
            "untrusted_url",
            "CLI update feed URL must use HTTPS.",
        ));
    }
    if url.host_str() != Some("github.com") {
        return Err(CliUpdaterError::new(
            "untrusted_url",
            "CLI update feed URL must point to github.com.",
        ));
    }
    if !url.path().starts_with(TRUSTED_REPO_PREFIX) {
        return Err(CliUpdaterError::new(
            "untrusted_url",
            "CLI update feed URL must target the official Alibai GitHub Releases path.",
        ));
    }
    Ok(url)
}

pub fn validate_artifact_url(
    raw: &str,
    allow_test_override: bool,
) -> Result<Url, CliUpdaterError> {
    let url = Url::parse(raw.trim()).map_err(|err| {
        CliUpdaterError::new("invalid_url", format!("Invalid CLI artifact URL: {err}"))
    })?;
    if allow_test_override && is_loopback_test_url(&url) {
        return Ok(url);
    }
    if url.scheme() != "https" {
        return Err(CliUpdaterError::new(
            "untrusted_url",
            "CLI artifact URL must use HTTPS.",
        ));
    }
    if url.host_str() != Some("github.com") {
        return Err(CliUpdaterError::new(
            "untrusted_url",
            "CLI artifact URL must point to github.com.",
        ));
    }
    if !url.path().starts_with("/kut7728/alibi-for-ai/releases/download/cli-v")
        || !url.path().ends_with(".tar.gz")
    {
        return Err(CliUpdaterError::new(
            "untrusted_url",
            "CLI artifact URL must point to an official cli-v* .tar.gz GitHub Release asset.",
        ));
    }
    Ok(url)
}

fn build_http_client(allow_test_override: bool) -> Result<reqwest::Client, CliUpdaterError> {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("Too many redirects while fetching CLI update.");
        }
        let next = attempt.url();
        if allow_test_override && is_loopback_test_url(next) {
            return attempt.follow();
        }
        if next.scheme() == "https"
            && next
                .host_str()
                .is_some_and(is_trusted_github_redirect_host)
        {
            attempt.follow()
        } else {
            attempt.error("Refused redirect to untrusted CLI download host.")
        }
    });

    reqwest::Client::builder()
        .redirect(policy)
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .user_agent("Alibai-Desktop-CLI-Updater")
        .build()
        .map_err(|err| {
            CliUpdaterError::new(
                "http_client_error",
                format!("Failed to initialize HTTP client: {err}"),
            )
        })
}

pub fn decode_minisign_public_key(raw_pubkey: &str) -> Result<PublicKey, CliUpdaterError> {
    let trimmed = raw_pubkey.trim();
    if trimmed.is_empty() {
        return Err(CliUpdaterError::new(
            "unconfigured",
            "CLI updater public key is missing.",
        ));
    }

    // 1. Tauri config stores base64-encoded minisign public key file text.
    if let Ok(decoded_bytes) = base64::engine::general_purpose::STANDARD.decode(trimmed) {
        if let Ok(decoded_str) = std::str::from_utf8(&decoded_bytes) {
            if let Ok(pk) = PublicKey::decode(decoded_str) {
                return Ok(pk);
            }
        }
    }

    // 2. Plain 2-line minisign public key text or single base64 key line.
    PublicKey::decode(trimmed)
        .or_else(|_| PublicKey::from_base64(trimmed))
        .map_err(|err| {
            CliUpdaterError::new(
                "invalid_pubkey",
                format!("Invalid minisign public key configuration: {err}"),
            )
        })
}

pub fn decode_minisign_signature(raw_signature: &str) -> Result<Signature, CliUpdaterError> {
    let trimmed = raw_signature.trim();
    if trimmed.is_empty() {
        return Err(CliUpdaterError::new(
            "signature_invalid",
            "Missing cryptographic signature.",
        ));
    }

    // Tauri `.sig` files are base64-encoded 4-line minisign signatures.
    if let Ok(decoded_bytes) = base64::engine::general_purpose::STANDARD.decode(trimmed) {
        if let Ok(decoded_str) = std::str::from_utf8(&decoded_bytes) {
            if let Ok(sig) = Signature::decode(decoded_str) {
                return Ok(sig);
            }
        }
    }

    Signature::decode(trimmed).map_err(|err| {
        CliUpdaterError::new(
            "signature_invalid",
            format!("Invalid minisign signature encoding: {err}"),
        )
    })
}

pub fn verify_minisign_signature(
    raw_pubkey: &str,
    data: &[u8],
    raw_signature: &str,
) -> Result<(), CliUpdaterError> {
    let public_key = decode_minisign_public_key(raw_pubkey)?;
    let signature = decode_minisign_signature(raw_signature)?;
    public_key.verify(data, &signature, true).map_err(|err| {
        CliUpdaterError::new(
            "signature_invalid",
            format!("Cryptographic signature verification failed: {err}"),
        )
    })
}

pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

pub fn is_valid_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

fn parse_macos_version_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let mut parts = raw.trim().split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let patch = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    Some((major, minor, patch))
}

#[cfg(target_os = "macos")]
pub fn current_macos_version() -> Option<String> {
    Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        .filter(|s| !s.is_empty())
}

#[cfg(not(target_os = "macos"))]
pub fn current_macos_version() -> Option<String> {
    None
}

pub fn check_manifest_compatibility(
    manifest: &CliReleaseManifest,
    current_app_version: &str,
    host_macos_version: Option<&str>,
) -> Result<CompatVerdict, CliUpdaterError> {
    let app_ver = Version::parse(current_app_version.trim()).map_err(|err| {
        CliUpdaterError::new(
            "invalid_version",
            format!("Invalid desktop app version '{current_app_version}': {err}"),
        )
    })?;
    let min_app_ver = Version::parse(manifest.min_app_version.trim()).map_err(|err| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!(
                "Invalid minAppVersion '{}' in CLI manifest: {err}",
                manifest.min_app_version
            ),
        )
    })?;
    if app_ver < min_app_ver {
        return Ok(CompatVerdict::AppTooOld {
            required_min: min_app_ver.to_string(),
        });
    }
    if let Some(ref max_raw) = manifest.max_app_version {
        let trimmed = max_raw.trim();
        if !trimmed.is_empty() {
            let max_app_ver = Version::parse(trimmed).map_err(|err| {
                CliUpdaterError::new(
                    "invalid_manifest",
                    format!("Invalid maxAppVersion '{trimmed}' in CLI manifest: {err}"),
                )
            })?;
            if app_ver > max_app_ver {
                return Ok(CompatVerdict::AppTooNew {
                    required_max: max_app_ver.to_string(),
                });
            }
        }
    }

    if let (Some(ref min_os_raw), Some(host_os_raw)) =
        (&manifest.min_macos_version, host_macos_version)
    {
        let min_os = parse_macos_version_tuple(min_os_raw).ok_or_else(|| {
            CliUpdaterError::new(
                "invalid_manifest",
                format!("Invalid minMacosVersion '{min_os_raw}' in CLI manifest."),
            )
        })?;
        if let Some(host_os) = parse_macos_version_tuple(host_os_raw) {
            if host_os < min_os {
                return Ok(CompatVerdict::OsTooOld {
                    required_min_macos: min_os_raw.trim().to_owned(),
                });
            }
        }
    }

    Ok(CompatVerdict::Compatible)
}

pub fn select_platform_artifact(
    manifest: &CliReleaseManifest,
    target_os: &str,
    target_arch: &str,
) -> Result<CliPlatformArtifact, CliUpdaterError> {
    if target_os != "macos" && target_os != "darwin" {
        return Err(CliUpdaterError::new(
            "unsupported_platform",
            format!("Standalone CLI updates are only supported on macOS (got '{target_os}')."),
        ));
    }

    let arch_key = match target_arch {
        "aarch64" | "arm64" => "darwin-aarch64",
        "x86_64" | "x64" => "darwin-x86_64",
        other => {
            return Err(CliUpdaterError::new(
                "unsupported_arch",
                format!("Unsupported macOS CPU architecture '{other}'."),
            ));
        }
    };

    let artifact = manifest
        .platforms
        .get(arch_key)
        .or_else(|| manifest.platforms.get("darwin-universal"))
        .cloned()
        .ok_or_else(|| {
            CliUpdaterError::new(
                "unsupported_platform",
                format!("CLI manifest has no artifact for {arch_key} or darwin-universal."),
            )
        })?;

    if artifact.platform != "darwin" {
        return Err(CliUpdaterError::new(
            "unsupported_platform",
            format!(
                "Manifest artifact platform mismatch (expected 'darwin', got '{}').",
                artifact.platform
            ),
        ));
    }

    let expected_arch = match target_arch {
        "aarch64" | "arm64" => "aarch64",
        "x86_64" | "x64" => "x86_64",
        _ => "",
    };
    if artifact.arch != "universal" && artifact.arch != expected_arch {
        return Err(CliUpdaterError::new(
            "unsupported_arch",
            format!(
                "Manifest artifact architecture '{}' is incompatible with host '{expected_arch}'.",
                artifact.arch
            ),
        ));
    }

    if !is_valid_sha256_hex(&artifact.sha256) {
        return Err(CliUpdaterError::new(
            "invalid_manifest",
            "Manifest artifact sha256 digest is missing or malformed.",
        ));
    }
    if artifact.signature.trim().is_empty() {
        return Err(CliUpdaterError::new(
            "invalid_manifest",
            "Manifest artifact signature is missing.",
        ));
    }

    Ok(artifact)
}

pub fn parse_and_verify_manifest(
    raw_manifest_bytes: &[u8],
    raw_manifest_sig: &str,
    pubkey: &str,
    allow_test_override: bool,
    target_os: &str,
    target_arch: &str,
) -> Result<(CliReleaseManifest, CliPlatformArtifact), CliUpdaterError> {
    if raw_manifest_bytes.len() > MAX_MANIFEST_BYTES {
        return Err(CliUpdaterError::new(
            "invalid_manifest",
            "CLI release manifest exceeds maximum allowed size.",
        ));
    }
    // Verify cryptographic signature BEFORE parsing JSON!
    verify_minisign_signature(pubkey, raw_manifest_bytes, raw_manifest_sig)?;

    let manifest: CliReleaseManifest = serde_json::from_slice(raw_manifest_bytes).map_err(|err| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!("Failed to parse signed CLI release manifest: {err}"),
        )
    })?;

    if manifest.schema_version != MANIFEST_SCHEMA_VERSION {
        return Err(CliUpdaterError::new(
            "invalid_manifest",
            format!(
                "Unsupported CLI manifest schemaVersion {} (expected {MANIFEST_SCHEMA_VERSION}).",
                manifest.schema_version
            ),
        ));
    }

    let parsed_version = Version::parse(manifest.version.trim()).map_err(|err| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!("Invalid version '{}' in CLI manifest: {err}", manifest.version),
        )
    })?;
    let _ = parsed_version;

    let artifact = select_platform_artifact(&manifest, target_os, target_arch)?;
    validate_artifact_url(&artifact.url, allow_test_override)?;

    Ok((manifest, artifact))
}

fn is_newer_cli_version(latest: &str, current: Option<&str>) -> Result<bool, CliUpdaterError> {
    let latest_ver = Version::parse(latest.trim()).map_err(|err| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!("Invalid release version '{latest}': {err}"),
        )
    })?;
    let Some(cur_raw) = current else {
        return Ok(true);
    };
    let Ok(cur_ver) = Version::parse(cur_raw.trim()) else {
        return Ok(true);
    };
    Ok(latest_ver > cur_ver)
}

fn sanitize_archive_relative_path(raw: &Path) -> Result<PathBuf, CliUpdaterError> {
    let raw_str = raw.to_string_lossy();
    if raw_str.contains('\0') {
        return Err(CliUpdaterError::new(
            "invalid_archive",
            "Archive entry path contains NUL byte.",
        ));
    }
    let mut clean = PathBuf::new();
    for comp in raw.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(part) => clean.push(part),
            Component::RootDir | Component::ParentDir | Component::Prefix(_) => {
                return Err(CliUpdaterError::new(
                    "invalid_archive",
                    format!(
                        "Refusing unsafe archive entry path: {}",
                        raw.display()
                    ),
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(CliUpdaterError::new(
            "invalid_archive",
            "Archive entry resolved to an empty path.",
        ));
    }
    Ok(clean)
}

pub fn extract_verified_archive(
    archive_bytes: &[u8],
    dest_dir: &Path,
) -> Result<PathBuf, CliUpdaterError> {
    fs::create_dir_all(dest_dir).map_err(|err| {
        CliUpdaterError::new(
            "extract_failed",
            format!("Failed to create extraction directory: {err}"),
        )
    })?;

    let decoder = GzDecoder::new(archive_bytes);
    let mut archive = Archive::new(decoder);
    let entries = archive.entries().map_err(|err| {
        CliUpdaterError::new(
            "invalid_archive",
            format!("Failed to read CLI archive entries: {err}"),
        )
    })?;

    let mut total_files: usize = 0;
    let mut total_bytes: u64 = 0;

    for entry_res in entries {
        let mut entry = entry_res.map_err(|err| {
            CliUpdaterError::new(
                "invalid_archive",
                format!("Corrupt CLI archive entry: {err}"),
            )
        })?;

        let entry_type = entry.header().entry_type();
        if entry_type.is_pax_global_extensions()
            || entry_type.is_pax_local_extensions()
            || entry_type.is_gnu_longname()
            || entry_type.is_gnu_longlink()
        {
            continue;
        }

        if !entry_type.is_file() && !entry_type.is_dir() {
            return Err(CliUpdaterError::new(
                "invalid_archive",
                format!(
                    "Refusing unsupported tar entry type ({entry_type:?}) in CLI archive."
                ),
            ));
        }

        let raw_path = entry.path().map_err(|err| {
            CliUpdaterError::new(
                "invalid_archive",
                format!("Invalid entry path in CLI archive: {err}"),
            )
        })?;
        let rel_path = match sanitize_archive_relative_path(&raw_path) {
            Ok(p) => p,
            Err(_) if entry_type.is_dir() && raw_path == Path::new(".") => continue,
            Err(err) => return Err(err),
        };

        total_files += 1;
        if total_files > MAX_EXTRACTED_FILES {
            return Err(CliUpdaterError::new(
                "invalid_archive",
                "CLI archive exceeds maximum allowed file count.",
            ));
        }

        let out_path = dest_dir.join(&rel_path);
        if entry_type.is_dir() {
            fs::create_dir_all(&out_path).map_err(|err| {
                CliUpdaterError::new(
                    "extract_failed",
                    format!("Failed to create directory {}: {err}", out_path.display()),
                )
            })?;
            continue;
        }

        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                CliUpdaterError::new(
                    "extract_failed",
                    format!("Failed to create parent directory: {err}"),
                )
            })?;
        }

        let mut out_file = File::create(&out_path).map_err(|err| {
            CliUpdaterError::new(
                "extract_failed",
                format!("Failed to write extracted file {}: {err}", out_path.display()),
            )
        })?;

        let mut buf = [0u8; 16_384];
        loop {
            let n = entry.read(&mut buf).map_err(|err| {
                CliUpdaterError::new(
                    "invalid_archive",
                    format!("Failed reading archive payload: {err}"),
                )
            })?;
            if n == 0 {
                break;
            }
            total_bytes = total_bytes.saturating_add(n as u64);
            if total_bytes > MAX_EXTRACTED_BYTES {
                return Err(CliUpdaterError::new(
                    "invalid_archive",
                    "CLI archive exceeds maximum allowed extracted size.",
                ));
            }
            out_file.write_all(&buf[..n]).map_err(|err| {
                CliUpdaterError::new(
                    "extract_failed",
                    format!("Failed writing extracted file: {err}"),
                )
            })?;
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if rel_path == Path::new("bin/alibai") {
                0o755
            } else {
                0o644
            };
            let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(mode));
        }
    }

    let bin_path = dest_dir.join("bin").join("alibai");
    if !bin_path.is_file() {
        return Err(CliUpdaterError::new(
            "invalid_archive",
            "CLI archive is missing required executable 'bin/alibai'.",
        ));
    }
    for required_rel in [
        "resources/viewer/index.html",
        "resources/browser/grouped-evidence.js",
        "resources/skills/alibai/SKILL.md",
    ] {
        if !dest_dir.join(required_rel).is_file() {
            return Err(CliUpdaterError::new(
                "invalid_archive",
                format!("CLI archive is missing required bundled asset '{required_rel}'."),
            ));
        }
    }

    Ok(bin_path)
}

fn is_macho_header(bytes: &[u8]) -> bool {
    if bytes.len() < 4 {
        return false;
    }
    let magic = [bytes[0], bytes[1], bytes[2], bytes[3]];
    matches!(
        magic,
        [0xfe, 0xed, 0xfa, 0xce]
            | [0xce, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xcf]
            | [0xcf, 0xfa, 0xed, 0xfe]
            | [0xca, 0xfe, 0xba, 0xbe]
            | [0xbe, 0xba, 0xfe, 0xca]
            | [0xca, 0xfe, 0xba, 0xbf]
            | [0xbf, 0xba, 0xfe, 0xca]
    )
}

#[cfg(target_os = "macos")]
fn parse_codesign_team_id(codesign_output: &str) -> Option<String> {
    for line in codesign_output.lines() {
        if let Some(rest) = line.strip_prefix("TeamIdentifier=") {
            let trimmed = rest.trim();
            if !trimmed.is_empty() && trimmed != "not set" {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
pub fn current_app_team_identifier() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let output = Command::new("/usr/bin/codesign")
        .args(["-dvv"])
        .arg(&exe)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .ok()?;
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    parse_codesign_team_id(&combined)
}

#[cfg(not(target_os = "macos"))]
pub fn current_app_team_identifier() -> Option<String> {
    None
}

pub fn verify_staged_binary(
    staged_bin: &Path,
    expected_version: &str,
    mode: &BinaryVerificationMode,
) -> Result<(), CliUpdaterError> {
    match mode {
        BinaryVerificationMode::StrictMacOs {
            expected_team_id,
            allow_adhoc,
        } => {
            let mut header = [0u8; 4];
            let mut f = File::open(staged_bin).map_err(|err| {
                CliUpdaterError::new(
                    "verification_failed",
                    format!("Failed to open staged CLI binary: {err}"),
                )
            })?;
            f.read_exact(&mut header).map_err(|_| {
                CliUpdaterError::new(
                    "verification_failed",
                    "Staged CLI binary is truncated or empty.",
                )
            })?;
            if !is_macho_header(&header) {
                return Err(CliUpdaterError::new(
                    "verification_failed",
                    "Staged CLI binary is not a valid macOS Mach-O executable.",
                ));
            }

            #[cfg(target_os = "macos")]
            {
                let host_arch = if cfg!(target_arch = "aarch64") {
                    "arm64"
                } else if cfg!(target_arch = "x86_64") {
                    "x86_64"
                } else {
                    ""
                };
                let lipo_out = Command::new("/usr/bin/lipo")
                    .args(["-archs"])
                    .arg(staged_bin)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .output()
                    .map_err(|err| {
                        CliUpdaterError::new(
                            "verification_failed",
                            format!("Failed to inspect Mach-O architectures: {err}"),
                        )
                    })?;
                if !lipo_out.status.success() {
                    return Err(CliUpdaterError::new(
                        "verification_failed",
                        "Staged CLI binary failed lipo architecture check.",
                    ));
                }
                let archs = String::from_utf8_lossy(&lipo_out.stdout);
                if !archs.split_whitespace().any(|a| a == host_arch) {
                    return Err(CliUpdaterError::new(
                        "unsupported_arch",
                        format!(
                            "Staged CLI binary architectures ({}) do not support host '{host_arch}'.",
                            archs.trim()
                        ),
                    ));
                }

                let cs_verify = Command::new("/usr/bin/codesign")
                    .args(["--verify", "--deep", "--strict"])
                    .arg(staged_bin)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped())
                    .output()
                    .map_err(|err| {
                        CliUpdaterError::new(
                            "codesign_invalid",
                            format!("Failed to run codesign verification: {err}"),
                        )
                    })?;
                if !cs_verify.status.success() {
                    let detail = String::from_utf8_lossy(&cs_verify.stderr).trim().to_owned();
                    return Err(CliUpdaterError::new(
                        "codesign_invalid",
                        format!("Staged CLI binary failed macOS codesign verification: {detail}"),
                    ));
                }

                if !allow_adhoc {
                    if let Some(ref required_team) = expected_team_id {
                        let cs_info = Command::new("/usr/bin/codesign")
                            .args(["-dvv"])
                            .arg(staged_bin)
                            .stdin(Stdio::null())
                            .stdout(Stdio::piped())
                            .stderr(Stdio::piped())
                            .output()
                            .map_err(|err| {
                                CliUpdaterError::new(
                                    "codesign_invalid",
                                    format!("Failed to inspect staged CLI codesign metadata: {err}"),
                                )
                            })?;
                        let combined = format!(
                            "{}\n{}",
                            String::from_utf8_lossy(&cs_info.stdout),
                            String::from_utf8_lossy(&cs_info.stderr)
                        );
                        let actual_team = parse_codesign_team_id(&combined);
                        if actual_team.as_deref() != Some(required_team.as_str()) {
                            return Err(CliUpdaterError::new(
                                "codesign_invalid",
                                format!(
                                    "Staged CLI binary TeamIdentifier ({:?}) does not match Alibai Desktop ({required_team}).",
                                    actual_team
                                ),
                            ));
                        }
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (expected_team_id, allow_adhoc);
            }
        }
        #[cfg(test)]
        BinaryVerificationMode::TestScript => {}
    }

    let probed = probe_cli_version(staged_bin).ok_or_else(|| {
        CliUpdaterError::new(
            "verification_failed",
            "Staged CLI binary failed executable '--version' smoke check.",
        )
    })?;
    let expected_norm = Version::parse(expected_version.trim())
        .map(|v| format!("{}.{}.{}", v.major, v.minor, v.patch))
        .unwrap_or_else(|_| expected_version.trim().to_owned());
    if probed != expected_norm {
        return Err(CliUpdaterError::new(
            "version_mismatch",
            format!(
                "Staged CLI reported version '{probed}', which does not match manifest version '{expected_norm}'."
            ),
        ));
    }

    Ok(())
}

async fn fetch_bounded_bytes(
    client: &reqwest::Client,
    url: &Url,
    max_bytes: usize,
) -> Result<Vec<u8>, CliUpdaterError> {
    let mut resp = client
        .get(url.clone())
        .send()
        .await
        .map_err(|err| {
            CliUpdaterError::new(
                "network_error",
                format!("Failed to fetch {}: {err}", url.as_str()),
            )
        })?;
    if !resp.status().is_success() {
        return Err(CliUpdaterError::new(
            "network_error",
            format!(
                "Server returned HTTP {} for {}.",
                resp.status().as_u16(),
                url.as_str()
            ),
        ));
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|err| {
        CliUpdaterError::new(
            "network_error",
            format!("Network error while reading {}: {err}", url.as_str()),
        )
    })? {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(CliUpdaterError::new(
                "network_error",
                format!("Response from {} exceeded safety size limit.", url.as_str()),
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

async fn download_archive_with_progress<F>(
    client: &reqwest::Client,
    url: &Url,
    expected_size: Option<u64>,
    mut on_progress: F,
) -> Result<Vec<u8>, CliUpdaterError>
where
    F: FnMut(u64, Option<u64>),
{
    let mut resp = client
        .get(url.clone())
        .send()
        .await
        .map_err(|err| {
            CliUpdaterError::new(
                "network_error",
                format!("Failed to download CLI archive: {err}"),
            )
        })?;
    if !resp.status().is_success() {
        return Err(CliUpdaterError::new(
            "network_error",
            format!(
                "CLI archive download failed with HTTP {}.",
                resp.status().as_u16()
            ),
        ));
    }

    let total = resp.content_length().or(expected_size);
    if let Some(len) = total {
        if len > MAX_ARCHIVE_BYTES {
            return Err(CliUpdaterError::new(
                "invalid_archive",
                "CLI archive exceeds maximum allowed download size.",
            ));
        }
    }

    let mut data = Vec::new();
    let mut downloaded: u64 = 0;
    while let Some(chunk) = resp.chunk().await.map_err(|err| {
        CliUpdaterError::new(
            "network_error",
            format!("Download interrupted while reading CLI archive: {err}"),
        )
    })? {
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MAX_ARCHIVE_BYTES {
            return Err(CliUpdaterError::new(
                "invalid_archive",
                "CLI archive exceeded maximum allowed download size.",
            ));
        }
        data.extend_from_slice(&chunk);
        on_progress(downloaded, total);
    }

    if let Some(expected_len) = expected_size {
        if data.len() as u64 != expected_len {
            return Err(CliUpdaterError::new(
                "checksum_mismatch",
                format!(
                    "Downloaded archive size ({} bytes) did not match manifest size ({expected_len} bytes).",
                    data.len()
                ),
            ));
        }
    }

    Ok(data)
}

pub async fn fetch_and_verify_manifest(
    feed: &CliFeedConfig,
    target_os: &str,
    target_arch: &str,
) -> Result<(CliReleaseManifest, CliPlatformArtifact), CliUpdaterError> {
    let manifest_url = validate_feed_url(&feed.manifest_url, feed.allow_test_override)?;
    let sig_url = validate_feed_url(&feed.manifest_sig_url, feed.allow_test_override)?;
    let client = build_http_client(feed.allow_test_override)?;

    let manifest_bytes = fetch_bounded_bytes(&client, &manifest_url, MAX_MANIFEST_BYTES).await?;
    let sig_bytes = fetch_bounded_bytes(&client, &sig_url, MAX_SIGNATURE_BYTES).await?;
    let sig_text = String::from_utf8(sig_bytes).map_err(|_| {
        CliUpdaterError::new(
            "signature_invalid",
            "CLI release manifest signature is not valid UTF-8.",
        )
    })?;

    parse_and_verify_manifest(
        &manifest_bytes,
        &sig_text,
        &feed.pubkey,
        feed.allow_test_override,
        target_os,
        target_arch,
    )
}

fn write_managed_state_file(
    managed_root: &Path,
    version: &str,
    sha256: &str,
) -> Result<(), CliUpdaterError> {
    let state_path = managed_cli_state_path(managed_root);
    let payload = ManagedCliStateFile {
        version: version.to_owned(),
        sha256: sha256.to_ascii_lowercase(),
        updated_at: now_iso_utc(),
    };
    let serialized = serde_json::to_string_pretty(&payload).map_err(|err| {
        CliUpdaterError::new(
            "state_write_failed",
            format!("Failed to serialize managed CLI state: {err}"),
        )
    })?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = managed_root.join(format!(".state.json.tmp.{}.{nanos}", std::process::id()));
    fs::write(&tmp, format!("{serialized}\n")).map_err(|err| {
        CliUpdaterError::new(
            "state_write_failed",
            format!("Failed to write temporary managed CLI state: {err}"),
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &state_path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        CliUpdaterError::new(
            "state_write_failed",
            format!("Failed to finalize managed CLI state: {err}"),
        )
    })
}

fn prune_unused_versions(versions_dir: &Path, active_version_dir_name: &str) {
    let Ok(entries) = fs::read_dir(versions_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name.to_string_lossy() == active_version_dir_name {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

pub struct StandaloneInstallContext<'a> {
    pub target_link: &'a Path,
    pub sidecar_bin: Option<&'a Path>,
    pub path_dirs: &'a [PathBuf],
    pub extra_dirs: &'a [PathBuf],
    pub home: Option<&'a Path>,
    pub managed_root: &'a Path,
    pub receipt: Option<&'a CliInstallReceipt>,
    pub current_app_version: &'a str,
    pub host_macos_version: Option<&'a str>,
    pub is_admin_user: bool,
    pub elevate: bool,
    pub allow_elevated_override_for_qa: bool,
    pub verification_mode: BinaryVerificationMode,
    pub save_receipt_to_config: bool,
}

/// Core end-to-end standalone CLI update installer with:
/// - Strict provenance check (ONLY transitions proven app-managed bundled or standalone CLI)
/// - Manifest + artifact cryptographic signature & SHA-256 verification
/// - Compatibility check (`minAppVersion` / `maxAppVersion` / `minMacosVersion`)
/// - Safe tar extraction + Mach-O/codesign + `--version` smoke probe
/// - Same-filesystem atomic staging, atomic `current` swap, optional one-time elevated transition,
///   and full rollback on any failure so the previous working CLI stays 100% intact.
#[allow(clippy::too_many_arguments)]
pub async fn perform_standalone_cli_install<P, E>(
    ctx: &StandaloneInstallContext<'_>,
    feed: &CliFeedConfig,
    prechecked: Option<PendingCliUpdate>,
    target_os: &str,
    target_arch: &str,
    mut on_phase: P,
    run_elevated: E,
) -> Result<(String, CliStatus), CliUpdaterError>
where
    P: FnMut(CliUpdaterPhase, u64, Option<u64>),
    E: FnOnce(&str) -> ElevatedExecResult,
{
    // 1. Inspect current CLI status and strictly enforce provenance ownership BEFORE downloading.
    let initial_status = inspect_cli_status_with_managed_root(
        ctx.target_link,
        ctx.sidecar_bin,
        ctx.path_dirs,
        ctx.extra_dirs,
        ctx.home,
        Some(ctx.managed_root),
        ctx.receipt,
        ctx.is_admin_user,
        true,
    );

    match initial_status.status {
        CliStatusKind::InstalledBundled | CliStatusKind::InstalledStandalone => {}
        CliStatusKind::ExistingNpm | CliStatusKind::ExistingOther => {
            return Err(CliUpdaterError::new(
                "third_party_cli",
                format!(
                    "Refusing to overwrite existing third-party CLI at {}. Switch to the app-managed CLI first.",
                    initial_status.link_path
                ),
            ));
        }
        CliStatusKind::NotInstalled => {
            return Err(CliUpdaterError::new(
                "not_installed",
                "Install the Alibai terminal CLI first before updating it independently.",
            ));
        }
        CliStatusKind::BrokenSymlink => {
            return Err(CliUpdaterError::new(
                "broken_symlink",
                "Repair the broken 'alibai' command link before updating the CLI.",
            ));
        }
        CliStatusKind::SidecarMissing => {
            return Err(CliUpdaterError::new(
                "sidecar_missing",
                initial_status
                    .error
                    .unwrap_or_else(|| "Bundled Alibai sidecar is missing.".to_owned()),
            ));
        }
    }

    let active_link = PathBuf::from(&initial_status.link_path);
    let managed_current = managed_cli_current_link(ctx.managed_root);
    let active_already_points_to_managed_current = fs::read_link(&active_link)
        .map(|raw| raw == managed_current)
        .unwrap_or(false);

    // If first-time transition requires admin privileges, fail fast for non-admin accounts.
    if !active_already_points_to_managed_current && initial_status.requires_admin {
        if !ctx.is_admin_user {
            return Err(CliUpdaterError {
                code: "permission_denied",
                message: "This macOS account does not have administrator privileges for the one-time CLI path transition.".to_owned(),
                manual_command: Some(format_manual_install_command_with_force(
                    &active_link,
                    &managed_current,
                    true,
                )),
                auth_canceled: false,
                permission_denied: true,
            });
        }
        if !ctx.elevate {
            return Err(CliUpdaterError {
                code: "permission_denied",
                message: format!(
                    "One-time administrator permission is required to transition {} to the app-managed CLI pointer.",
                    active_link.display()
                ),
                manual_command: Some(format_manual_install_command_with_force(
                    &active_link,
                    &managed_current,
                    true,
                )),
                auth_canceled: false,
                permission_denied: true,
            });
        }
    }

    // 2. Fetch or re-verify manifest + compatibility.
    let (manifest, artifact) = match prechecked {
        Some(pending) => {
            // Re-validate artifact URL & compatibility even when using cached check result.
            validate_artifact_url(&pending.artifact.url, feed.allow_test_override)?;
            (pending.manifest, pending.artifact)
        }
        None => fetch_and_verify_manifest(feed, target_os, target_arch).await?,
    };

    match check_manifest_compatibility(&manifest, ctx.current_app_version, ctx.host_macos_version)?
    {
        CompatVerdict::Compatible => {}
        CompatVerdict::AppTooOld { required_min } => {
            return Err(CliUpdaterError::new(
                "incompatible_app_version",
                format!(
                    "Alibai CLI v{} requires Alibai Desktop v{} or newer (current app: v{}). Update the desktop app first.",
                    manifest.version, required_min, ctx.current_app_version
                ),
            ));
        }
        CompatVerdict::AppTooNew { required_max } => {
            return Err(CliUpdaterError::new(
                "incompatible_app_version",
                format!(
                    "Alibai CLI v{} supports up to Alibai Desktop v{} (current app: v{}).",
                    manifest.version, required_max, ctx.current_app_version
                ),
            ));
        }
        CompatVerdict::OsTooOld { required_min_macos } => {
            return Err(CliUpdaterError::new(
                "incompatible_os_version",
                format!(
                    "Alibai CLI v{} requires macOS {} or newer.",
                    manifest.version, required_min_macos
                ),
            ));
        }
    }

    if !is_newer_cli_version(&manifest.version, initial_status.active_version.as_deref())? {
        return Err(CliUpdaterError::new(
            "already_up_to_date",
            format!(
                "Alibai CLI v{} is already up to date.",
                initial_status
                    .active_version
                    .as_deref()
                    .unwrap_or(&manifest.version)
            ),
        ));
    }

    // 3. Prepare managed directories & same-filesystem staging guard.
    ensure_private_real_dir(ctx.managed_root)?;
    let versions_dir = managed_cli_versions_dir(ctx.managed_root);
    ensure_private_real_dir(&versions_dir)?;
    let staging_root = managed_cli_staging_dir(ctx.managed_root);
    let staging = StagingGuard::new(&staging_root)?;

    // 4. Download archive with bounded size & trusted redirect policy.
    on_phase(CliUpdaterPhase::Downloading, 0, artifact.size);
    let artifact_url = validate_artifact_url(&artifact.url, feed.allow_test_override)?;
    let client = build_http_client(feed.allow_test_override)?;
    let archive_bytes =
        download_archive_with_progress(&client, &artifact_url, artifact.size, |dl, total| {
            on_phase(CliUpdaterPhase::Downloading, dl, total);
        })
        .await?;

    // 5. Verify SHA-256 digest AND minisign signature on the downloaded archive.
    on_phase(
        CliUpdaterPhase::Verifying,
        archive_bytes.len() as u64,
        Some(archive_bytes.len() as u64),
    );
    let actual_sha256 = compute_sha256_hex(&archive_bytes);
    if actual_sha256 != artifact.sha256.to_ascii_lowercase() {
        return Err(CliUpdaterError::new(
            "checksum_mismatch",
            format!(
                "CLI archive SHA-256 mismatch (expected {}, got {}).",
                artifact.sha256, actual_sha256
            ),
        ));
    }
    verify_minisign_signature(&feed.pubkey, &archive_bytes, &artifact.signature)?;

    // 6. Safely extract into staging directory & verify Mach-O/codesign + `--version` smoke probe.
    let extracted_dir = staging.path().join("extracted");
    let staged_bin = extract_verified_archive(&archive_bytes, &extracted_dir)?;
    verify_staged_binary(&staged_bin, &manifest.version, &ctx.verification_mode)?;

    // 7. Atomically promote staged extraction -> versions/<version> and swap `current`.
    on_phase(
        CliUpdaterPhase::Installing,
        archive_bytes.len() as u64,
        Some(archive_bytes.len() as u64),
    );

    let parsed_ver = Version::parse(manifest.version.trim()).map_err(|err| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!("Invalid CLI version '{}': {err}", manifest.version),
        )
    })?;
    let version_dir_name = parsed_ver.to_string();
    let final_version_dir = versions_dir.join(&version_dir_name);
    let final_bin = final_version_dir.join("bin").join("alibai");

    let prev_current_target = fs::read_link(&managed_current).ok();
    let prev_active_canonical = fs::canonicalize(&active_link).ok();

    // If an unused stale directory with the same version name already exists, clear it
    // ONLY if it is not currently active.
    if final_version_dir.exists() {
        let same_as_active = prev_active_canonical
            .as_ref()
            .zip(fs::canonicalize(&final_bin).ok())
            .is_some_and(|(a, b)| a == &b);
        if same_as_active {
            return Err(CliUpdaterError::new(
                "already_up_to_date",
                format!("Alibai CLI v{version_dir_name} is already active."),
            ));
        }
        let _ = fs::remove_dir_all(&final_version_dir);
    }

    fs::rename(&extracted_dir, &final_version_dir).map_err(|err| {
        CliUpdaterError::new(
            "install_failed",
            format!(
                "Failed to move verified CLI into {}: {err}",
                final_version_dir.display()
            ),
        )
    })?;

    // Helper closure to cleanly roll back `current` and the newly placed version dir on error.
    let rollback = |prev_target: &Option<PathBuf>| {
        if let Some(prev) = prev_target {
            let _ = replace_symlink_atomic(prev, &managed_current);
        } else {
            let _ = fs::remove_file(&managed_current);
        }
        let _ = fs::remove_dir_all(&final_version_dir);
    };

    if let Err(err) = replace_symlink_atomic(&final_bin, &managed_current) {
        rollback(&prev_current_target);
        return Err(CliUpdaterError::new(
            "install_failed",
            format!(
                "Failed to update managed CLI pointer {}: {err}",
                managed_current.display()
            ),
        ));
    }

    // 8. If the user's active PATH link does not yet point to `<managed_root>/current`,
    //    transition it atomically AFTER re-verifying provenance!
    if !active_already_points_to_managed_current {
        // Re-verify provenance right before touching `active_link`!
        let still_proven_ours = match (
            initial_status.bundled_path.as_deref(),
            prev_active_canonical.as_deref(),
        ) {
            (Some(bundled), _)
                if points_to_canonical_target(&active_link, Path::new(bundled)) =>
            {
                true
            }
            (_, Some(prev_canon)) if points_to_canonical_target(&active_link, prev_canon) => true,
            _ => false,
        };
        if !still_proven_ours {
            rollback(&prev_current_target);
            return Err(CliUpdaterError::new(
                "ownership_changed",
                format!(
                    "Refusing to modify {} because its target changed before activation.",
                    active_link.display()
                ),
            ));
        }

        let final_bin_canon = fs::canonicalize(&final_bin).unwrap_or_else(|_| final_bin.clone());
        if initial_status.requires_admin {
            match perform_elevated_link_to_target(
                &active_link,
                &managed_current,
                &final_bin_canon,
                ctx.is_admin_user,
                ctx.allow_elevated_override_for_qa,
                run_elevated,
            ) {
                Ok(()) => {}
                Err(ElevatedLinkError::AuthCanceled) => {
                    rollback(&prev_current_target);
                    return Err(CliUpdaterError {
                        code: "auth_canceled",
                        message: "Administrator authorization was canceled.".to_owned(),
                        manual_command: None,
                        auth_canceled: true,
                        permission_denied: false,
                    });
                }
                Err(ElevatedLinkError::PermissionDenied {
                    message,
                    manual_command,
                }) => {
                    rollback(&prev_current_target);
                    return Err(CliUpdaterError {
                        code: "permission_denied",
                        message,
                        manual_command: Some(manual_command),
                        auth_canceled: false,
                        permission_denied: true,
                    });
                }
                Err(ElevatedLinkError::Failed {
                    message,
                    manual_command,
                }) => {
                    rollback(&prev_current_target);
                    return Err(CliUpdaterError {
                        code: "install_failed",
                        message,
                        manual_command,
                        auth_canceled: false,
                        permission_denied: false,
                    });
                }
            }
        } else if let Err(err) = replace_symlink_atomic(&managed_current, &active_link) {
            rollback(&prev_current_target);
            if err.kind() == ErrorKind::PermissionDenied {
                return Err(CliUpdaterError {
                    code: "permission_denied",
                    message: format!("Permission denied writing to {}.", active_link.display()),
                    manual_command: Some(format_manual_install_command_with_force(
                        &active_link,
                        &managed_current,
                        true,
                    )),
                    auth_canceled: false,
                    permission_denied: true,
                });
            }
            return Err(CliUpdaterError::new(
                "install_failed",
                format!("Failed to link {}: {err}", active_link.display()),
            ));
        }
    }

    // 9. Post-swap verification on the live active link before committing state & pruning old versions.
    let final_bin_canon = fs::canonicalize(&final_bin).map_err(|err| {
        rollback(&prev_current_target);
        CliUpdaterError::new(
            "verification_failed",
            format!("Failed to canonicalize activated CLI binary: {err}"),
        )
    })?;
    if !points_to_canonical_target(&active_link, &final_bin_canon) {
        rollback(&prev_current_target);
        return Err(CliUpdaterError::new(
            "verification_failed",
            format!(
                "Activated CLI at {} did not resolve to the newly installed binary.",
                active_link.display()
            ),
        ));
    }

    if let Err(err) = write_managed_state_file(ctx.managed_root, &version_dir_name, &actual_sha256)
    {
        eprintln!("[alibai-desktop] warning: could not persist managed CLI state: {}", err.message);
    }

    if ctx.save_receipt_to_config {
        save_cli_install_receipt(&active_link, &managed_current);
    }

    prune_unused_versions(&versions_dir, &version_dir_name);

    let updated_receipt = CliInstallReceipt {
        link_path: active_link.display().to_string(),
        target_path: managed_current.display().to_string(),
    };
    let refreshed_status = inspect_cli_status_with_managed_root(
        ctx.target_link,
        ctx.sidecar_bin,
        ctx.path_dirs,
        ctx.extra_dirs,
        ctx.home,
        Some(ctx.managed_root),
        Some(&updated_receipt),
        ctx.is_admin_user,
        true,
    );

    Ok((version_dir_name, refreshed_status))
}

fn resolve_runtime_feed_config<R: Runtime>(app: &AppHandle<R>) -> Option<CliFeedConfig> {
    let allow_override = allow_cli_updater_test_override();
    #[cfg(any(test, feature = "qa-cli-updater-override"))]
    let env_manifest = std::env::var(CLI_UPDATER_MANIFEST_URL_ENV)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    #[cfg(not(any(test, feature = "qa-cli-updater-override")))]
    let env_manifest: Option<String> = None;

    #[cfg(any(test, feature = "qa-cli-updater-override"))]
    let env_sig = std::env::var(CLI_UPDATER_MANIFEST_SIG_URL_ENV)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    #[cfg(not(any(test, feature = "qa-cli-updater-override")))]
    let env_sig: Option<String> = None;

    #[cfg(any(test, feature = "qa-cli-updater-override"))]
    let env_pubkey = std::env::var(CLI_UPDATER_PUBKEY_ENV)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    #[cfg(not(any(test, feature = "qa-cli-updater-override")))]
    let env_pubkey: Option<String> = None;

    #[cfg(any(test, feature = "qa-cli-updater-override"))]
    let allow_adhoc_codesign = std::env::var(CLI_UPDATER_ALLOW_ADHOC_ENV)
        .ok()
        .map(|s| matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);
    #[cfg(not(any(test, feature = "qa-cli-updater-override")))]
    let allow_adhoc_codesign = false;

    let pubkey = env_pubkey.or_else(|| configured_pubkey(app))?;
    if !is_updater_configured(Some(&pubkey)) {
        return None;
    }

    let manifest_url = env_manifest
        .clone()
        .unwrap_or_else(|| DEFAULT_CLI_MANIFEST_URL.to_owned());
    let manifest_sig_url = env_sig.unwrap_or_else(|| {
        if let Some(ref custom_manifest) = env_manifest {
            format!("{custom_manifest}.sig")
        } else {
            DEFAULT_CLI_MANIFEST_SIG_URL.to_owned()
        }
    });

    Some(CliFeedConfig {
        manifest_url,
        manifest_sig_url,
        pubkey,
        allow_test_override: allow_override,
        allow_adhoc_codesign,
    })
}

fn emit_cli_updater_status<R: Runtime>(app: &AppHandle<R>, snapshot: &CliUpdaterStatusSnapshot) {
    let _ = app.emit_to(MAIN_WINDOW_LABEL, CLI_UPDATER_STATUS_EVENT, snapshot);
}

fn inspect_runtime_cli_status() -> CliStatus {
    let target_link = configured_target_link_path();
    let path_dirs = current_path_dirs();
    let extra_dirs = configured_extra_search_dirs();
    let sidecar = resolve_sidecar_path().ok();
    let home = current_home_dir();
    let managed_root = managed_cli_root_dir();
    let receipt = load_cli_install_receipt();
    inspect_cli_status_with_managed_root(
        &target_link,
        sidecar.as_deref(),
        &path_dirs,
        &extra_dirs,
        home.as_deref(),
        managed_root.as_deref(),
        receipt.as_ref(),
        current_user_is_admin(),
        true,
    )
}

pub fn current_cli_updater_snapshot<R: Runtime>(app: &AppHandle<R>) -> CliUpdaterStatusSnapshot {
    let cli = inspect_runtime_cli_status();
    let current_app_version = app.package_info().version.to_string();
    let configured = resolve_runtime_feed_config(app).is_some();
    app.state::<CliUpdaterState>()
        .snapshot_or_init(&cli, current_app_version, configured)
}

pub fn check_for_cli_updates_via_ipc<R: Runtime>(app: &AppHandle<R>) -> CliUpdaterStatusSnapshot {
    let fallback = current_cli_updater_snapshot(app);
    let Some(feed) = resolve_runtime_feed_config(app) else {
        let snap = app
            .state::<CliUpdaterState>()
            .update_snapshot(fallback, |s| {
                s.phase = CliUpdaterPhase::Unconfigured;
                s.error = Some(
                    "CLI updates are not configured in this build (missing signing public key)."
                        .to_owned(),
                );
                s.error_code = Some("unconfigured".to_owned());
            });
        emit_cli_updater_status(app, &snap);
        return snap;
    };

    let Some(guard) = app.state::<CliUpdaterState>().try_acquire_check() else {
        return current_cli_updater_snapshot(app);
    };

    let checking = app
        .state::<CliUpdaterState>()
        .update_snapshot(fallback.clone(), |s| {
            s.phase = CliUpdaterPhase::Checking;
            s.error = None;
            s.error_code = None;
            s.manual_command = None;
            s.downloaded_bytes = 0;
            s.total_bytes = None;
        });
    emit_cli_updater_status(app, &checking);

    let app_handle = app.clone();
    let current_app_version = app.package_info().version.to_string();
    tauri::async_runtime::spawn(async move {
        let _guard = guard;
        let checked_at = now_iso_utc();
        let cli = tauri::async_runtime::spawn_blocking(inspect_runtime_cli_status)
            .await
            .unwrap_or_else(|_| inspect_runtime_cli_status());
        let host_macos = tauri::async_runtime::spawn_blocking(current_macos_version)
            .await
            .ok()
            .flatten();

        match fetch_and_verify_manifest(&feed, std::env::consts::OS, std::env::consts::ARCH).await {
            Ok((manifest, artifact)) => {
                let compat = check_manifest_compatibility(
                    &manifest,
                    &current_app_version,
                    host_macos.as_deref(),
                );
                match compat {
                    Ok(CompatVerdict::Compatible) => {
                        let current_cli_ver = cli
                            .active_version
                            .as_deref()
                            .or(cli.bundled_version.as_deref());
                        match is_newer_cli_version(&manifest.version, current_cli_ver) {
                            Ok(true) => {
                                let avail = manifest.version.clone();
                                let min_app = manifest.min_app_version.clone();
                                let max_app = manifest.max_app_version.clone();
                                let notes = manifest.notes.clone();
                                app_handle.state::<CliUpdaterState>().store_pending(Some(
                                    PendingCliUpdate { manifest, artifact },
                                ));
                                let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                                    CliUpdaterStatusSnapshot::from_cli_status(
                                        &cli,
                                        current_app_version,
                                        true,
                                    ),
                                    |s| {
                                        s.refresh_cli_fields(&cli);
                                        s.phase = CliUpdaterPhase::Available;
                                        s.available_version = Some(avail);
                                        s.min_app_version = Some(min_app);
                                        s.max_app_version = max_app;
                                        s.release_notes = notes;
                                        s.last_checked_at = Some(checked_at.clone());
                                        s.error = None;
                                        s.error_code = None;
                                        s.manual_command = None;
                                    },
                                );
                                emit_cli_updater_status(&app_handle, &snap);
                            }
                            Ok(false) => {
                                app_handle.state::<CliUpdaterState>().store_pending(None);
                                let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                                    CliUpdaterStatusSnapshot::from_cli_status(
                                        &cli,
                                        current_app_version,
                                        true,
                                    ),
                                    |s| {
                                        s.refresh_cli_fields(&cli);
                                        s.phase = CliUpdaterPhase::UpToDate;
                                        s.available_version = None;
                                        s.min_app_version = Some(manifest.min_app_version.clone());
                                        s.max_app_version = manifest.max_app_version.clone();
                                        s.release_notes = None;
                                        s.last_checked_at = Some(checked_at.clone());
                                        s.error = None;
                                        s.error_code = None;
                                        s.manual_command = None;
                                    },
                                );
                                emit_cli_updater_status(&app_handle, &snap);
                            }
                            Err(err) => {
                                app_handle.state::<CliUpdaterState>().store_pending(None);
                                let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                                    CliUpdaterStatusSnapshot::from_cli_status(
                                        &cli,
                                        current_app_version,
                                        true,
                                    ),
                                    |s| {
                                        s.refresh_cli_fields(&cli);
                                        s.phase = CliUpdaterPhase::Error;
                                        s.last_checked_at = Some(checked_at.clone());
                                        s.error = Some(err.message);
                                        s.error_code = Some(err.code.to_owned());
                                    },
                                );
                                emit_cli_updater_status(&app_handle, &snap);
                            }
                        }
                    }
                    Ok(CompatVerdict::AppTooOld { required_min }) => {
                        app_handle.state::<CliUpdaterState>().store_pending(None);
                        let msg = format!(
                            "Alibai CLI v{} requires Alibai Desktop v{} or newer (current app: v{}). Update the desktop app first.",
                            manifest.version, required_min, current_app_version
                        );
                        let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                            CliUpdaterStatusSnapshot::from_cli_status(
                                &cli,
                                current_app_version,
                                true,
                            ),
                            |s| {
                                s.refresh_cli_fields(&cli);
                                s.phase = CliUpdaterPhase::Incompatible;
                                s.available_version = Some(manifest.version.clone());
                                s.min_app_version = Some(required_min);
                                s.max_app_version = manifest.max_app_version.clone();
                                s.release_notes = manifest.notes.clone();
                                s.last_checked_at = Some(checked_at.clone());
                                s.error = Some(msg);
                                s.error_code = Some("incompatible_app_version".to_owned());
                            },
                        );
                        emit_cli_updater_status(&app_handle, &snap);
                    }
                    Ok(CompatVerdict::AppTooNew { required_max }) => {
                        app_handle.state::<CliUpdaterState>().store_pending(None);
                        let msg = format!(
                            "Alibai CLI v{} supports up to Alibai Desktop v{} (current app: v{}).",
                            manifest.version, required_max, current_app_version
                        );
                        let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                            CliUpdaterStatusSnapshot::from_cli_status(
                                &cli,
                                current_app_version,
                                true,
                            ),
                            |s| {
                                s.refresh_cli_fields(&cli);
                                s.phase = CliUpdaterPhase::Incompatible;
                                s.available_version = Some(manifest.version.clone());
                                s.min_app_version = Some(manifest.min_app_version.clone());
                                s.max_app_version = Some(required_max);
                                s.release_notes = manifest.notes.clone();
                                s.last_checked_at = Some(checked_at.clone());
                                s.error = Some(msg);
                                s.error_code = Some("incompatible_app_version".to_owned());
                            },
                        );
                        emit_cli_updater_status(&app_handle, &snap);
                    }
                    Ok(CompatVerdict::OsTooOld { required_min_macos }) => {
                        app_handle.state::<CliUpdaterState>().store_pending(None);
                        let msg = format!(
                            "Alibai CLI v{} requires macOS {} or newer.",
                            manifest.version, required_min_macos
                        );
                        let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                            CliUpdaterStatusSnapshot::from_cli_status(
                                &cli,
                                current_app_version,
                                true,
                            ),
                            |s| {
                                s.refresh_cli_fields(&cli);
                                s.phase = CliUpdaterPhase::Incompatible;
                                s.available_version = Some(manifest.version.clone());
                                s.min_app_version = Some(manifest.min_app_version.clone());
                                s.max_app_version = manifest.max_app_version.clone();
                                s.release_notes = manifest.notes.clone();
                                s.last_checked_at = Some(checked_at.clone());
                                s.error = Some(msg);
                                s.error_code = Some("incompatible_os_version".to_owned());
                            },
                        );
                        emit_cli_updater_status(&app_handle, &snap);
                    }
                    Err(err) => {
                        app_handle.state::<CliUpdaterState>().store_pending(None);
                        let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                            CliUpdaterStatusSnapshot::from_cli_status(
                                &cli,
                                current_app_version,
                                true,
                            ),
                            |s| {
                                s.refresh_cli_fields(&cli);
                                s.phase = CliUpdaterPhase::Error;
                                s.last_checked_at = Some(checked_at.clone());
                                s.error = Some(err.message);
                                s.error_code = Some(err.code.to_owned());
                            },
                        );
                        emit_cli_updater_status(&app_handle, &snap);
                    }
                }
            }
            Err(err) => {
                app_handle.state::<CliUpdaterState>().store_pending(None);
                let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                    CliUpdaterStatusSnapshot::from_cli_status(&cli, current_app_version, true),
                    |s| {
                        s.refresh_cli_fields(&cli);
                        s.phase = CliUpdaterPhase::Error;
                        s.last_checked_at = Some(checked_at.clone());
                        s.error = Some(err.message);
                        s.error_code = Some(err.code.to_owned());
                    },
                );
                emit_cli_updater_status(&app_handle, &snap);
            }
        }
    });

    checking
}

pub fn install_available_cli_update_via_ipc<R: Runtime>(
    app: &AppHandle<R>,
    elevate: bool,
) -> Result<CliUpdaterStatusSnapshot, String> {
    let Some(feed) = resolve_runtime_feed_config(app) else {
        return Err(
            "CLI updates are not configured in this build (missing signing public key).".to_owned(),
        );
    };
    let Some(managed_root) = managed_cli_root_dir() else {
        return Err("Could not determine app-managed CLI directory.".to_owned());
    };

    let (guard, pending) = app.state::<CliUpdaterState>().try_acquire_install()?;
    let fallback = current_cli_updater_snapshot(app);
    let downloading = app
        .state::<CliUpdaterState>()
        .update_snapshot(fallback, |s| {
            s.phase = CliUpdaterPhase::Downloading;
            s.downloaded_bytes = 0;
            s.total_bytes = None;
            s.error = None;
            s.error_code = None;
            s.manual_command = None;
        });
    emit_cli_updater_status(app, &downloading);

    let app_handle = app.clone();
    let current_app_version = app.package_info().version.to_string();
    tauri::async_runtime::spawn(async move {
        let _guard = guard;
        let target_link = configured_target_link_path();
        let path_dirs = current_path_dirs();
        let extra_dirs = configured_extra_search_dirs();
        let sidecar = resolve_sidecar_path().ok();
        let home = current_home_dir();
        let receipt = load_cli_install_receipt();
        let is_admin_user = current_user_is_admin();
        let host_macos = tauri::async_runtime::spawn_blocking(current_macos_version)
            .await
            .ok()
            .flatten();
        let expected_team_id = if feed.allow_adhoc_codesign {
            None
        } else {
            tauri::async_runtime::spawn_blocking(current_app_team_identifier)
                .await
                .ok()
                .flatten()
        };

        let ctx = StandaloneInstallContext {
            target_link: &target_link,
            sidecar_bin: sidecar.as_deref(),
            path_dirs: &path_dirs,
            extra_dirs: &extra_dirs,
            home: home.as_deref(),
            managed_root: &managed_root,
            receipt: receipt.as_ref(),
            current_app_version: &current_app_version,
            host_macos_version: host_macos.as_deref(),
            is_admin_user,
            elevate,
            allow_elevated_override_for_qa: allow_elevated_override_path(),
            verification_mode: BinaryVerificationMode::StrictMacOs {
                expected_team_id,
                allow_adhoc: feed.allow_adhoc_codesign,
            },
            save_receipt_to_config: true,
        };

        let progress_app = app_handle.clone();
        let outcome = perform_standalone_cli_install(
            &ctx,
            &feed,
            pending,
            std::env::consts::OS,
            std::env::consts::ARCH,
            move |phase, downloaded, total| {
                let snap = progress_app.state::<CliUpdaterState>().update_snapshot(
                    current_cli_updater_snapshot(&progress_app),
                    |s| {
                        s.phase = phase;
                        s.downloaded_bytes = downloaded;
                        if total.is_some() {
                            s.total_bytes = total;
                        }
                    },
                );
                emit_cli_updater_status(&progress_app, &snap);
            },
            run_elevated_macos_install,
        )
        .await;

        match outcome {
            Ok((_new_version, refreshed_cli)) => {
                app_handle.state::<CliUpdaterState>().store_pending(None);
                let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                    CliUpdaterStatusSnapshot::from_cli_status(
                        &refreshed_cli,
                        current_app_version,
                        true,
                    ),
                    |s| {
                        s.refresh_cli_fields(&refreshed_cli);
                        s.phase = CliUpdaterPhase::Updated;
                        s.available_version = None;
                        s.release_notes = None;
                        s.error = None;
                        s.error_code = None;
                        s.manual_command = None;
                    },
                );
                emit_cli_updater_status(&app_handle, &snap);
                let _ = crate::tray::refresh_recent_cases(&app_handle);
            }
            Err(err) => {
                let refreshed_cli = inspect_runtime_cli_status();
                let next_phase = if err.auth_canceled {
                    CliUpdaterPhase::AuthCanceled
                } else if err.permission_denied {
                    CliUpdaterPhase::PermissionDenied
                } else if err.code == "incompatible_app_version"
                    || err.code == "incompatible_os_version"
                {
                    CliUpdaterPhase::Incompatible
                } else {
                    CliUpdaterPhase::Error
                };
                let snap = app_handle.state::<CliUpdaterState>().update_snapshot(
                    CliUpdaterStatusSnapshot::from_cli_status(
                        &refreshed_cli,
                        current_app_version,
                        true,
                    ),
                    |s| {
                        s.refresh_cli_fields(&refreshed_cli);
                        s.phase = next_phase;
                        s.error = if err.auth_canceled {
                            None
                        } else {
                            Some(err.message)
                        };
                        s.error_code = Some(err.code.to_owned());
                        s.manual_command = err.manual_command;
                    },
                );
                emit_cli_updater_status(&app_handle, &snap);
            }
        }
    });

    Ok(downloading)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli_install::uninstall_cli_with_managed_root;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;

    struct TestMinisignKeypair {
        key_id: [u8; 8],
        pair: Ed25519KeyPair,
        tauri_pubkey_b64: String,
    }

    impl TestMinisignKeypair {
        fn generate() -> Self {
            let rng = SystemRandom::new();
            let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
            let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
            let key_id: [u8; 8] = [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88];
            let mut raw_pk = Vec::with_capacity(42);
            raw_pk.extend_from_slice(b"Ed");
            raw_pk.extend_from_slice(&key_id);
            raw_pk.extend_from_slice(pair.public_key().as_ref());
            let pk_line = base64::engine::general_purpose::STANDARD.encode(&raw_pk);
            let pk_text = format!(
                "untrusted comment: minisign public key: 8877665544332211\n{pk_line}\n"
            );
            let tauri_pubkey_b64 = base64::engine::general_purpose::STANDARD.encode(pk_text);
            Self {
                key_id,
                pair,
                tauri_pubkey_b64,
            }
        }

        fn sign_tauri_base64(&self, data: &[u8]) -> String {
            // Standard minisign legacy (unhashed Ed) signature accepted by minisign_verify::PublicKey::verify(..., true).
            let sig = self.pair.sign(data);
            let mut sig_bin = Vec::with_capacity(74);
            sig_bin.extend_from_slice(b"Ed");
            sig_bin.extend_from_slice(&self.key_id);
            sig_bin.extend_from_slice(sig.as_ref());
            let sig_b64 = base64::engine::general_purpose::STANDARD.encode(&sig_bin);

            let trusted_comment = "timestamp:1700000000\tfile:test";
            let mut global_msg = Vec::with_capacity(64 + trusted_comment.len());
            global_msg.extend_from_slice(sig.as_ref());
            global_msg.extend_from_slice(trusted_comment.as_bytes());
            let global_sig = self.pair.sign(&global_msg);
            let global_b64 = base64::engine::general_purpose::STANDARD.encode(global_sig.as_ref());

            let full = format!(
                "untrusted comment: signature from minisign secret key\n{sig_b64}\ntrusted comment: {trusted_comment}\n{global_b64}\n"
            );
            base64::engine::general_purpose::STANDARD.encode(full)
        }
    }

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "alibai-cli-updater-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn create_fake_binary(path: &Path, version: &str) -> PathBuf {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, format!("#!/bin/sh\necho {version}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        path.to_path_buf()
    }

    fn build_test_cli_tar_gz(version_output: &str) -> Vec<u8> {
        let mut tar_buf = Vec::new();
        {
            let enc = GzEncoder::new(&mut tar_buf, Compression::default());
            let mut builder = tar::Builder::new(enc);

            let add_file = |b: &mut tar::Builder<GzEncoder<&mut Vec<u8>>>,
                            rel: &str,
                            content: &[u8],
                            mode: u32| {
                let mut header = tar::Header::new_gnu();
                header.set_size(content.len() as u64);
                header.set_mode(mode);
                header.set_cksum();
                b.append_data(&mut header, rel, content).unwrap();
            };

            let script = format!("#!/bin/sh\necho {version_output}\n");
            add_file(&mut builder, "bin/alibai", script.as_bytes(), 0o755);
            add_file(
                &mut builder,
                "resources/viewer/index.html",
                b"<!doctype html><main id=\"app\"></main>",
                0o644,
            );
            add_file(
                &mut builder,
                "resources/browser/grouped-evidence.js",
                b"export const ok = true;\n",
                0o644,
            );
            add_file(
                &mut builder,
                "resources/skills/alibai/SKILL.md",
                b"---\nname: alibai\n---\n",
                0o644,
            );
            builder.finish().unwrap();
        }
        tar_buf
    }

    struct MockHttpServer {
        base_url: String,
        stop: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockHttpServer {
        fn start(routes: BTreeMap<String, (u16, Vec<u8>)>) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let addr = listener.local_addr().unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = Arc::clone(&stop);

            let handle = thread::spawn(move || {
                while !stop_flag.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                            let mut reader = BufReader::new(&stream);
                            let mut first_line = String::new();
                            if reader.read_line(&mut first_line).is_ok() {
                                let path = first_line
                                    .split_whitespace()
                                    .nth(1)
                                    .unwrap_or("/")
                                    .to_owned();
                                // Drain headers
                                loop {
                                    let mut line = String::new();
                                    match reader.read_line(&mut line) {
                                        Ok(0) | Err(_) => break,
                                        Ok(_) if line == "\r\n" || line == "\n" => break,
                                        Ok(_) => {}
                                    }
                                }
                                let (status, body) = routes
                                    .get(&path)
                                    .cloned()
                                    .unwrap_or_else(|| (404, b"not found".to_vec()));
                                let reason = match status {
                                    200 => "OK",
                                    404 => "Not Found",
                                    500 => "Internal Server Error",
                                    _ => "Error",
                                };
                                let header = format!(
                                    "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    body.len()
                                );
                                let _ = stream.write_all(header.as_bytes());
                                let _ = stream.write_all(&body);
                                let _ = stream.flush();
                            }
                        }
                        Err(err) if err.kind() == ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
            });

            Self {
                base_url: format!("http://127.0.0.1:{}", addr.port()),
                stop,
                handle: Some(handle),
            }
        }
    }

    impl Drop for MockHttpServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn build_signed_feed_routes(
        kp: &TestMinisignKeypair,
        base_url: &str,
        version: &str,
        min_app_version: &str,
        archive: Vec<u8>,
        arch_override: Option<&str>,
    ) -> (Vec<u8>, String, Vec<u8>) {
        let sha256 = compute_sha256_hex(&archive);
        let archive_sig = kp.sign_tauri_base64(&archive);
        let arch = arch_override.unwrap_or("universal");
        let artifact = CliPlatformArtifact {
            platform: "darwin".to_owned(),
            arch: arch.to_owned(),
            url: format!("{base_url}/alibai-cli-{version}-darwin-universal.tar.gz"),
            sha256,
            signature: archive_sig,
            size: Some(archive.len() as u64),
        };
        let mut platforms = BTreeMap::new();
        platforms.insert("darwin-universal".to_owned(), artifact);
        let manifest = CliReleaseManifest {
            schema_version: 1,
            version: version.to_owned(),
            pub_date: Some("2026-12-15T00:00:00Z".to_owned()),
            notes: Some(format!("Release notes for {version}")),
            min_app_version: min_app_version.to_owned(),
            max_app_version: None,
            min_macos_version: Some("12.0".to_owned()),
            platforms,
        };
        let manifest_bytes = serde_json::to_vec_pretty(&manifest).unwrap();
        let manifest_sig = kp.sign_tauri_base64(&manifest_bytes);
        (manifest_bytes, manifest_sig, archive)
    }

    #[test]
    fn enforces_trusted_https_feed_and_artifact_urls_in_production_policy() {
        assert!(validate_feed_url(DEFAULT_CLI_MANIFEST_URL, false).is_ok());
        assert!(validate_feed_url("http://127.0.0.1:9999/cli-latest.json", false).is_err());
        assert!(validate_feed_url("https://evil.example/cli-latest.json", false).is_err());
        assert!(validate_feed_url("http://127.0.0.1:9999/cli-latest.json", true).is_ok());

        assert!(validate_artifact_url(
            "https://github.com/kut7728/alibi-for-ai/releases/download/cli-v0.11.0/alibai-cli-0.11.0-darwin-universal.tar.gz",
            false
        )
        .is_ok());
        assert!(validate_artifact_url(
            "https://github.com/other/repo/releases/download/cli-v0.11.0/alibai-cli.tar.gz",
            false
        )
        .is_err());
        assert!(validate_artifact_url(
            "http://github.com/kut7728/alibi-for-ai/releases/download/cli-v0.11.0/alibai-cli.tar.gz",
            false
        )
        .is_err());
    }

    #[test]
    fn rejects_tar_slip_and_symlink_entries_during_extraction() {
        let root = make_temp_dir("tarslip");

        // 1. Archive with symlink entry must be rejected
        let mut sym_tar = Vec::new();
        {
            let enc = GzEncoder::new(&mut sym_tar, Compression::default());
            let mut builder = tar::Builder::new(enc);
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_size(0);
            header.set_cksum();
            builder.append_link(&mut header, "bin/alibai", "/etc/passwd").unwrap();
            builder.finish().unwrap();
        }
        let err = extract_verified_archive(&sym_tar, &root.join("out1")).unwrap_err();
        assert_eq!(err.code, "invalid_archive");

        // 2. Archive missing required resources must be rejected
        let mut incomplete = Vec::new();
        {
            let enc = GzEncoder::new(&mut incomplete, Compression::default());
            let mut builder = tar::Builder::new(enc);
            let mut header = tar::Header::new_gnu();
            header.set_size(5);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, "bin/alibai", &b"hello"[..]).unwrap();
            builder.finish().unwrap();
        }
        let err2 = extract_verified_archive(&incomplete, &root.join("out2")).unwrap_err();
        assert_eq!(err2.code, "invalid_archive");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn single_flight_lock_rejects_duplicate_concurrent_check_and_install() {
        let state = CliUpdaterState::default();
        let g1 = state.try_acquire_check().expect("first check acquires lock");
        assert!(state.try_acquire_check().is_none(), "duplicate check must be rejected");
        assert!(state.try_acquire_install().is_err(), "install during check must be rejected");
        drop(g1);

        let (g2, _) = state.try_acquire_install().expect("install acquires lock");
        assert!(state.try_acquire_check().is_none(), "check during install must be rejected");
        assert!(state.try_acquire_install().is_err(), "duplicate install must be rejected");
        drop(g2);

        assert!(state.try_acquire_check().is_some(), "lock releases cleanly on drop");
    }

    #[cfg(unix)]
    #[test]
    fn transitions_bundled_to_standalone_then_updates_standalone_and_cleans_up_safely() {
        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("happy-path");
            let sidecar = create_fake_binary(
                &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let bin_dir = root.join("bin");
            fs::create_dir_all(&bin_dir).unwrap();
            let active_link = bin_dir.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            let managed_root = root.join("managed-cli");
            let home_dir = root.join("home");
            fs::create_dir_all(&home_dir).unwrap();

            let kp = TestMinisignKeypair::generate();
            let archive_v11 = build_test_cli_tar_gz("0.11.0");

            // Start mock HTTP feed serving v0.11.0
            let listener_probe = MockHttpServer::start(BTreeMap::new());
            let _ = listener_probe;
            // Two-phase server setup using placeholder route injection
            let server_v11 = {
                let l = TcpListener::bind("127.0.0.1:0").unwrap();
                let port = l.local_addr().unwrap().port();
                drop(l);
                let base_url = format!("http://127.0.0.1:{port}");
                let (m_bytes, m_sig, arch_bytes) =
                    build_signed_feed_routes(&kp, &base_url, "0.11.0", "0.2.1", archive_v11, None);
                let mut routes = BTreeMap::new();
                routes.insert("/cli-latest.json".to_owned(), (200, m_bytes));
                routes.insert("/cli-latest.json.sig".to_owned(), (200, m_sig.into_bytes()));
                routes.insert(
                    "/alibai-cli-0.11.0-darwin-universal.tar.gz".to_owned(),
                    (200, arch_bytes),
                );
                // Bind dedicated ephemeral server and rewrite manifest URL to its exact port
                let s = MockHttpServer::start(routes);
                s
            };
            // Rebuild with exact bound server URL!
            let archive_v11_exact = build_test_cli_tar_gz("0.11.0");
            let server_v11 = {
                drop(server_v11);
                let archive = archive_v11_exact;
                let kp_ref = &kp;
                // Use a tiny closure server that reads its own actual bound address!
                let listener = TcpListener::bind("127.0.0.1:0").unwrap();
                let addr = listener.local_addr().unwrap();
                let base_url = format!("http://127.0.0.1:{}", addr.port());
                let (m_bytes, m_sig, arch_bytes) =
                    build_signed_feed_routes(kp_ref, &base_url, "0.11.0", "0.2.1", archive, None);
                let mut routes = BTreeMap::new();
                routes.insert("/cli-latest.json".to_owned(), (200, m_bytes));
                routes.insert("/cli-latest.json.sig".to_owned(), (200, m_sig.into_bytes()));
                routes.insert(
                    "/alibai-cli-0.11.0-darwin-universal.tar.gz".to_owned(),
                    (200, arch_bytes),
                );
                listener.set_nonblocking(true).unwrap();
                let stop = Arc::new(AtomicBool::new(false));
                let stop_flag = Arc::clone(&stop);
                let handle = thread::spawn(move || {
                    while !stop_flag.load(Ordering::Relaxed) {
                        match listener.accept() {
                            Ok((mut stream, _)) => {
                                let _ = stream.set_nonblocking(false);
                                let mut reader = BufReader::new(&stream);
                                let mut first_line = String::new();
                                if reader.read_line(&mut first_line).is_ok() {
                                    let path = first_line
                                        .split_whitespace()
                                        .nth(1)
                                        .unwrap_or("/")
                                        .to_owned();
                                    loop {
                                        let mut line = String::new();
                                        match reader.read_line(&mut line) {
                                            Ok(0) | Err(_) => break,
                                            Ok(_) if line == "\r\n" || line == "\n" => break,
                                            Ok(_) => {}
                                        }
                                    }
                                    let (status, body) = routes
                                        .get(&path)
                                        .cloned()
                                        .unwrap_or_else(|| (404, b"not found".to_vec()));
                                    let header = format!(
                                        "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        body.len()
                                    );
                                    let _ = stream.write_all(header.as_bytes());
                                    let _ = stream.write_all(&body);
                                    let _ = stream.flush();
                                }
                            }
                            Err(err) if err.kind() == ErrorKind::WouldBlock => {
                                thread::sleep(Duration::from_millis(10));
                            }
                            Err(_) => break,
                        }
                    }
                });
                MockHttpServer {
                    base_url,
                    stop,
                    handle: Some(handle),
                }
            };

            let feed = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", server_v11.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", server_v11.base_url),
                pubkey: kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&bin_dir),
                extra_dirs: &[],
                home: Some(&home_dir),
                managed_root: &managed_root,
                receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: true,
                elevate: false,
                allow_elevated_override_for_qa: false,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
            };

            // Step A: Bundled 0.10.0 -> Standalone 0.11.0
            let (installed_ver, status_v11) = perform_standalone_cli_install(
                &ctx,
                &feed,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("writable link must not request elevation"),
            )
            .await
            .expect("bundled -> standalone update should succeed");

            assert_eq!(installed_ver, "0.11.0");
            assert_eq!(status_v11.status, CliStatusKind::InstalledStandalone);
            assert_eq!(status_v11.cli_source, Some(CliSourceKind::Standalone));
            assert_eq!(status_v11.active_version.as_deref(), Some("0.11.0"));
            assert_eq!(status_v11.bundled_version.as_deref(), Some("0.10.0"));
            assert_eq!(
                fs::read_link(&active_link).unwrap(),
                managed_cli_current_link(&managed_root)
            );
            // Bundled sidecar inside .app is 100% untouched!
            assert_eq!(probe_cli_version(&sidecar).as_deref(), Some("0.10.0"));
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));

            // Step B: Standalone 0.11.0 -> Standalone 0.12.0 (never touches active_link!)
            let server_v12 = {
                let listener = TcpListener::bind("127.0.0.1:0").unwrap();
                let addr = listener.local_addr().unwrap();
                let base_url = format!("http://127.0.0.1:{}", addr.port());
                let (m_bytes, m_sig, arch_bytes) = build_signed_feed_routes(
                    &kp,
                    &base_url,
                    "0.12.0",
                    "0.2.1",
                    build_test_cli_tar_gz("0.12.0"),
                    None,
                );
                let mut routes = BTreeMap::new();
                routes.insert("/cli-latest.json".to_owned(), (200, m_bytes));
                routes.insert("/cli-latest.json.sig".to_owned(), (200, m_sig.into_bytes()));
                routes.insert(
                    "/alibai-cli-0.12.0-darwin-universal.tar.gz".to_owned(),
                    (200, arch_bytes),
                );
                listener.set_nonblocking(true).unwrap();
                let stop = Arc::new(AtomicBool::new(false));
                let stop_flag = Arc::clone(&stop);
                let handle = thread::spawn(move || {
                    while !stop_flag.load(Ordering::Relaxed) {
                        match listener.accept() {
                            Ok((mut stream, _)) => {
                                let _ = stream.set_nonblocking(false);
                                let mut reader = BufReader::new(&stream);
                                let mut first_line = String::new();
                                if reader.read_line(&mut first_line).is_ok() {
                                    let path = first_line
                                        .split_whitespace()
                                        .nth(1)
                                        .unwrap_or("/")
                                        .to_owned();
                                    loop {
                                        let mut line = String::new();
                                        match reader.read_line(&mut line) {
                                            Ok(0) | Err(_) => break,
                                            Ok(_) if line == "\r\n" || line == "\n" => break,
                                            Ok(_) => {}
                                        }
                                    }
                                    let (status, body) = routes
                                        .get(&path)
                                        .cloned()
                                        .unwrap_or_else(|| (404, b"not found".to_vec()));
                                    let header = format!(
                                        "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        body.len()
                                    );
                                    let _ = stream.write_all(header.as_bytes());
                                    let _ = stream.write_all(&body);
                                    let _ = stream.flush();
                                }
                            }
                            Err(err) if err.kind() == ErrorKind::WouldBlock => {
                                thread::sleep(Duration::from_millis(10));
                            }
                            Err(_) => break,
                        }
                    }
                });
                MockHttpServer {
                    base_url,
                    stop,
                    handle: Some(handle),
                }
            };

            let feed_v12 = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", server_v12.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", server_v12.base_url),
                pubkey: kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };

            let (ver12, status_v12) = perform_standalone_cli_install(
                &ctx,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("subsequent standalone update must NEVER require elevation"),
            )
            .await
            .expect("standalone -> newer standalone should succeed");
            assert_eq!(ver12, "0.12.0");
            assert_eq!(status_v12.status, CliStatusKind::InstalledStandalone);
            assert_eq!(status_v12.active_version.as_deref(), Some("0.12.0"));
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.12.0"));
            // Old version 0.11.0 was pruned!
            assert!(!managed_cli_versions_dir(&managed_root).join("0.11.0").exists());
            assert!(managed_cli_versions_dir(&managed_root).join("0.12.0").exists());

            // Step C: Cleanup / uninstall removes active_link + managed_root, preserves sidecar!
            let cleanup = uninstall_cli_with_managed_root(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&bin_dir),
                &[],
                Some(&managed_root),
                None,
                true,
            );
            assert!(!cleanup.already_absent);
            assert!(cleanup.failed.is_empty());
            assert!(cleanup.skipped.is_empty());
            assert!(fs::symlink_metadata(&active_link).is_err());
            assert!(!managed_root.exists());
            assert!(sidecar.exists(), "bundled sidecar must NEVER be deleted by cleanup");
            assert_eq!(cleanup.status.status, CliStatusKind::NotInstalled);

            let _ = fs::remove_dir_all(&root);
        });
    }

    #[cfg(unix)]
    #[test]
    fn failure_modes_preserve_previous_working_cli_and_refuse_third_party_overwrite() {
        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("failures");
            let sidecar = create_fake_binary(
                &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let bin_dir = root.join("bin");
            fs::create_dir_all(&bin_dir).unwrap();
            let active_link = bin_dir.join("alibai");
            let managed_root = root.join("managed-cli");
            let home_dir = root.join("home");
            fs::create_dir_all(&home_dir).unwrap();

            let kp = TestMinisignKeypair::generate();
            let other_kp = TestMinisignKeypair::generate();

            // Helper to spin up a single-use mock feed with custom routes
            let start_server = |make_routes: Box<dyn FnOnce(&str) -> BTreeMap<String, (u16, Vec<u8>)>>| {
                let listener = TcpListener::bind("127.0.0.1:0").unwrap();
                let addr = listener.local_addr().unwrap();
                let base_url = format!("http://127.0.0.1:{}", addr.port());
                let routes = make_routes(&base_url);
                listener.set_nonblocking(true).unwrap();
                let stop = Arc::new(AtomicBool::new(false));
                let stop_flag = Arc::clone(&stop);
                let handle = thread::spawn(move || {
                    while !stop_flag.load(Ordering::Relaxed) {
                        match listener.accept() {
                            Ok((mut stream, _)) => {
                                let _ = stream.set_nonblocking(false);
                                let mut reader = BufReader::new(&stream);
                                let mut first_line = String::new();
                                if reader.read_line(&mut first_line).is_ok() {
                                    let path = first_line
                                        .split_whitespace()
                                        .nth(1)
                                        .unwrap_or("/")
                                        .to_owned();
                                    loop {
                                        let mut line = String::new();
                                        match reader.read_line(&mut line) {
                                            Ok(0) | Err(_) => break,
                                            Ok(_) if line == "\r\n" || line == "\n" => break,
                                            Ok(_) => {}
                                        }
                                    }
                                    let (status, body) = routes
                                        .get(&path)
                                        .cloned()
                                        .unwrap_or_else(|| (404, b"not found".to_vec()));
                                    let header = format!(
                                        "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        body.len()
                                    );
                                    let _ = stream.write_all(header.as_bytes());
                                    let _ = stream.write_all(&body);
                                    let _ = stream.flush();
                                }
                            }
                            Err(err) if err.kind() == ErrorKind::WouldBlock => {
                                thread::sleep(Duration::from_millis(10));
                            }
                            Err(_) => break,
                        }
                    }
                });
                MockHttpServer {
                    base_url,
                    stop,
                    handle: Some(handle),
                }
            };

            // Case 1: Third-party npm CLI MUST NOT be overwritten!
            let npm_cli = create_fake_binary(
                &root.join("node_modules/alibai/dist/cli.js"),
                "0.9.5",
            );
            std::os::unix::fs::symlink(&npm_cli, &active_link).unwrap();
            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&bin_dir),
                extra_dirs: &[],
                home: Some(&home_dir),
                managed_root: &managed_root,
                receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: true,
                elevate: false,
                allow_elevated_override_for_qa: false,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
            };
            let dummy_feed = CliFeedConfig {
                manifest_url: "http://127.0.0.1:1/cli-latest.json".to_owned(),
                manifest_sig_url: "http://127.0.0.1:1/cli-latest.json.sig".to_owned(),
                pubkey: kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };
            let err = perform_standalone_cli_install(
                &ctx,
                &dummy_feed,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| ElevatedExecResult::Succeeded,
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "third_party_cli");
            assert_eq!(
                fs::canonicalize(&active_link).unwrap(),
                fs::canonicalize(&npm_cli).unwrap()
            );

            // Switch active_link to proven bundled sidecar for all remaining failure checks
            fs::remove_file(&active_link).unwrap();
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();

            // Case 2: Invalid manifest signature (signed by wrong key)
            let wrong_sig_server = start_server(Box::new({
                let other_pub = TestMinisignKeypair::generate();
                move |base| {
                    let (m, s, a) = build_signed_feed_routes(
                        &other_pub,
                        base,
                        "0.11.0",
                        "0.2.1",
                        build_test_cli_tar_gz("0.11.0"),
                        None,
                    );
                    let mut r = BTreeMap::new();
                    r.insert("/cli-latest.json".to_owned(), (200, m));
                    r.insert("/cli-latest.json.sig".to_owned(), (200, s.into_bytes()));
                    r.insert("/alibai-cli-0.11.0-darwin-universal.tar.gz".to_owned(), (200, a));
                    r
                }
            }));
            let feed_wrong_sig = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", wrong_sig_server.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", wrong_sig_server.base_url),
                pubkey: kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };
            let err = perform_standalone_cli_install(
                &ctx,
                &feed_wrong_sig,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| ElevatedExecResult::Succeeded,
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "signature_invalid");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

            // Case 3: Incompatible minAppVersion (0.9.0 > 0.2.1)
            let compat_server = start_server(Box::new(|base| {
                let (m, s, a) = build_signed_feed_routes(
                    &kp,
                    base,
                    "0.11.0",
                    "0.9.0",
                    build_test_cli_tar_gz("0.11.0"),
                    None,
                );
                let mut r = BTreeMap::new();
                r.insert("/cli-latest.json".to_owned(), (200, m));
                r.insert("/cli-latest.json.sig".to_owned(), (200, s.into_bytes()));
                r.insert("/alibai-cli-0.11.0-darwin-universal.tar.gz".to_owned(), (200, a));
                r
            }));
            let feed_compat = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", compat_server.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", compat_server.base_url),
                pubkey: kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };
            let err = perform_standalone_cli_install(
                &ctx,
                &feed_compat,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| ElevatedExecResult::Succeeded,
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "incompatible_app_version");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

            // Case 4: SHA-256 mismatch (tampered archive served on download)
            let kp2 = TestMinisignKeypair::generate();
            let tampered_server = start_server(Box::new(move |base| {
                let good_archive = build_test_cli_tar_gz("0.11.0");
                let (m, s, _) =
                    build_signed_feed_routes(&kp2, base, "0.11.0", "0.2.1", good_archive.clone(), None);
                let mut tampered = good_archive;
                tampered[0] ^= 0xff;
                let mut r = BTreeMap::new();
                r.insert("/cli-latest.json".to_owned(), (200, m));
                r.insert("/cli-latest.json.sig".to_owned(), (200, s.into_bytes()));
                r.insert(
                    "/alibai-cli-0.11.0-darwin-universal.tar.gz".to_owned(),
                    (200, tampered),
                );
                r
            }));
            // Wait: use `other_kp` so we still hold its pubkey outside closure!
            drop(tampered_server);
            let tampered_server = start_server(Box::new(|base| {
                let good_archive = build_test_cli_tar_gz("0.11.0");
                let (m, s, _) = build_signed_feed_routes(
                    &other_kp,
                    base,
                    "0.11.0",
                    "0.2.1",
                    good_archive.clone(),
                    None,
                );
                let mut tampered = good_archive;
                tampered[0] ^= 0xff;
                let mut r = BTreeMap::new();
                r.insert("/cli-latest.json".to_owned(), (200, m));
                r.insert("/cli-latest.json.sig".to_owned(), (200, s.into_bytes()));
                r.insert(
                    "/alibai-cli-0.11.0-darwin-universal.tar.gz".to_owned(),
                    (200, tampered),
                );
                r
            }));
            let feed_tampered = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", tampered_server.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", tampered_server.base_url),
                pubkey: other_kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };
            let err = perform_standalone_cli_install(
                &ctx,
                &feed_tampered,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| ElevatedExecResult::Succeeded,
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "checksum_mismatch");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

            // Case 5: Smoke probe version mismatch (archive claims 0.11.0, binary prints 0.99.9)
            let mismatch_server = start_server(Box::new(|base| {
                let bad_ver_archive = build_test_cli_tar_gz("0.99.9");
                let (m, s, a) = build_signed_feed_routes(
                    &other_kp,
                    base,
                    "0.11.0",
                    "0.2.1",
                    bad_ver_archive,
                    None,
                );
                let mut r = BTreeMap::new();
                r.insert("/cli-latest.json".to_owned(), (200, m));
                r.insert("/cli-latest.json.sig".to_owned(), (200, s.into_bytes()));
                r.insert("/alibai-cli-0.11.0-darwin-universal.tar.gz".to_owned(), (200, a));
                r
            }));
            let feed_mismatch = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", mismatch_server.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", mismatch_server.base_url),
                pubkey: other_kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };
            let err = perform_standalone_cli_install(
                &ctx,
                &feed_mismatch,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| ElevatedExecResult::Succeeded,
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "version_mismatch");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            assert!(
                !managed_cli_current_link(&managed_root).exists(),
                "failed install must not leave active managed pointer"
            );

            // Case 6: Unsupported arch in manifest (x86_64-only artifact on aarch64 host)
            let arch_server = start_server(Box::new(|base| {
                let (m, s, a) = build_signed_feed_routes(
                    &other_kp,
                    base,
                    "0.11.0",
                    "0.2.1",
                    build_test_cli_tar_gz("0.11.0"),
                    Some("x86_64"),
                );
                let mut r = BTreeMap::new();
                r.insert("/cli-latest.json".to_owned(), (200, m));
                r.insert("/cli-latest.json.sig".to_owned(), (200, s.into_bytes()));
                r.insert("/alibai-cli-0.11.0-darwin-universal.tar.gz".to_owned(), (200, a));
                r
            }));
            let feed_arch = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", arch_server.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", arch_server.base_url),
                pubkey: other_kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };
            let err = perform_standalone_cli_install(
                &ctx,
                &feed_arch,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| ElevatedExecResult::Succeeded,
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "unsupported_arch");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

            // Case 7: HTTP 500 error from feed
            let err_server = start_server(Box::new(|_| {
                let mut r = BTreeMap::new();
                r.insert("/cli-latest.json".to_owned(), (500, b"boom".to_vec()));
                r
            }));
            let feed_500 = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", err_server.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", err_server.base_url),
                pubkey: other_kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };
            let err = perform_standalone_cli_install(
                &ctx,
                &feed_500,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| ElevatedExecResult::Succeeded,
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "network_error");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

            // Verify staging dir has zero leftover staging subdirs after all failures!
            if managed_cli_staging_dir(&managed_root).exists() {
                assert_eq!(
                    fs::read_dir(managed_cli_staging_dir(&managed_root))
                        .unwrap()
                        .count(),
                    0,
                    "staging artifacts must be cleaned up on every failure"
                );
            }

            let _ = fs::remove_dir_all(&root);
        });
    }

    #[cfg(unix)]
    #[test]
    fn one_time_elevation_rolls_back_on_cancel_and_subsequent_update_needs_no_elevation() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            // Use /private/tmp isolated dir so QA elevated policy permits the simulated root-owned slot.
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = PathBuf::from(format!(
                "/private/tmp/alibai-cli-upd-elev-{}-{nanos}",
                std::process::id()
            ));
            fs::create_dir_all(&root).unwrap();

            let sidecar = create_fake_binary(
                &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let readonly_bin = root.join("readonly-bin");
            fs::create_dir_all(&readonly_bin).unwrap();
            let active_link = readonly_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            let managed_root = root.join("managed-cli");
            let home_dir = root.join("home");
            let runs_dir = home_dir.join(".local/share/alibai/runs/run-1");
            let config_file = home_dir.join(".config/alibai/config.json");
            fs::create_dir_all(&runs_dir).unwrap();
            fs::create_dir_all(config_file.parent().unwrap()).unwrap();
            fs::write(runs_dir.join("run.json"), r#"{"id":"run-1"}"#).unwrap();
            fs::write(&config_file, r#"{"presets":{}}"#).unwrap();

            // Make bin dir read-only to simulate root-owned /usr/local/bin
            fs::set_permissions(&readonly_bin, fs::Permissions::from_mode(0o555)).unwrap();

            let kp = TestMinisignKeypair::generate();
            let start_version_server = |ver: &str| {
                let listener = TcpListener::bind("127.0.0.1:0").unwrap();
                let addr = listener.local_addr().unwrap();
                let base_url = format!("http://127.0.0.1:{}", addr.port());
                let (m_bytes, m_sig, arch_bytes) = build_signed_feed_routes(
                    &kp,
                    &base_url,
                    ver,
                    "0.2.1",
                    build_test_cli_tar_gz(ver),
                    None,
                );
                let mut routes = BTreeMap::new();
                routes.insert("/cli-latest.json".to_owned(), (200, m_bytes));
                routes.insert("/cli-latest.json.sig".to_owned(), (200, m_sig.into_bytes()));
                routes.insert(
                    format!("/alibai-cli-{ver}-darwin-universal.tar.gz"),
                    (200, arch_bytes),
                );
                listener.set_nonblocking(true).unwrap();
                let stop = Arc::new(AtomicBool::new(false));
                let stop_flag = Arc::clone(&stop);
                let handle = thread::spawn(move || {
                    while !stop_flag.load(Ordering::Relaxed) {
                        match listener.accept() {
                            Ok((mut stream, _)) => {
                                let _ = stream.set_nonblocking(false);
                                let mut reader = BufReader::new(&stream);
                                let mut first_line = String::new();
                                if reader.read_line(&mut first_line).is_ok() {
                                    let path = first_line
                                        .split_whitespace()
                                        .nth(1)
                                        .unwrap_or("/")
                                        .to_owned();
                                    loop {
                                        let mut line = String::new();
                                        match reader.read_line(&mut line) {
                                            Ok(0) | Err(_) => break,
                                            Ok(_) if line == "\r\n" || line == "\n" => break,
                                            Ok(_) => {}
                                        }
                                    }
                                    let (status, body) = routes
                                        .get(&path)
                                        .cloned()
                                        .unwrap_or_else(|| (404, b"not found".to_vec()));
                                    let header = format!(
                                        "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        body.len()
                                    );
                                    let _ = stream.write_all(header.as_bytes());
                                    let _ = stream.write_all(&body);
                                    let _ = stream.flush();
                                }
                            }
                            Err(err) if err.kind() == ErrorKind::WouldBlock => {
                                thread::sleep(Duration::from_millis(10));
                            }
                            Err(_) => break,
                        }
                    }
                });
                MockHttpServer {
                    base_url,
                    stop,
                    handle: Some(handle),
                }
            };

            let server11 = start_version_server("0.11.0");
            let feed11 = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", server11.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", server11.base_url),
                pubkey: kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&readonly_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                managed_root: &managed_root,
                receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: true,
                elevate: true,
                allow_elevated_override_for_qa: true,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
            };

            // 1. Canceled one-time elevation MUST roll back and leave bundled 0.10.0 intact!
            let canceled = perform_standalone_cli_install(
                &ctx,
                &feed11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| ElevatedExecResult::Canceled,
            )
            .await
            .unwrap_err();
            assert!(canceled.auth_canceled);
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            assert!(!managed_cli_current_link(&managed_root).exists());

            // 2. Approved one-time elevation transitions active_link -> managed_root/current
            let rb_clone = readonly_bin.clone();
            let (ver11, status11) = perform_standalone_cli_install(
                &ctx,
                &feed11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    // Simulate root executing the hardened shell script by temporarily granting write
                    fs::set_permissions(&rb_clone, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&rb_clone, fs::Permissions::from_mode(0o555)).unwrap();
                    if out.status.success() {
                        ElevatedExecResult::Succeeded
                    } else {
                        ElevatedExecResult::Failed(
                            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                        )
                    }
                },
            )
            .await
            .expect("approved one-time elevation should succeed");
            assert_eq!(ver11, "0.11.0");
            assert_eq!(status11.status, CliStatusKind::InstalledStandalone);
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));

            // 3. Subsequent update (0.11.0 -> 0.12.0) on STILL-READONLY bin dir needs ZERO elevation!
            let server12 = start_version_server("0.12.0");
            let feed12 = CliFeedConfig {
                manifest_url: format!("{}/cli-latest.json", server12.base_url),
                manifest_sig_url: format!("{}/cli-latest.json.sig", server12.base_url),
                pubkey: kp.tauri_pubkey_b64.clone(),
                allow_test_override: true,
                allow_adhoc_codesign: true,
            };
            let ctx_no_elevate = StandaloneInstallContext {
                elevate: false,
                ..ctx
            };
            let (ver12, status12) = perform_standalone_cli_install(
                &ctx_no_elevate,
                &feed12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("subsequent update must NEVER prompt for admin privileges"),
            )
            .await
            .expect("subsequent standalone update should succeed without elevation");
            assert_eq!(ver12, "0.12.0");
            assert_eq!(status12.active_version.as_deref(), Some("0.12.0"));
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.12.0"));

            // Runs & user config untouched!
            assert_eq!(
                fs::read_to_string(runs_dir.join("run.json")).unwrap(),
                r#"{"id":"run-1"}"#
            );
            assert_eq!(fs::read_to_string(&config_file).unwrap(), r#"{"presets":{}}"#);

            let _ = fs::set_permissions(&readonly_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&root);
        });
    }
}
