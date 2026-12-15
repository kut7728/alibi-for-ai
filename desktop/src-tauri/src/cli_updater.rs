use crate::cli_install::{
    allow_elevated_override_path, build_elevated_global_cli_update_shell_command,
    classify_cli_link_scope, cli_install_receipt_path, configured_extra_search_dirs,
    configured_target_link_path, current_home_dir, current_path_dirs, current_user_is_admin,
    global_managed_cli_root_dir, inspect_cli_status_with_roots, is_app_managed_status,
    is_executable_file, load_cli_install_receipt, load_global_cli_install_receipt,
    managed_cli_current_link, managed_cli_root_dir, managed_cli_staging_dir,
    managed_cli_state_path, managed_cli_versions_dir, points_to_canonical_target,
    replace_symlink_atomic, run_elevated_macos_cli_update, save_cli_install_receipt_to_path,
    validate_elevated_link_path_with_policy, validate_global_managed_cli,
    validate_global_managed_root_path_with_policy, verify_global_managed_root_safe,
    CliInstallReceipt, CliInstallScope, CliSourceKind, CliStatus, CliStatusKind,
    ElevatedExecResult, ElevatedGlobalCliUpdateRequest, GlobalRootOwnershipPolicy,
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
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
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
    pub cli_scope: Option<CliInstallScope>,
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
    pub requires_admin: bool,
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
        let requires_admin =
            cli.cli_scope == Some(CliInstallScope::Global) || cli.requires_admin;
        Self {
            phase: if configured {
                CliUpdaterPhase::Idle
            } else {
                CliUpdaterPhase::Unconfigured
            },
            current_cli_version: cli.active_version.clone(),
            current_cli_source: cli.cli_source,
            cli_scope: cli.cli_scope,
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
            requires_admin,
            manual_command: None,
            error: None,
            error_code: None,
        }
    }

    fn refresh_cli_fields(&mut self, cli: &CliStatus) {
        self.current_cli_version = cli.active_version.clone();
        self.current_cli_source = cli.cli_source;
        self.cli_scope = cli.cli_scope;
        self.bundled_cli_version = cli.bundled_version.clone();
        self.can_update_cli = is_app_managed_status(cli.status);
        self.requires_admin =
            cli.cli_scope == Some(CliInstallScope::Global) || cli.requires_admin;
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
    MockedCodesign {
        expected_team_id: Option<String>,
        allow_adhoc: bool,
        verify_success: bool,
        verify_stderr: String,
        info_success: bool,
        info_combined: String,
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

fn is_strict_numeric_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg.bytes().all(|b| b.is_ascii_digit())
        && (seg.len() == 1 || !seg.starts_with('0'))
}

/// Strictly parses a stable `MAJOR.MINOR.PATCH` version string matching the exact policy
/// shared with `desktop/scripts/package-cli-release.mjs` (`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$`).
/// Rejects prerelease tags, build metadata, `v` prefixes, leading zeros, and whitespace.
pub fn parse_strict_stable_version(raw: &str) -> Result<Version, CliUpdaterError> {
    let mut parts = raw.split('.');
    let (Some(maj_s), Some(min_s), Some(pat_s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(CliUpdaterError::new(
            "invalid_version",
            format!("Version '{raw}' must be a strict stable MAJOR.MINOR.PATCH string."),
        ));
    };
    if !is_strict_numeric_segment(maj_s)
        || !is_strict_numeric_segment(min_s)
        || !is_strict_numeric_segment(pat_s)
    {
        return Err(CliUpdaterError::new(
            "invalid_version",
            format!("Version '{raw}' must be a strict stable MAJOR.MINOR.PATCH string."),
        ));
    }
    let parsed = Version::parse(raw).map_err(|err| {
        CliUpdaterError::new(
            "invalid_version",
            format!("Invalid version '{raw}': {err}"),
        )
    })?;
    if !parsed.pre.is_empty() || !parsed.build.is_empty() || parsed.to_string() != raw {
        return Err(CliUpdaterError::new(
            "invalid_version",
            format!("Version '{raw}' must not include prerelease or build metadata."),
        ));
    }
    Ok(parsed)
}

pub fn parse_macos_version_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed != raw {
        return None;
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return None;
    }
    if !parts.iter().all(|seg| is_strict_numeric_segment(seg)) {
        return None;
    }
    let major = parts[0].parse::<u64>().ok()?;
    let minor = parts[1].parse::<u64>().ok()?;
    let patch = if parts.len() == 3 {
        parts[2].parse::<u64>().ok()?
    } else {
        0
    };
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
    let app_ver = parse_strict_stable_version(current_app_version.trim()).map_err(|_| {
        CliUpdaterError::new(
            "invalid_version",
            format!("Invalid desktop app version '{current_app_version}'."),
        )
    })?;
    let min_app_ver = parse_strict_stable_version(&manifest.min_app_version).map_err(|_| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!(
                "Invalid minAppVersion '{}' in CLI manifest (expected strict MAJOR.MINOR.PATCH).",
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
        let max_app_ver = parse_strict_stable_version(max_raw).map_err(|_| {
            CliUpdaterError::new(
                "invalid_manifest",
                format!(
                    "Invalid maxAppVersion '{max_raw}' in CLI manifest (expected strict MAJOR.MINOR.PATCH)."
                ),
            )
        })?;
        if app_ver > max_app_ver {
            return Ok(CompatVerdict::AppTooNew {
                required_max: max_app_ver.to_string(),
            });
        }
    }

    // Fail-closed minMacosVersion enforcement:
    // minMacosVersion is required in the manifest; if host macOS version detection fails
    // or returns unparseable output, OR if host macOS version < minMacosVersion, reject!
    let min_os_raw = manifest
        .min_macos_version
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CliUpdaterError::new(
                "invalid_manifest",
                "CLI manifest is missing required minMacosVersion.",
            )
        })?;
    let min_os = parse_macos_version_tuple(min_os_raw).ok_or_else(|| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!("Invalid minMacosVersion '{min_os_raw}' in CLI manifest."),
        )
    })?;
    let host_os_raw = host_macos_version.ok_or_else(|| {
        CliUpdaterError::new(
            "os_version_unknown",
            format!(
                "Could not determine host macOS version to verify minimum requirement (macOS {min_os_raw})."
            ),
        )
    })?;
    let host_os = parse_macos_version_tuple(host_os_raw.trim()).ok_or_else(|| {
        CliUpdaterError::new(
            "os_version_unknown",
            format!(
                "Unparseable host macOS version '{host_os_raw}'; refusing installation requiring macOS {min_os_raw}."
            ),
        )
    })?;
    if host_os < min_os {
        return Ok(CompatVerdict::OsTooOld {
            required_min_macos: min_os_raw.to_owned(),
        });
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

    parse_strict_stable_version(&manifest.version).map_err(|_| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!(
                "Invalid version '{}' in CLI manifest (expected strict stable MAJOR.MINOR.PATCH).",
                manifest.version
            ),
        )
    })?;
    parse_strict_stable_version(&manifest.min_app_version).map_err(|_| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!(
                "Invalid minAppVersion '{}' in CLI manifest (expected strict stable MAJOR.MINOR.PATCH).",
                manifest.min_app_version
            ),
        )
    })?;
    if let Some(ref max_raw) = manifest.max_app_version {
        parse_strict_stable_version(max_raw).map_err(|_| {
            CliUpdaterError::new(
                "invalid_manifest",
                format!(
                    "Invalid maxAppVersion '{max_raw}' in CLI manifest (expected strict stable MAJOR.MINOR.PATCH)."
                ),
            )
        })?;
    }
    let min_os_raw = manifest
        .min_macos_version
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CliUpdaterError::new(
                "invalid_manifest",
                "CLI manifest is missing required minMacosVersion.",
            )
        })?;
    if parse_macos_version_tuple(min_os_raw).is_none() {
        return Err(CliUpdaterError::new(
            "invalid_manifest",
            format!("Invalid minMacosVersion '{min_os_raw}' in CLI manifest."),
        ));
    }

    let artifact = select_platform_artifact(&manifest, target_os, target_arch)?;
    validate_artifact_url(&artifact.url, allow_test_override)?;

    Ok((manifest, artifact))
}

fn is_newer_cli_version(latest: &str, current: Option<&str>) -> Result<bool, CliUpdaterError> {
    let latest_ver = parse_strict_stable_version(latest).map_err(|_| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!("Invalid release version '{latest}' (expected strict stable MAJOR.MINOR.PATCH)."),
        )
    })?;
    let Some(cur_raw) = current else {
        return Ok(true);
    };
    let Ok(cur_ver) = parse_strict_stable_version(cur_raw.trim()) else {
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

fn is_adhoc_codesign_output(codesign_output: &str) -> bool {
    codesign_output.lines().any(|line| {
        let trimmed = line.trim();
        trimmed == "Signature=adhoc" || trimmed.starts_with("Signature=adhoc ")
    })
}

/// Fail-closed validation of macOS `codesign --verify` and `codesign -dvv` outputs.
/// In production (`allow_adhoc == false`), rejects installation if:
/// - `codesign --verify --deep --strict` fails
/// - the running app's Apple Developer TeamIdentifier could not be determined (`None` / empty)
/// - `codesign -dvv` fails
/// - the staged binary is ad-hoc signed (`Signature=adhoc`)
/// - the staged binary has no valid `TeamIdentifier=` (or `TeamIdentifier=not set`)
/// - the staged binary's `TeamIdentifier` does not match the running app's `TeamIdentifier`
pub fn verify_codesign_outputs(
    expected_team_id: Option<&str>,
    allow_adhoc: bool,
    verify_success: bool,
    verify_stderr: &str,
    info_success: bool,
    info_combined: &str,
) -> Result<(), CliUpdaterError> {
    if !verify_success {
        let detail = verify_stderr.trim();
        return Err(CliUpdaterError::new(
            "codesign_invalid",
            if detail.is_empty() {
                "Staged CLI binary failed macOS codesign verification.".to_owned()
            } else {
                format!("Staged CLI binary failed macOS codesign verification: {detail}")
            },
        ));
    }

    if allow_adhoc {
        return Ok(());
    }

    let required_team = expected_team_id
        .map(str::trim)
        .filter(|id| !id.is_empty() && *id != "not set")
        .ok_or_else(|| {
            CliUpdaterError::new(
                "codesign_invalid",
                "Could not determine Alibai Desktop Apple Developer TeamIdentifier; refusing unverified CLI installation.",
            )
        })?;

    if !info_success {
        return Err(CliUpdaterError::new(
            "codesign_invalid",
            "Failed to inspect staged CLI binary Apple Developer signature metadata.",
        ));
    }

    if is_adhoc_codesign_output(info_combined) {
        return Err(CliUpdaterError::new(
            "codesign_invalid",
            "Refusing ad-hoc signed CLI binary in production mode.",
        ));
    }

    let actual_team = parse_codesign_team_id(info_combined).ok_or_else(|| {
        CliUpdaterError::new(
            "codesign_invalid",
            "Staged CLI binary is missing an Apple Developer TeamIdentifier.",
        )
    })?;

    if actual_team != required_team {
        return Err(CliUpdaterError::new(
            "codesign_invalid",
            format!(
                "Staged CLI binary TeamIdentifier ({actual_team}) does not match Alibai Desktop ({required_team})."
            ),
        ));
    }

    Ok(())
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
    if !output.status.success() {
        return None;
    }
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    if is_adhoc_codesign_output(&combined) {
        return None;
    }
    parse_codesign_team_id(&combined)
}

#[cfg(not(target_os = "macos"))]
pub fn current_app_team_identifier() -> Option<String> {
    None
}

/// Strictly probes `<binary> --version` and requires exact `MAJOR.MINOR.PATCH` output
/// (no loose token searching, no `v` prefix stripping, no prerelease stripping).
pub fn probe_cli_version_exact(binary: &Path) -> Result<String, CliUpdaterError> {
    if !is_executable_file(binary) {
        return Err(CliUpdaterError::new(
            "verification_failed",
            "Staged CLI binary is not executable.",
        ));
    }
    let mut child = Command::new(binary)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|err| {
            CliUpdaterError::new(
                "verification_failed",
                format!("Failed to execute staged CLI '--version' smoke check: {err}"),
            )
        })?;

    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err(CliUpdaterError::new(
                        "verification_failed",
                        "Staged CLI '--version' smoke check exited with a non-zero status.",
                    ));
                }
                let output = child.wait_with_output().map_err(|err| {
                    CliUpdaterError::new(
                        "verification_failed",
                        format!("Failed to read staged CLI '--version' output: {err}"),
                    )
                })?;
                let raw = String::from_utf8(output.stdout).map_err(|_| {
                    CliUpdaterError::new(
                        "version_mismatch",
                        "Staged CLI '--version' output was not valid UTF-8.",
                    )
                })?;
                let trimmed = raw.trim_end_matches(['\r', '\n']);
                parse_strict_stable_version(trimmed).map_err(|_| {
                    CliUpdaterError::new(
                        "version_mismatch",
                        format!(
                            "Staged CLI reported non-exact or non-stable version '{trimmed}'."
                        ),
                    )
                })?;
                return Ok(trimmed.to_owned());
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(CliUpdaterError::new(
                        "verification_failed",
                        "Staged CLI '--version' smoke check timed out.",
                    ));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                return Err(CliUpdaterError::new(
                    "verification_failed",
                    format!("Failed waiting for staged CLI '--version' smoke check: {err}"),
                ));
            }
        }
    }
}

pub fn verify_staged_binary(
    staged_bin: &Path,
    expected_version: &str,
    mode: &BinaryVerificationMode,
) -> Result<(), CliUpdaterError> {
    parse_strict_stable_version(expected_version).map_err(|_| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!(
                "Manifest version '{expected_version}' must be a strict stable MAJOR.MINOR.PATCH string."
            ),
        )
    })?;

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

                let (info_success, info_combined) = if *allow_adhoc {
                    (true, String::new())
                } else {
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
                    (cs_info.status.success(), combined)
                };

                verify_codesign_outputs(
                    expected_team_id.as_deref(),
                    *allow_adhoc,
                    cs_verify.status.success(),
                    &String::from_utf8_lossy(&cs_verify.stderr),
                    info_success,
                    &info_combined,
                )?;
            }
            #[cfg(not(target_os = "macos"))]
            {
                if !allow_adhoc {
                    let _ = expected_team_id;
                    return Err(CliUpdaterError::new(
                        "codesign_invalid",
                        "Apple Developer ID codesign verification is only supported on macOS.",
                    ));
                }
            }
        }
        #[cfg(test)]
        BinaryVerificationMode::MockedCodesign {
            expected_team_id,
            allow_adhoc,
            verify_success,
            verify_stderr,
            info_success,
            info_combined,
        } => {
            verify_codesign_outputs(
                expected_team_id.as_deref(),
                *allow_adhoc,
                *verify_success,
                verify_stderr,
                *info_success,
                info_combined,
            )?;
        }
        #[cfg(test)]
        BinaryVerificationMode::TestScript => {}
    }

    let probed = probe_cli_version_exact(staged_bin)?;
    if probed != expected_version {
        return Err(CliUpdaterError::new(
            "version_mismatch",
            format!(
                "Staged CLI reported version '{probed}', which does not exactly match manifest version '{expected_version}'."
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

fn serialize_managed_state_json(version: &str, sha256: &str) -> Result<String, CliUpdaterError> {
    let payload = ManagedCliStateFile {
        version: version.to_owned(),
        sha256: sha256.to_ascii_lowercase(),
        updated_at: now_iso_utc(),
    };
    serde_json::to_string_pretty(&payload).map_err(|err| {
        CliUpdaterError::new(
            "state_write_failed",
            format!("Failed to serialize managed CLI state: {err}"),
        )
    })
}

fn write_managed_state_file(
    managed_root: &Path,
    version: &str,
    sha256: &str,
) -> Result<(), CliUpdaterError> {
    let state_path = managed_cli_state_path(managed_root);
    if let Ok(meta) = fs::symlink_metadata(&state_path) {
        if meta.is_dir() || meta.file_type().is_symlink() {
            return Err(CliUpdaterError::new(
                "state_write_failed",
                format!(
                    "Refusing to overwrite non-regular managed CLI state path: {}",
                    state_path.display()
                ),
            ));
        }
    }
    let serialized = serialize_managed_state_json(version, sha256)?;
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

fn restore_file_bytes_best_effort(path: &Path, previous: &Option<Vec<u8>>) {
    if let Some(bytes) = previous {
        let _ = fs::write(path, bytes);
    } else {
        let _ = fs::remove_file(path);
    }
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

#[derive(Debug, Clone, PartialEq, Eq)]
struct PreDownloadSlotSnapshot {
    link_path: PathBuf,
    scope: CliInstallScope,
    raw_target: PathBuf,
    canonical_target: PathBuf,
    lstat_dev: u64,
    lstat_ino: u64,
    initial_status_kind: CliStatusKind,
    already_points_to_managed_current: bool,
    managed_current_raw_target: Option<PathBuf>,
    #[allow(dead_code)]
    receipt_snapshot: Option<CliInstallReceipt>,
}

fn capture_pre_download_snapshot(
    active_link: &Path,
    scope: CliInstallScope,
    initial_status_kind: CliStatusKind,
    scoped_managed_root: &Path,
    receipt_snapshot: Option<CliInstallReceipt>,
) -> Result<PreDownloadSlotSnapshot, CliUpdaterError> {
    let meta = fs::symlink_metadata(active_link).map_err(|err| {
        CliUpdaterError::new(
            "slot_changed",
            format!(
                "Failed to inspect active CLI link {} before download: {err}",
                active_link.display()
            ),
        )
    })?;
    if !meta.file_type().is_symlink() {
        return Err(CliUpdaterError::new(
            "third_party_cli",
            format!(
                "Refusing to modify non-symlink CLI entry at {}.",
                active_link.display()
            ),
        ));
    }
    #[cfg(unix)]
    let (lstat_dev, lstat_ino) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    #[cfg(not(unix))]
    let (lstat_dev, lstat_ino) = (0u64, 0u64);

    let raw_target = fs::read_link(active_link).map_err(|err| {
        CliUpdaterError::new(
            "slot_changed",
            format!(
                "Failed to read symlink target for {} before download: {err}",
                active_link.display()
            ),
        )
    })?;
    let canonical_target = fs::canonicalize(active_link).map_err(|err| {
        CliUpdaterError::new(
            "broken_symlink",
            format!(
                "Active CLI link {} could not be resolved before download: {err}",
                active_link.display()
            ),
        )
    })?;

    let scoped_current = managed_cli_current_link(scoped_managed_root);
    let already_points_to_managed_current = raw_target == scoped_current;
    let managed_current_raw_target = if already_points_to_managed_current {
        Some(fs::read_link(&scoped_current).map_err(|err| {
            CliUpdaterError::new(
                "broken_symlink",
                format!(
                    "Managed CLI pointer {} could not be read before download: {err}",
                    scoped_current.display()
                ),
            )
        })?)
    } else {
        None
    };

    Ok(PreDownloadSlotSnapshot {
        link_path: active_link.to_path_buf(),
        scope,
        raw_target,
        canonical_target,
        lstat_dev,
        lstat_ino,
        initial_status_kind,
        already_points_to_managed_current,
        managed_current_raw_target,
        receipt_snapshot,
    })
}

fn verify_slot_matches_snapshot(
    snapshot: &PreDownloadSlotSnapshot,
    scoped_managed_root: &Path,
    expected_sidecar_canonical: Option<&Path>,
) -> Result<(), CliUpdaterError> {
    let meta = fs::symlink_metadata(&snapshot.link_path).map_err(|_| {
        CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to modify {} because it disappeared or changed during the update.",
                snapshot.link_path.display()
            ),
        )
    })?;
    if !meta.file_type().is_symlink() {
        return Err(CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because it was replaced by a non-symlink during the update.",
                snapshot.link_path.display()
            ),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != snapshot.lstat_dev || meta.ino() != snapshot.lstat_ino {
            return Err(CliUpdaterError::new(
                "slot_changed",
                format!(
                    "Refusing to overwrite {} because another process replaced the CLI link during the update.",
                    snapshot.link_path.display()
                ),
            ));
        }
    }
    let current_raw = fs::read_link(&snapshot.link_path).map_err(|_| {
        CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because its symlink target could not be verified.",
                snapshot.link_path.display()
            ),
        )
    })?;
    if current_raw != snapshot.raw_target {
        return Err(CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because its target changed during the update.",
                snapshot.link_path.display()
            ),
        ));
    }
    let current_canon = fs::canonicalize(&snapshot.link_path).map_err(|_| {
        CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because its resolved target changed during the update.",
                snapshot.link_path.display()
            ),
        )
    })?;
    if current_canon != snapshot.canonical_target {
        return Err(CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because its resolved target changed during the update.",
                snapshot.link_path.display()
            ),
        ));
    }
    if snapshot.initial_status_kind == CliStatusKind::InstalledBundled {
        if expected_sidecar_canonical != Some(current_canon.as_path()) {
            return Err(CliUpdaterError::new(
                "slot_changed",
                format!(
                    "Refusing to overwrite {} because it no longer resolves to the bundled Alibai sidecar.",
                    snapshot.link_path.display()
                ),
            ));
        }
    }
    if snapshot.already_points_to_managed_current {
        let scoped_current = managed_cli_current_link(scoped_managed_root);
        let current_ptr_raw = fs::read_link(&scoped_current).ok();
        if current_ptr_raw.as_deref() != snapshot.managed_current_raw_target.as_deref() {
            return Err(CliUpdaterError::new(
                "slot_changed",
                format!(
                    "Refusing to activate update because {} changed during the update.",
                    scoped_current.display()
                ),
            ));
        }
    }
    Ok(())
}

#[derive(Clone)]
pub struct StandaloneInstallContext<'a> {
    pub target_link: &'a Path,
    pub sidecar_bin: Option<&'a Path>,
    pub path_dirs: &'a [PathBuf],
    pub extra_dirs: &'a [PathBuf],
    pub home: Option<&'a Path>,
    pub user_managed_root: &'a Path,
    pub global_managed_root: &'a Path,
    pub global_ownership_policy: GlobalRootOwnershipPolicy,
    pub receipt: Option<&'a CliInstallReceipt>,
    pub global_receipt: Option<&'a CliInstallReceipt>,
    pub current_app_version: &'a str,
    pub host_macos_version: Option<&'a str>,
    pub is_admin_user: bool,
    pub elevate: bool,
    pub allow_elevated_override_for_qa: bool,
    pub verification_mode: BinaryVerificationMode,
    pub save_receipt_to_config: bool,
    pub receipt_path_override: Option<&'a Path>,
}

/// Core end-to-end standalone CLI update installer with:
/// - Strict scope isolation:
///   - User scope (`~/.local/bin/alibai`): user-owned `~/Library/Application Support/dev.alibai.desktop/cli` (0700), zero admin elevation
///   - Global scope (`/usr/local/bin/alibai`): root-owned `/Library/Application Support/dev.alibai.desktop/cli` (0755 root:wheel), hardened elevated update with in-root SHA-256 + slot + ancestor verification on EVERY update (NEVER points global symlink to user-writable path!)
/// - Pre-download slot snapshot + pre-publish re-check (aborts & preserves third-party CLI on slot race)
/// - Manifest + artifact cryptographic signature & SHA-256 verification
/// - Fail-closed TeamIdentifier & `minMacosVersion` checks + exact stable `MAJOR.MINOR.PATCH` version policy
/// - Atomic metadata-first ordering & safe rollback so no failure/interruption leaves dangling symlinks.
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
    let initial_status = inspect_cli_status_with_roots(
        ctx.target_link,
        ctx.sidecar_bin,
        ctx.path_dirs,
        ctx.extra_dirs,
        ctx.home,
        Some(ctx.user_managed_root),
        Some(ctx.global_managed_root),
        &ctx.global_ownership_policy,
        ctx.receipt,
        ctx.global_receipt,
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
    let scope = initial_status.cli_scope.unwrap_or_else(|| {
        classify_cli_link_scope(&active_link, ctx.home, Some(ctx.global_managed_root))
    });
    let scoped_managed_root = match scope {
        CliInstallScope::User => ctx.user_managed_root,
        CliInstallScope::Global => ctx.global_managed_root,
    };
    let scoped_receipt = match scope {
        CliInstallScope::User => ctx.receipt.cloned(),
        CliInstallScope::Global => ctx.global_receipt.or(ctx.receipt).cloned(),
    };

    // Capture full pre-download snapshot BEFORE any network call or download!
    let snapshot = capture_pre_download_snapshot(
        &active_link,
        scope,
        initial_status.status,
        scoped_managed_root,
        scoped_receipt,
    )?;

    // Global-scope pre-flight guarantees BEFORE downloading:
    // - Never point global `/usr/local/bin/alibai` at user-writable Application Support
    // - Guarantee root-owned non-group/world-writable global managed location & ancestors
    // - Require administrator elevation on EVERY global standalone update
    if scope == CliInstallScope::Global {
        validate_elevated_link_path_with_policy(&active_link, ctx.allow_elevated_override_for_qa)
            .map_err(|reason| {
                CliUpdaterError::new(
                    "unsafe_global_managed_dir",
                    format!(
                        "Cannot update global CLI safely: {reason}. Your existing global CLI was left unchanged."
                    ),
                )
            })?;
        let validated_global_root = validate_global_managed_root_path_with_policy(
            ctx.global_managed_root,
            ctx.allow_elevated_override_for_qa,
        )
        .map_err(|reason| {
            CliUpdaterError::new(
                "unsafe_global_managed_dir",
                format!(
                    "Cannot guarantee a safe root-owned global CLI directory: {reason}. Your existing global CLI was left unchanged."
                ),
            )
        })?;
        verify_global_managed_root_safe(&validated_global_root, &ctx.global_ownership_policy)
            .map_err(|reason| {
                CliUpdaterError::new(
                    "unsafe_global_managed_dir",
                    format!(
                        "Refusing global CLI update because the root-owned managed directory is unsafe: {reason} Your existing global CLI was left unchanged."
                    ),
                )
            })?;

        if !ctx.is_admin_user {
            return Err(CliUpdaterError {
                code: "permission_denied",
                message: "This macOS account does not have administrator privileges to update the global root-owned CLI. Your existing global CLI was left unchanged.".to_owned(),
                manual_command: None,
                auth_canceled: false,
                permission_denied: true,
            });
        }
        if !ctx.elevate {
            return Err(CliUpdaterError {
                code: "permission_denied",
                message: format!(
                    "Administrator permission is required to update the global CLI at {} inside the root-owned managed directory. Your existing global CLI was left unchanged.",
                    active_link.display()
                ),
                manual_command: None,
                auth_canceled: false,
                permission_denied: true,
            });
        }
    }

    // 2. Fetch or re-verify manifest + strict version policy + fail-closed compatibility.
    let (manifest, artifact) = match prechecked {
        Some(pending) => {
            parse_strict_stable_version(&pending.manifest.version).map_err(|_| {
                CliUpdaterError::new(
                    "invalid_manifest",
                    format!(
                        "Invalid version '{}' in CLI manifest (expected strict stable MAJOR.MINOR.PATCH).",
                        pending.manifest.version
                    ),
                )
            })?;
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

    let parsed_ver = parse_strict_stable_version(&manifest.version).map_err(|_| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!(
                "Invalid CLI version '{}' (expected strict stable MAJOR.MINOR.PATCH).",
                manifest.version
            ),
        )
    })?;
    let version_dir_name = parsed_ver.to_string();

    // 3. Prepare private user-space staging guard (ALWAYS user-private 0700; auto-cleaned on drop).
    ensure_private_real_dir(ctx.user_managed_root)?;
    let staging_root = managed_cli_staging_dir(ctx.user_managed_root);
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

    // 6. Safely extract into staging directory & verify Mach-O/codesign/TeamID + exact `--version`.
    let extracted_dir = staging.path().join("extracted");
    let staged_bin = extract_verified_archive(&archive_bytes, &extracted_dir)?;
    verify_staged_binary(&staged_bin, &version_dir_name, &ctx.verification_mode)?;

    // 7. Pre-publish re-check #1: verify external slot STILL matches pre-download snapshot!
    //    If another process or third-party CLI raced into the slot mid-download, abort immediately!
    let expected_sidecar_canon = initial_status.bundled_path.as_deref().map(Path::new);
    verify_slot_matches_snapshot(&snapshot, scoped_managed_root, expected_sidecar_canon)?;

    on_phase(
        CliUpdaterPhase::Installing,
        archive_bytes.len() as u64,
        Some(archive_bytes.len() as u64),
    );

    // 8A. Global scope: install into root-owned global managed directory via hardened elevated script!
    if scope == CliInstallScope::Global {
        let validated_global_root = validate_global_managed_root_path_with_policy(
            ctx.global_managed_root,
            ctx.allow_elevated_override_for_qa,
        )
        .map_err(|reason| {
            CliUpdaterError::new(
                "unsafe_global_managed_dir",
                format!(
                    "Cannot guarantee a safe root-owned global CLI directory: {reason}. Your existing global CLI was left unchanged."
                ),
            )
        })?;
        verify_global_managed_root_safe(&validated_global_root, &ctx.global_ownership_policy)
            .map_err(|reason| {
                CliUpdaterError::new(
                    "unsafe_global_managed_dir",
                    format!(
                        "Refusing global CLI update because the root-owned managed directory is unsafe: {reason} Your existing global CLI was left unchanged."
                    ),
                )
            })?;

        // Write verified raw tarball to user-private staging file; root script copies it into a
        // root-owned 0700 dir and RE-VERIFIES its SHA-256 BEFORE extracting (zero TOCTOU!).
        let staged_archive_path = staging.path().join("verified-archive.tar.gz");
        fs::write(&staged_archive_path, &archive_bytes).map_err(|err| {
            CliUpdaterError::new(
                "staging_failed",
                format!("Failed to write staged CLI archive: {err}"),
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&staged_archive_path, fs::Permissions::from_mode(0o600));
        }

        let state_json = serialize_managed_state_json(&version_dir_name, &actual_sha256)?;
        let global_current = managed_cli_current_link(&validated_global_root);
        let global_receipt_payload = CliInstallReceipt {
            link_path: active_link.display().to_string(),
            target_path: global_current.display().to_string(),
        };
        let receipt_json = serde_json::to_string_pretty(&global_receipt_payload).map_err(|err| {
            CliUpdaterError::new(
                "receipt_write_failed",
                format!("Failed to serialize global CLI receipt: {err}"),
            )
        })?;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let unique_suffix = format!("{}-{nanos}", std::process::id());
        let shell_cmd = build_elevated_global_cli_update_shell_command(
            &ElevatedGlobalCliUpdateRequest {
                active_link: &active_link,
                expected_link_raw_target: &snapshot.raw_target,
                already_points_to_managed_current: snapshot.already_points_to_managed_current,
                expected_current_raw_target: snapshot.managed_current_raw_target.as_deref(),
                global_managed_root: &validated_global_root,
                staged_archive_path: &staged_archive_path,
                expected_archive_sha256: &actual_sha256,
                version_dir_name: &version_dir_name,
                state_json_content: &state_json,
                receipt_json_content: &receipt_json,
                unique_suffix: &unique_suffix,
                allow_override_for_qa: ctx.allow_elevated_override_for_qa,
                ownership_policy: &ctx.global_ownership_policy,
            },
        )
        .map_err(|reason| {
            CliUpdaterError::new(
                "unsafe_global_managed_dir",
                format!(
                    "Could not prepare safe elevated global CLI update: {reason}. Your existing global CLI was left unchanged."
                ),
            )
        })?;

        match run_elevated(&shell_cmd) {
            ElevatedExecResult::Canceled => {
                return Err(CliUpdaterError {
                    code: "auth_canceled",
                    message: "Administrator authorization was canceled. Your existing global CLI was left unchanged.".to_owned(),
                    manual_command: None,
                    auth_canceled: true,
                    permission_denied: false,
                });
            }
            ElevatedExecResult::Failed(reason) => {
                let lower = reason.to_ascii_lowercase();
                let code = if lower.contains("changed before") || lower.contains("changed during") {
                    "slot_changed"
                } else if lower.contains("sha-256 mismatch") {
                    "checksum_mismatch"
                } else if lower.contains("unsafe global") || lower.contains("not a real directory") {
                    "unsafe_global_managed_dir"
                } else if lower.contains("metadata") {
                    "state_write_failed"
                } else {
                    "install_failed"
                };
                return Err(CliUpdaterError {
                    code,
                    message: format!(
                        "{reason} Your existing global CLI was left unchanged."
                    ),
                    manual_command: None,
                    auth_canceled: false,
                    permission_denied: false,
                });
            }
            ElevatedExecResult::Succeeded => {}
        }

        // Verify the newly installed global standalone CLI strictly on disk!
        let validated = validate_global_managed_cli(
            Some(&validated_global_root),
            &ctx.global_ownership_policy,
            true,
        )
        .ok_or_else(|| {
            CliUpdaterError::new(
                "verification_failed",
                format!(
                    "Elevated update completed, but root-owned global CLI at {} failed post-install ownership/integrity verification.",
                    validated_global_root.display()
                ),
            )
        })?;
        let final_bin_canon = fs::canonicalize(
            managed_cli_versions_dir(&validated_global_root)
                .join(&version_dir_name)
                .join("bin")
                .join("alibai"),
        )
        .map_err(|err| {
            CliUpdaterError::new(
                "verification_failed",
                format!("Failed to canonicalize activated global CLI binary: {err}"),
            )
        })?;
        if validated.canonical_bin != final_bin_canon
            || !points_to_canonical_target(&active_link, &final_bin_canon)
        {
            return Err(CliUpdaterError::new(
                "verification_failed",
                format!(
                    "Activated global CLI at {} did not resolve to the newly installed root-owned binary.",
                    active_link.display()
                ),
            ));
        }

        let refreshed_global_receipt = load_global_cli_install_receipt(&validated_global_root);
        let refreshed_status = inspect_cli_status_with_roots(
            ctx.target_link,
            ctx.sidecar_bin,
            ctx.path_dirs,
            ctx.extra_dirs,
            ctx.home,
            Some(ctx.user_managed_root),
            Some(&validated_global_root),
            &ctx.global_ownership_policy,
            ctx.receipt,
            refreshed_global_receipt
                .as_ref()
                .or(Some(&global_receipt_payload)),
            ctx.is_admin_user,
            true,
        );
        return Ok((version_dir_name, refreshed_status));
    }

    // 8B. User scope (`~/.local/bin/alibai` or writable user link): zero admin elevation!
    let versions_dir = managed_cli_versions_dir(ctx.user_managed_root);
    ensure_private_real_dir(&versions_dir)?;
    let managed_current = managed_cli_current_link(ctx.user_managed_root);
    let final_version_dir = versions_dir.join(&version_dir_name);
    let final_bin = final_version_dir.join("bin").join("alibai");

    let prev_current_target = fs::read_link(&managed_current).ok();
    let state_path = managed_cli_state_path(ctx.user_managed_root);
    let prev_state_bytes = fs::read(&state_path).ok();

    let effective_receipt_path: Option<PathBuf> = ctx
        .receipt_path_override
        .map(Path::to_path_buf)
        .or_else(|| {
            if ctx.save_receipt_to_config {
                cli_install_receipt_path()
            } else {
                None
            }
        });
    let prev_receipt_bytes = effective_receipt_path
        .as_deref()
        .and_then(|p| fs::read(p).ok());

    // Clear any inactive stale directory with the same version name.
    if final_version_dir.exists() {
        let same_as_active = fs::canonicalize(&final_bin)
            .ok()
            .is_some_and(|b| b == snapshot.canonical_target);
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

    // Helper to restore metadata & `managed_current` + clean up `final_version_dir`.
    // SAFETY INVARIANT: only call when `active_link` does NOT rely on the new `final_version_dir`!
    let rollback_user_unpublished = |restore_current: bool| {
        if restore_current {
            if let Some(ref prev) = prev_current_target {
                let _ = replace_symlink_atomic(prev, &managed_current);
            } else {
                let _ = fs::remove_file(&managed_current);
            }
        }
        restore_file_bytes_best_effort(&state_path, &prev_state_bytes);
        if let Some(ref rpath) = effective_receipt_path {
            restore_file_bytes_best_effort(rpath, &prev_receipt_bytes);
        }
        let _ = fs::remove_dir_all(&final_version_dir);
    };

    if !snapshot.already_points_to_managed_current {
        // Initial user-scope transition (bundled -> standalone):
        // Step U1: point `managed_current` -> `final_bin` (`active_link` STILL points to bundled sidecar!)
        if let Err(err) = replace_symlink_atomic(&final_bin, &managed_current) {
            rollback_user_unpublished(true);
            return Err(CliUpdaterError::new(
                "install_failed",
                format!(
                    "Failed to update managed CLI pointer {}: {err}",
                    managed_current.display()
                ),
            ));
        }

        // Step U2: write state.json & receipt BEFORE flipping `active_link`!
        // If either fails, `active_link` was NEVER touched and stays 100% working!
        if let Err(err) = write_managed_state_file(
            ctx.user_managed_root,
            &version_dir_name,
            &actual_sha256,
        ) {
            rollback_user_unpublished(true);
            return Err(err);
        }
        if let Some(ref rpath) = effective_receipt_path {
            if let Err(reason) = save_cli_install_receipt_to_path(rpath, &active_link, &managed_current) {
                rollback_user_unpublished(true);
                return Err(CliUpdaterError::new("receipt_write_failed", reason));
            }
        }

        // Step U3: Pre-publish re-check #2 right before flipping `active_link`!
        if let Err(err) =
            verify_slot_matches_snapshot(&snapshot, ctx.user_managed_root, expected_sidecar_canon)
        {
            rollback_user_unpublished(true);
            return Err(err);
        }

        // Step U4: Atomically flip `active_link` -> `managed_current`.
        if let Err(err) = replace_symlink_atomic(&managed_current, &active_link) {
            rollback_user_unpublished(true);
            return Err(CliUpdaterError::new(
                "install_failed",
                format!("Failed to link {}: {err}", active_link.display()),
            ));
        }
    } else {
        // Existing user-scope standalone upgrade (v1 -> v2):
        // Step S1: write state.json & receipt FIRST while `managed_current` STILL points to working v1!
        if let Err(err) = write_managed_state_file(
            ctx.user_managed_root,
            &version_dir_name,
            &actual_sha256,
        ) {
            rollback_user_unpublished(false);
            return Err(err);
        }
        if let Some(ref rpath) = effective_receipt_path {
            if let Err(reason) = save_cli_install_receipt_to_path(rpath, &active_link, &managed_current) {
                rollback_user_unpublished(false);
                return Err(CliUpdaterError::new("receipt_write_failed", reason));
            }
        }

        // Step S2: Pre-publish re-check #2 right before flipping `managed_current`!
        if let Err(err) =
            verify_slot_matches_snapshot(&snapshot, ctx.user_managed_root, expected_sidecar_canon)
        {
            rollback_user_unpublished(false);
            return Err(err);
        }

        // Step S3: Atomically flip `managed_current` -> `final_bin` (`versions/v1` still intact!).
        if let Err(err) = replace_symlink_atomic(&final_bin, &managed_current) {
            rollback_user_unpublished(false);
            return Err(CliUpdaterError::new(
                "install_failed",
                format!(
                    "Failed to update managed CLI pointer {}: {err}",
                    managed_current.display()
                ),
            ));
        }
    }

    // 9. Post-swap verification on the live active link BEFORE pruning old versions.
    //    NEVER blindly overwrite `active_link` if a third-party binary raced in, and NEVER
    //    delete `managed_current` or `final_version_dir` while `active_link` points to it!
    let final_bin_canon = fs::canonicalize(&final_bin).map_err(|err| {
        CliUpdaterError::new(
            "verification_failed",
            format!("Failed to canonicalize activated CLI binary: {err}"),
        )
    })?;
    if !points_to_canonical_target(&active_link, &final_bin_canon) {
        // Only revert `active_link` if it still points to our `managed_current` (never clobber third-party!).
        if !snapshot.already_points_to_managed_current {
            if fs::read_link(&active_link).ok().as_deref() == Some(managed_current.as_path())
                && replace_symlink_atomic(&snapshot.raw_target, &active_link).is_ok()
                && points_to_canonical_target(&active_link, &snapshot.canonical_target)
            {
                rollback_user_unpublished(true);
            }
        } else if let Some(ref prev) = prev_current_target {
            let _ = replace_symlink_atomic(prev, &managed_current);
            restore_file_bytes_best_effort(&state_path, &prev_state_bytes);
            if let Some(ref rpath) = effective_receipt_path {
                restore_file_bytes_best_effort(rpath, &prev_receipt_bytes);
            }
            let _ = fs::remove_dir_all(&final_version_dir);
        }
        return Err(CliUpdaterError::new(
            "verification_failed",
            format!(
                "Activated CLI at {} did not resolve to the newly installed binary.",
                active_link.display()
            ),
        ));
    }

    prune_unused_versions(&versions_dir, &version_dir_name);

    let updated_receipt = CliInstallReceipt {
        link_path: active_link.display().to_string(),
        target_path: managed_current.display().to_string(),
    };
    let refreshed_status = inspect_cli_status_with_roots(
        ctx.target_link,
        ctx.sidecar_bin,
        ctx.path_dirs,
        ctx.extra_dirs,
        ctx.home,
        Some(ctx.user_managed_root),
        Some(ctx.global_managed_root),
        &ctx.global_ownership_policy,
        Some(&updated_receipt),
        ctx.global_receipt,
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
    let user_managed_root = managed_cli_root_dir();
    let global_managed_root = global_managed_cli_root_dir();
    let receipt = load_cli_install_receipt();
    let global_receipt = load_global_cli_install_receipt(&global_managed_root);
    let global_policy = GlobalRootOwnershipPolicy::strict_root();
    inspect_cli_status_with_roots(
        &target_link,
        sidecar.as_deref(),
        &path_dirs,
        &extra_dirs,
        home.as_deref(),
        user_managed_root.as_deref(),
        Some(global_managed_root.as_path()),
        &global_policy,
        receipt.as_ref(),
        global_receipt.as_ref(),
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
    let Some(user_managed_root) = managed_cli_root_dir() else {
        return Err("Could not determine app-managed CLI directory.".to_owned());
    };
    let global_managed_root = global_managed_cli_root_dir();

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
        let global_receipt = load_global_cli_install_receipt(&global_managed_root);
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
            user_managed_root: &user_managed_root,
            global_managed_root: &global_managed_root,
            global_ownership_policy: GlobalRootOwnershipPolicy::strict_root(),
            receipt: receipt.as_ref(),
            global_receipt: global_receipt.as_ref(),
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
            receipt_path_override: None,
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
            run_elevated_macos_cli_update,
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
                        s.error = Some(err.message);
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
    use crate::cli_install::{
        install_cli_with_roots_and_runner, managed_cli_receipt_path, probe_cli_version,
        uninstall_cli_with_managed_root, uninstall_cli_with_roots_and_runner,
        CliActionOutcomeKind, CliInstallOptions,
    };
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::thread;

    #[cfg(unix)]
    fn current_test_uid() -> u32 {
        use std::os::unix::fs::MetadataExt;
        let dir = make_temp_dir("uid-probe");
        let uid = fs::metadata(&dir).unwrap().uid();
        let _ = fs::remove_dir_all(&dir);
        uid
    }

    #[cfg(unix)]
    fn make_private_tmp_sandbox(prefix: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = if cfg!(target_os = "macos") {
            PathBuf::from("/private/tmp")
        } else {
            std::env::temp_dir()
        };
        let dir = base.join(format!(
            "alibai-cli-upd-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        dir
    }

    fn start_dynamic_mock_server<F>(make_routes: F) -> MockHttpServer
    where
        F: FnOnce(&str) -> BTreeMap<String, (u16, Vec<u8>)>,
    {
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
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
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
    }

    fn start_version_mock_server(kp: &TestMinisignKeypair, version: &str) -> MockHttpServer {
        let ver = version.to_owned();
        start_dynamic_mock_server(|base| {
            let (m, s, a) = build_signed_feed_routes(
                kp,
                base,
                &ver,
                "0.2.1",
                build_test_cli_tar_gz(&ver),
                None,
            );
            let mut r = BTreeMap::new();
            r.insert("/cli-latest.json".to_owned(), (200, m));
            r.insert("/cli-latest.json.sig".to_owned(), (200, s.into_bytes()));
            r.insert(
                format!("/alibai-cli-{ver}-darwin-universal.tar.gz"),
                (200, a),
            );
            r
        })
    }

    fn make_test_feed(server: &MockHttpServer, kp: &TestMinisignKeypair) -> CliFeedConfig {
        CliFeedConfig {
            manifest_url: format!("{}/cli-latest.json", server.base_url),
            manifest_sig_url: format!("{}/cli-latest.json.sig", server.base_url),
            pubkey: kp.tauri_pubkey_b64.clone(),
            allow_test_override: true,
            allow_adhoc_codesign: true,
        }
    }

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

    // =========================================================================
    // Suite 1: User-Scope Standalone CLI Tests (zero admin elevation)
    // =========================================================================

    #[cfg(unix)]
    #[test]
    fn user_scope_bundled_to_standalone_to_newer_standalone_needs_no_elevation_and_cleans_up() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("user-scope-lifecycle");
            let sidecar = create_fake_binary(
                &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();

            let user_managed_root = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let unused_global_root = root.join("unused-global-cli");
            let receipt_file = home_dir.join(".config/alibai/cli-install-receipt.json");

            let kp = TestMinisignKeypair::generate();
            let server_v11 = start_version_mock_server(&kp, "0.11.0");
            let feed_v11 = make_test_feed(&server_v11, &kp);

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed_root,
                global_managed_root: &unused_global_root,
                global_ownership_policy: GlobalRootOwnershipPolicy::strict_root(),
                receipt: None,
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: false, // non-admin user!
                elevate: false,
                allow_elevated_override_for_qa: false,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: Some(&receipt_file),
            };

            // Step A: Bundled 0.10.0 -> User Standalone 0.11.0 (zero elevation, non-admin account!)
            let (installed_ver, status_v11) = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("user-scope update must NEVER request elevation"),
            )
            .await
            .expect("user-scope bundled -> standalone update should succeed");

            assert_eq!(installed_ver, "0.11.0");
            assert_eq!(status_v11.status, CliStatusKind::InstalledStandalone);
            assert_eq!(status_v11.cli_source, Some(CliSourceKind::Standalone));
            assert_eq!(status_v11.cli_scope, Some(CliInstallScope::User));
            assert!(!status_v11.requires_admin);
            assert_eq!(status_v11.active_version.as_deref(), Some("0.11.0"));
            assert_eq!(status_v11.bundled_version.as_deref(), Some("0.10.0"));
            assert_eq!(
                fs::read_link(&active_link).unwrap(),
                managed_cli_current_link(&user_managed_root)
            );
            assert_eq!(
                fs::metadata(&user_managed_root).unwrap().permissions().mode() & 0o777,
                0o700,
                "user managed root must be private 0700"
            );
            assert!(!unused_global_root.exists(), "global dir must not be touched by user update");
            assert!(receipt_file.is_file(), "user receipt must be written");
            assert_eq!(probe_cli_version(&sidecar).as_deref(), Some("0.10.0"));
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));

            // Step B: User Standalone 0.11.0 -> User Standalone 0.12.0 (zero elevation!)
            let server_v12 = start_version_mock_server(&kp, "0.12.0");
            let feed_v12 = make_test_feed(&server_v12, &kp);
            let (ver12, status_v12) = perform_standalone_cli_install(
                &ctx,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("subsequent user-scope update must NEVER request elevation"),
            )
            .await
            .expect("user-scope standalone -> newer standalone should succeed");

            assert_eq!(ver12, "0.12.0");
            assert_eq!(status_v12.status, CliStatusKind::InstalledStandalone);
            assert_eq!(status_v12.cli_scope, Some(CliInstallScope::User));
            assert_eq!(status_v12.active_version.as_deref(), Some("0.12.0"));
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.12.0"));
            assert!(!managed_cli_versions_dir(&user_managed_root).join("0.11.0").exists());
            assert!(managed_cli_versions_dir(&user_managed_root).join("0.12.0").exists());

            // Step C: Cleanup / uninstall removes active_link + user_managed_root, preserves sidecar!
            let cleanup = uninstall_cli_with_managed_root(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&user_managed_root),
                None,
                true,
            );
            assert!(!cleanup.already_absent);
            assert!(cleanup.failed.is_empty());
            assert!(cleanup.skipped.is_empty());
            assert!(fs::symlink_metadata(&active_link).is_err());
            assert!(!user_managed_root.exists());
            assert!(sidecar.exists(), "bundled sidecar must NEVER be deleted by cleanup");
            assert_eq!(cleanup.status.status, CliStatusKind::NotInstalled);

            let _ = fs::remove_dir_all(&root);
        });
    }

    // =========================================================================
    // Suite 2: Global-Scope Tests (mocked root/elevation runner + isolated sandbox)
    // =========================================================================

    #[cfg(unix)]
    #[test]
    fn global_scope_targets_root_owned_managed_dir_verifies_in_root_digest_and_requires_elevation_each_update() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            let sandbox = make_private_tmp_sandbox("global-happy");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let global_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            let active_link = global_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();

            let home_dir = sandbox.join("home");
            let user_managed_root =
                home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed_root = sandbox.join("global-root/dev.alibai.desktop/cli");
            fs::create_dir_all(global_managed_root.parent().unwrap()).unwrap();
            fs::set_permissions(
                sandbox.join("global-root"),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            fs::set_permissions(
                global_managed_root.parent().unwrap(),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();

            // Simulate root-owned read-only global /usr/local/bin
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o555)).unwrap();

            let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let kp = TestMinisignKeypair::generate();
            let server_v11 = start_version_mock_server(&kp, "0.11.0");
            let feed_v11 = make_test_feed(&server_v11, &kp);

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&global_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed_root,
                global_managed_root: &global_managed_root,
                global_ownership_policy: policy.clone(),
                receipt: None,
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: true,
                elevate: true,
                allow_elevated_override_for_qa: true,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
            };

            let elevated_calls = Arc::new(AtomicUsize::new(0));
            let captured_script_1 = Arc::new(Mutex::new(String::new()));
            let gb1 = global_bin.clone();
            let calls1 = Arc::clone(&elevated_calls);
            let script1 = Arc::clone(&captured_script_1);

            // 1. Initial transition: bundled 0.10.0 -> global root-owned standalone 0.11.0
            let (ver11, status11) = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    calls1.fetch_add(1, Ordering::SeqCst);
                    *script1.lock().unwrap() = shell_cmd.to_owned();
                    fs::set_permissions(&gb1, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb1, fs::Permissions::from_mode(0o555)).unwrap();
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
            .expect("global bundled -> standalone update should succeed");

            assert_eq!(ver11, "0.11.0");
            assert_eq!(elevated_calls.load(Ordering::SeqCst), 1);
            assert_eq!(status11.status, CliStatusKind::InstalledStandalone);
            assert_eq!(status11.cli_scope, Some(CliInstallScope::Global));
            assert!(status11.requires_admin, "global standalone CLI must always report requires_admin=true");
            assert_eq!(status11.active_version.as_deref(), Some("0.11.0"));

            // Global symlink MUST point to global_managed_root/current, NEVER user_managed_root!
            let link_raw = fs::read_link(&active_link).unwrap();
            assert_eq!(link_raw, managed_cli_current_link(&global_managed_root));
            assert!(!link_raw.starts_with(&user_managed_root));
            assert!(!managed_cli_current_link(&user_managed_root).exists());
            assert!(!managed_cli_versions_dir(&user_managed_root).exists());
            assert!(managed_cli_state_path(&global_managed_root).is_file());
            assert!(managed_cli_receipt_path(&global_managed_root).is_file());
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));
            // Verify elevated script contains both in-root SHA-256 verification and readlink pre-flight check!
            let s1 = captured_script_1.lock().unwrap().clone();
            assert!(s1.contains("Archive SHA-256 mismatch inside elevated installer"));
            assert!(s1.contains("/usr/bin/readlink"));
            assert_eq!(
                fs::metadata(&global_managed_root).unwrap().permissions().mode() & 0o777,
                0o755
            );
            assert_eq!(
                fs::metadata(global_managed_root.join("versions/0.11.0/bin/alibai"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o755
            );

            // 2. Subsequent global update (0.11.0 -> 0.12.0) MUST STILL require elevation (NEVER user-writable!)
            let server_v12 = start_version_mock_server(&kp, "0.12.0");
            let feed_v12 = make_test_feed(&server_v12, &kp);
            let ctx_no_elevate = StandaloneInstallContext {
                elevate: false,
                ..ctx
            };
            let denied_without_elevate = perform_standalone_cli_install(
                &ctx_no_elevate,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("must fail fast before running elevation when elevate=false"),
            )
            .await
            .unwrap_err();
            assert_eq!(denied_without_elevate.code, "permission_denied");
            assert!(denied_without_elevate.permission_denied);
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));

            // Now approve elevation for 0.11.0 -> 0.12.0
            let ctx_v12 = StandaloneInstallContext {
                elevate: true,
                global_ownership_policy: policy.clone(),
                ..ctx_no_elevate
            };
            let gb2 = global_bin.clone();
            let calls2 = Arc::clone(&elevated_calls);
            let (ver12, status12) = perform_standalone_cli_install(
                &ctx_v12,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    calls2.fetch_add(1, Ordering::SeqCst);
                    fs::set_permissions(&gb2, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb2, fs::Permissions::from_mode(0o555)).unwrap();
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
            .expect("second global standalone update should succeed with elevation");

            assert_eq!(ver12, "0.12.0");
            assert_eq!(elevated_calls.load(Ordering::SeqCst), 2);
            assert_eq!(status12.status, CliStatusKind::InstalledStandalone);
            assert_eq!(status12.cli_scope, Some(CliInstallScope::Global));
            assert!(status12.requires_admin);
            assert_eq!(status12.active_version.as_deref(), Some("0.12.0"));
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.12.0"));
            assert!(!managed_cli_versions_dir(&global_managed_root).join("0.11.0").exists());
            assert!(managed_cli_versions_dir(&global_managed_root).join("0.12.0").exists());

            // 3. Global reinstall/repair resets global link back to bundled sidecar via elevation
            let gb3 = global_bin.clone();
            let global_rec = load_global_cli_install_receipt(&global_managed_root);
            let reinstalled = install_cli_with_roots_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed_root),
                Some(&global_managed_root),
                &policy,
                None,
                global_rec.as_ref(),
                true,
                CliInstallOptions {
                    replace_existing: true,
                    elevate: true,
                    ..Default::default()
                },
                true,
                move |shell_cmd| {
                    fs::set_permissions(&gb3, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb3, fs::Permissions::from_mode(0o555)).unwrap();
                    if out.status.success() {
                        ElevatedExecResult::Succeeded
                    } else {
                        ElevatedExecResult::Failed(
                            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                        )
                    }
                },
            );
            assert_eq!(reinstalled.outcome, CliActionOutcomeKind::Installed);
            assert_eq!(reinstalled.status.status, CliStatusKind::InstalledBundled);
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

            // 4. Global elevated uninstall cleans up global link AND global_managed_root while preserving bundled sidecar!
            let gb4 = global_bin.clone();
            let gmr4 = global_managed_root.clone();
            fs::set_permissions(&global_managed_root, fs::Permissions::from_mode(0o555)).unwrap();
            let cleaned = uninstall_cli_with_roots_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed_root),
                Some(&global_managed_root),
                &policy,
                None,
                global_rec.as_ref(),
                true,
                true,
                true,
                true,
                move |shell_cmd| {
                    fs::set_permissions(&gb4, fs::Permissions::from_mode(0o755)).unwrap();
                    let _ = fs::set_permissions(&gmr4, fs::Permissions::from_mode(0o755));
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb4, fs::Permissions::from_mode(0o555)).unwrap();
                    if out.status.success() {
                        ElevatedExecResult::Succeeded
                    } else {
                        ElevatedExecResult::Failed(
                            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                        )
                    }
                },
            );
            assert!(cleaned.failed.is_empty(), "global uninstall errors: {:?}", cleaned.failed);
            assert!(fs::symlink_metadata(&active_link).is_err());
            assert!(!global_managed_root.exists());
            assert!(sidecar.exists(), "bundled sidecar must stay untouched");

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        });
    }

    #[cfg(unix)]
    #[test]
    fn global_scope_elevation_denied_canceled_toctou_and_unsafe_paths_preserve_existing_cli() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            let sandbox = make_private_tmp_sandbox("global-guards");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let global_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            let active_link = global_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();

            let home_dir = sandbox.join("home");
            let user_managed_root =
                home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_parent = sandbox.join("global-root/dev.alibai.desktop");
            let global_managed_root = global_parent.join("cli");
            fs::create_dir_all(&global_parent).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(&global_parent, fs::Permissions::from_mode(0o755)).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o555)).unwrap();

            let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let kp = TestMinisignKeypair::generate();
            let server_v11 = start_version_mock_server(&kp, "0.11.0");
            let feed_v11 = make_test_feed(&server_v11, &kp);

            // Case 1: StrictRoot policy rejects non-root-owned directory (when running as non-root uid != 0)
            if uid != 0 {
                let err_uid = verify_global_managed_root_safe(
                    &global_managed_root,
                    &GlobalRootOwnershipPolicy::strict_root(),
                )
                .unwrap_err();
                assert!(err_uid.contains("expected root uid 0") || err_uid.contains("unsafe"));
            }

            // Case 2: Group-writable ancestor (0o775) is REJECTED before download, preserving existing CLI
            fs::set_permissions(&global_parent, fs::Permissions::from_mode(0o775)).unwrap();
            let ctx_writable_ancestor = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&global_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed_root,
                global_managed_root: &global_managed_root,
                global_ownership_policy: policy.clone(),
                receipt: None,
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: true,
                elevate: true,
                allow_elevated_override_for_qa: true,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
            };
            let err_writable = perform_standalone_cli_install(
                &ctx_writable_ancestor,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("unsafe writable global ancestor must abort before elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_writable.code, "unsafe_global_managed_dir");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            fs::set_permissions(&global_parent, fs::Permissions::from_mode(0o755)).unwrap();

            // Case 3: Symlinked global managed directory is REJECTED
            let symlink_global = sandbox.join("symlinked-global/cli");
            let real_target = sandbox.join("real-target");
            fs::create_dir_all(&real_target).unwrap();
            std::os::unix::fs::symlink(&real_target, sandbox.join("symlinked-global")).unwrap();
            let ctx_symlink = StandaloneInstallContext {
                global_managed_root: &symlink_global,
                global_ownership_policy: policy.clone(),
                ..ctx_writable_ancestor
            };
            let err_sym = perform_standalone_cli_install(
                &ctx_symlink,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("symlinked global ancestor must abort before elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_sym.code, "unsafe_global_managed_dir");

            // Case 4: Non-admin user receives clear permission_denied explanation, CLI untouched
            let ctx_non_admin = StandaloneInstallContext {
                global_managed_root: &global_managed_root,
                global_ownership_policy: policy.clone(),
                is_admin_user: false,
                ..ctx_symlink
            };
            let err_non_admin = perform_standalone_cli_install(
                &ctx_non_admin,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("non-admin account must not invoke elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_non_admin.code, "permission_denied");
            assert!(err_non_admin.message.contains("unchanged"));
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

            // Case 5: Elevation canceled returns auth_canceled with clear explanation, CLI untouched
            let ctx_valid = StandaloneInstallContext {
                is_admin_user: true,
                global_ownership_policy: policy.clone(),
                ..ctx_non_admin
            };
            let err_cancel = perform_standalone_cli_install(
                &ctx_valid,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| ElevatedExecResult::Canceled,
            )
            .await
            .unwrap_err();
            assert!(err_cancel.auth_canceled);
            assert_eq!(err_cancel.code, "auth_canceled");
            assert!(err_cancel.message.contains("unchanged"));
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            assert!(!global_managed_root.exists());

            // Case 6: In-root TOCTOU archive tamper (staged verified-archive.tar.gz modified before root runs)
            let gb_toctou = global_bin.clone();
            let umr_toctou = user_managed_root.clone();
            let err_toctou = perform_standalone_cli_install(
                &ctx_valid,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    // Locate staged verified-archive.tar.gz and tamper with 1 byte!
                    let staging_root = managed_cli_staging_dir(&umr_toctou);
                    for entry in fs::read_dir(&staging_root).unwrap().flatten() {
                        let arch = entry.path().join("verified-archive.tar.gz");
                        if arch.is_file() {
                            let mut bytes = fs::read(&arch).unwrap();
                            bytes[0] ^= 0xff;
                            fs::write(&arch, &bytes).unwrap();
                        }
                    }
                    fs::set_permissions(&gb_toctou, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb_toctou, fs::Permissions::from_mode(0o555)).unwrap();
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
            .unwrap_err();
            assert_eq!(err_toctou.code, "checksum_mismatch");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            assert!(!managed_cli_current_link(&global_managed_root).exists());

            // Case 7: Global link pointing to user-writable Application Support is NEVER accepted as trusted InstalledStandalone!
            let user_bin_fake = create_fake_binary(
                &user_managed_root.join("versions/0.11.0/bin/alibai"),
                "0.11.0",
            );
            let user_cur = managed_cli_current_link(&user_managed_root);
            std::os::unix::fs::symlink(&user_bin_fake, &user_cur).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755)).unwrap();
            replace_symlink_atomic(&user_cur, &active_link).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o555)).unwrap();
            let inspected = inspect_cli_status_with_roots(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed_root),
                Some(&global_managed_root),
                &policy,
                None,
                None,
                true,
                true,
            );
            assert_ne!(
                inspected.status,
                CliStatusKind::InstalledStandalone,
                "global symlink pointing at user-writable dir must NEVER be trusted as standalone"
            );

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        });
    }

    // =========================================================================
    // Suite 3: Slot Race & Atomic Failure / Metadata Safety Tests
    // =========================================================================

    #[cfg(unix)]
    #[test]
    fn slot_race_mid_download_and_during_auth_aborts_and_preserves_third_party_link() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            // --- Part A: User-scope initial transition (bundled -> standalone) mid-download slot race ---
            let root = make_temp_dir("slot-race-user");
            let sidecar = create_fake_binary(
                &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let third_party = create_fake_binary(&root.join("third-party/alibai"), "9.9.9");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            let user_managed_root = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let unused_global = root.join("unused-global");

            let kp = TestMinisignKeypair::generate();
            let server_v11 = start_version_mock_server(&kp, "0.11.0");
            let feed_v11 = make_test_feed(&server_v11, &kp);

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed_root,
                global_managed_root: &unused_global,
                global_ownership_policy: GlobalRootOwnershipPolicy::strict_root(),
                receipt: None,
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: false,
                elevate: false,
                allow_elevated_override_for_qa: false,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
            };

            let raced = Arc::new(AtomicBool::new(false));
            let raced_cb = Arc::clone(&raced);
            let active_cb = active_link.clone();
            let third_cb = third_party.clone();
            let err = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                move |phase, _, _| {
                    if phase == CliUpdaterPhase::Downloading
                        && !raced_cb.swap(true, Ordering::SeqCst)
                    {
                        // Simulate third-party tool replacing external slot mid-download!
                        replace_symlink_atomic(&third_cb, &active_cb).unwrap();
                    }
                },
                |_| panic!("must not elevate"),
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "slot_changed");
            assert_eq!(
                fs::canonicalize(&active_link).unwrap(),
                fs::canonicalize(&third_party).unwrap(),
                "third-party link must be preserved intact and NEVER overwritten or reverted"
            );
            assert!(!managed_cli_current_link(&user_managed_root).exists());
            assert_eq!(
                fs::read_dir(managed_cli_staging_dir(&user_managed_root))
                    .unwrap()
                    .count(),
                0,
                "staging must be cleaned up on slot race"
            );

            // --- Part B: User-scope existing standalone upgrade (0.11.0 -> 0.12.0) mid-download slot race ---
            replace_symlink_atomic(&sidecar, &active_link).unwrap();
            let (v11, _) = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("must not elevate"),
            )
            .await
            .unwrap();
            assert_eq!(v11, "0.11.0");

            let server_v12 = start_version_mock_server(&kp, "0.12.0");
            let feed_v12 = make_test_feed(&server_v12, &kp);
            let raced_v12 = Arc::new(AtomicBool::new(false));
            let raced_v12_cb = Arc::clone(&raced_v12);
            let active_v12_cb = active_link.clone();
            let third_v12_cb = third_party.clone();
            let err_v12 = perform_standalone_cli_install(
                &ctx,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                move |phase, _, _| {
                    if phase == CliUpdaterPhase::Downloading
                        && !raced_v12_cb.swap(true, Ordering::SeqCst)
                    {
                        replace_symlink_atomic(&third_v12_cb, &active_v12_cb).unwrap();
                    }
                },
                |_| panic!("must not elevate"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_v12.code, "slot_changed");
            assert_eq!(
                fs::canonicalize(&active_link).unwrap(),
                fs::canonicalize(&third_party).unwrap(),
                "third-party link racing during v1->v2 upgrade must stay intact"
            );
            assert_eq!(
                probe_cli_version(&managed_cli_current_link(&user_managed_root)).as_deref(),
                Some("0.11.0"),
                "managed current must stay on working 0.11.0"
            );

            // --- Part C: Global-scope slot race DURING admin auth dialog (caught INSIDE root script!) ---
            let sandbox = make_private_tmp_sandbox("slot-race-global");
            let uid = current_test_uid();
            let g_sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let g_third = create_fake_binary(&sandbox.join("third-party/alibai"), "8.8.8");
            let g_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&g_bin).unwrap();
            let g_link = g_bin.join("alibai");
            std::os::unix::fs::symlink(&g_sidecar, &g_link).unwrap();
            fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o555)).unwrap();
            let g_parent = sandbox.join("global-root/dev.alibai.desktop");
            let g_managed = g_parent.join("cli");
            fs::create_dir_all(&g_parent).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(&g_parent, fs::Permissions::from_mode(0o755)).unwrap();
            let g_user_managed = sandbox.join("home/Library/Application Support/dev.alibai.desktop/cli");
            let g_policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());

            let ctx_global = StandaloneInstallContext {
                target_link: &g_link,
                sidecar_bin: Some(&g_sidecar),
                path_dirs: std::slice::from_ref(&g_bin),
                extra_dirs: &[],
                home: Some(&sandbox.join("home")),
                user_managed_root: &g_user_managed,
                global_managed_root: &g_managed,
                global_ownership_policy: g_policy,
                receipt: None,
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: true,
                elevate: true,
                allow_elevated_override_for_qa: true,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
            };

            let gb_race = g_bin.clone();
            let gl_race = g_link.clone();
            let gt_race = g_third.clone();
            let err_g = perform_standalone_cli_install(
                &ctx_global,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    // Simulate third-party replacing global link while user types admin password!
                    fs::set_permissions(&gb_race, fs::Permissions::from_mode(0o755)).unwrap();
                    replace_symlink_atomic(&gt_race, &gl_race).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb_race, fs::Permissions::from_mode(0o555)).unwrap();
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
            .unwrap_err();
            assert_eq!(err_g.code, "slot_changed");
            assert_eq!(
                fs::canonicalize(&g_link).unwrap(),
                fs::canonicalize(&g_third).unwrap(),
                "global third-party link replaced during auth must stay intact"
            );
            assert!(!managed_cli_current_link(&g_managed).exists());

            let _ = fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
            let _ = fs::remove_dir_all(&root);
        });
    }

    #[cfg(unix)]
    #[test]
    fn metadata_and_receipt_write_errors_preserve_working_cli_without_dangling_links() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("metadata-errors");
            let sidecar = create_fake_binary(
                &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            let user_managed_root = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let unused_global = root.join("unused-global");
            let bad_receipt_dir = home_dir.join("bad-receipt-is-a-dir");
            fs::create_dir_all(&bad_receipt_dir).unwrap();
            let good_receipt_file = home_dir.join(".config/alibai/cli-install-receipt.json");

            let kp = TestMinisignKeypair::generate();
            let server_v11 = start_version_mock_server(&kp, "0.11.0");
            let feed_v11 = make_test_feed(&server_v11, &kp);
            let server_v12 = start_version_mock_server(&kp, "0.12.0");
            let feed_v12 = make_test_feed(&server_v12, &kp);

            // 1. Initial transition (bundled -> standalone): state.json write fails (pre-existing directory)
            fs::create_dir_all(managed_cli_state_path(&user_managed_root)).unwrap();
            let ctx_base = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed_root,
                global_managed_root: &unused_global,
                global_ownership_policy: GlobalRootOwnershipPolicy::strict_root(),
                receipt: None,
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: false,
                elevate: false,
                allow_elevated_override_for_qa: false,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: Some(&good_receipt_file),
            };
            let err_state_init = perform_standalone_cli_install(
                &ctx_base,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("no elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_state_init.code, "state_write_failed");
            assert_eq!(
                fs::canonicalize(&active_link).unwrap(),
                fs::canonicalize(&sidecar).unwrap(),
                "bundled link must remain intact & non-dangling"
            );
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            assert!(!managed_cli_current_link(&user_managed_root).exists());
            assert!(!managed_cli_versions_dir(&user_managed_root).join("0.11.0").exists());
            fs::remove_dir_all(managed_cli_state_path(&user_managed_root)).unwrap();

            // 2. Initial transition: receipt write fails (receipt path is a directory)
            let ctx_bad_receipt = StandaloneInstallContext {
                receipt_path_override: Some(&bad_receipt_dir),
                ..ctx_base.clone()
            };
            let err_rec_init = perform_standalone_cli_install(
                &ctx_bad_receipt,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("no elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_rec_init.code, "receipt_write_failed");
            assert_eq!(
                fs::canonicalize(&active_link).unwrap(),
                fs::canonicalize(&sidecar).unwrap()
            );
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            assert!(!managed_cli_current_link(&user_managed_root).exists());

            // Now succeed installing 0.11.0 so we can test v1 -> v2 metadata/receipt failures!
            let (v11, _) = perform_standalone_cli_install(
                &ctx_base,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("no elevation"),
            )
            .await
            .unwrap();
            assert_eq!(v11, "0.11.0");

            // 3. Existing standalone upgrade (0.11.0 -> 0.12.0): state.json write fails
            fs::remove_file(managed_cli_state_path(&user_managed_root)).unwrap();
            fs::create_dir_all(managed_cli_state_path(&user_managed_root)).unwrap();
            let err_state_upg = perform_standalone_cli_install(
                &ctx_base,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("no elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_state_upg.code, "state_write_failed");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));
            assert!(managed_cli_versions_dir(&user_managed_root).join("0.11.0").exists());
            assert!(!managed_cli_versions_dir(&user_managed_root).join("0.12.0").exists());
            fs::remove_dir_all(managed_cli_state_path(&user_managed_root)).unwrap();

            // 4. Existing standalone upgrade (0.11.0 -> 0.12.0): receipt write fails
            let err_rec_upg = perform_standalone_cli_install(
                &ctx_bad_receipt,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("no elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_rec_upg.code, "receipt_write_failed");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));
            assert!(managed_cli_versions_dir(&user_managed_root).join("0.11.0").exists());
            assert!(!managed_cli_versions_dir(&user_managed_root).join("0.12.0").exists());

            // 5. Global scope: state.json metadata failure inside root script leaves prior global CLI intact!
            let sandbox = make_private_tmp_sandbox("meta-err-global");
            let uid = current_test_uid();
            let g_sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let g_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&g_bin).unwrap();
            let g_link = g_bin.join("alibai");
            std::os::unix::fs::symlink(&g_sidecar, &g_link).unwrap();
            fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o555)).unwrap();
            let g_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
            fs::create_dir_all(managed_cli_state_path(&g_managed)).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(
                sandbox.join("global-root/dev.alibai.desktop"),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            fs::set_permissions(&g_managed, fs::Permissions::from_mode(0o755)).unwrap();
            let g_policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let ctx_g = StandaloneInstallContext {
                target_link: &g_link,
                sidecar_bin: Some(&g_sidecar),
                path_dirs: std::slice::from_ref(&g_bin),
                extra_dirs: &[],
                home: Some(&sandbox.join("home")),
                user_managed_root: &sandbox.join("home/Library/Application Support/dev.alibai.desktop/cli"),
                global_managed_root: &g_managed,
                global_ownership_policy: g_policy,
                receipt: None,
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: true,
                elevate: true,
                allow_elevated_override_for_qa: true,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
            };
            let gb_meta = g_bin.clone();
            let err_g_meta = perform_standalone_cli_install(
                &ctx_g,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    fs::set_permissions(&gb_meta, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb_meta, fs::Permissions::from_mode(0o555)).unwrap();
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
            .unwrap_err();
            assert_eq!(err_g_meta.code, "state_write_failed");
            assert_eq!(probe_cli_version(&g_link).as_deref(), Some("0.10.0"));
            assert!(!managed_cli_current_link(&g_managed).exists());
            assert!(!managed_cli_versions_dir(&g_managed).join("0.11.0").exists());

            let _ = fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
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
            let home_dir = root.join("home");
            let bin_dir = home_dir.join(".local/bin");
            fs::create_dir_all(&bin_dir).unwrap();
            let active_link = bin_dir.join("alibai");
            let user_managed_root = root.join("managed-cli");
            let unused_global = root.join("unused-global");

            let kp = TestMinisignKeypair::generate();
            let other_kp = TestMinisignKeypair::generate();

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
                user_managed_root: &user_managed_root,
                global_managed_root: &unused_global,
                global_ownership_policy: GlobalRootOwnershipPolicy::strict_root(),
                receipt: None,
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: false,
                elevate: false,
                allow_elevated_override_for_qa: false,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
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

            // Switch active_link to proven bundled sidecar for remaining failure checks
            fs::remove_file(&active_link).unwrap();
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();

            // Case 2: Invalid manifest signature (signed by wrong key)
            let wrong_sig_server = start_dynamic_mock_server(|base| {
                let (m, s, a) = build_signed_feed_routes(
                    &other_kp,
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
            });
            let err = perform_standalone_cli_install(
                &ctx,
                &make_test_feed(&wrong_sig_server, &kp),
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
            let compat_server = start_dynamic_mock_server(|base| {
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
            });
            let err = perform_standalone_cli_install(
                &ctx,
                &make_test_feed(&compat_server, &kp),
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
            let tampered_server = start_dynamic_mock_server(|base| {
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
                r.insert("/alibai-cli-0.11.0-darwin-universal.tar.gz".to_owned(), (200, tampered));
                r
            });
            let err = perform_standalone_cli_install(
                &ctx,
                &make_test_feed(&tampered_server, &other_kp),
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

            // Case 5: Unsupported arch in manifest (x86_64-only artifact on aarch64 host)
            let arch_server = start_dynamic_mock_server(|base| {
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
            });
            let err = perform_standalone_cli_install(
                &ctx,
                &make_test_feed(&arch_server, &other_kp),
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

            // Case 6: HTTP 500 error from feed
            let err_server = start_dynamic_mock_server(|_| {
                let mut r = BTreeMap::new();
                r.insert("/cli-latest.json".to_owned(), (500, b"boom".to_vec()));
                r
            });
            let err = perform_standalone_cli_install(
                &ctx,
                &make_test_feed(&err_server, &other_kp),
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

            if managed_cli_staging_dir(&user_managed_root).exists() {
                assert_eq!(
                    fs::read_dir(managed_cli_staging_dir(&user_managed_root))
                        .unwrap()
                        .count(),
                    0,
                    "staging artifacts must be cleaned up on every failure"
                );
            }

            let _ = fs::remove_dir_all(&root);
        });
    }

    // =========================================================================
    // Suite 4: Fail-Closed Security (TeamIdentifier, minMacosVersion) & Strict Version Policy
    // =========================================================================

    #[test]
    fn fail_closed_production_team_identifier_rejects_missing_adhoc_failed_and_mismatched_signatures() {
        // 1. codesign --verify fails -> rejected
        let err = verify_codesign_outputs(
            Some("TEAM123456"),
            false,
            false,
            "code object is not signed at all",
            true,
            "TeamIdentifier=TEAM123456\n",
        )
        .unwrap_err();
        assert_eq!(err.code, "codesign_invalid");

        // 2. Running app TeamIdentifier unknown (`None`) in production -> FAIL CLOSED!
        let err = verify_codesign_outputs(
            None,
            false,
            true,
            "",
            true,
            "TeamIdentifier=TEAM123456\n",
        )
        .unwrap_err();
        assert_eq!(err.code, "codesign_invalid");

        // 3. `codesign -dvv` fails -> FAIL CLOSED!
        let err = verify_codesign_outputs(
            Some("TEAM123456"),
            false,
            true,
            "",
            false,
            "",
        )
        .unwrap_err();
        assert_eq!(err.code, "codesign_invalid");

        // 4. Ad-hoc signed binary -> FAIL CLOSED!
        let err = verify_codesign_outputs(
            Some("TEAM123456"),
            false,
            true,
            "",
            true,
            "Signature=adhoc\nTeamIdentifier=not set\n",
        )
        .unwrap_err();
        assert_eq!(err.code, "codesign_invalid");

        // 5. Missing TeamIdentifier in staged binary -> FAIL CLOSED!
        let err = verify_codesign_outputs(
            Some("TEAM123456"),
            false,
            true,
            "",
            true,
            "Identifier=dev.alibai.cli\nTeamIdentifier=not set\n",
        )
        .unwrap_err();
        assert_eq!(err.code, "codesign_invalid");

        // 6. TeamIdentifier mismatch -> FAIL CLOSED!
        let err = verify_codesign_outputs(
            Some("TEAM123456"),
            false,
            true,
            "",
            true,
            "Identifier=dev.alibai.cli\nTeamIdentifier=EVIL999999\n",
        )
        .unwrap_err();
        assert_eq!(err.code, "codesign_invalid");

        // 7. Exact matching Developer ID TeamIdentifier -> ACCEPTED!
        assert!(verify_codesign_outputs(
            Some("TEAM123456"),
            false,
            true,
            "",
            true,
            "Identifier=dev.alibai.cli\nAuthority=Developer ID Application: Example (TEAM123456)\nTeamIdentifier=TEAM123456\n",
        )
        .is_ok());

        // End-to-end mocked codesign check inside perform_standalone_cli_install:
        #[cfg(unix)]
        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("teamid-e2e");
            let sidecar = create_fake_binary(
                &root.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let unused_global = root.join("unused-global");

            let kp = TestMinisignKeypair::generate();
            let server = start_version_mock_server(&kp, "0.11.0");
            let feed = make_test_feed(&server, &kp);

            let ctx_fail = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &unused_global,
                global_ownership_policy: GlobalRootOwnershipPolicy::strict_root(),
                receipt: None,
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: false,
                elevate: false,
                allow_elevated_override_for_qa: false,
                verification_mode: BinaryVerificationMode::MockedCodesign {
                    expected_team_id: None, // missing app TeamID in prod -> must fail closed!
                    allow_adhoc: false,
                    verify_success: true,
                    verify_stderr: String::new(),
                    info_success: true,
                    info_combined: "TeamIdentifier=TEAM123456\n".to_owned(),
                },
                save_receipt_to_config: false,
                receipt_path_override: None,
            };
            let err = perform_standalone_cli_install(
                &ctx_fail,
                &feed,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("no elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "codesign_invalid");
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

            let _ = fs::remove_dir_all(&root);
        });
    }

    #[test]
    fn fail_closed_min_macos_version_rejects_unknown_unparseable_and_below_minimum_os() {
        let kp = TestMinisignKeypair::generate();
        let (m_bytes, _, _) = build_signed_feed_routes(
            &kp,
            "http://127.0.0.1:9999",
            "0.11.0",
            "0.2.1",
            build_test_cli_tar_gz("0.11.0"),
            None,
        );
        let manifest: CliReleaseManifest = serde_json::from_slice(&m_bytes).unwrap();

        // 1. Host macOS version detection failed (`None`) -> FAIL CLOSED!
        let err_none = check_manifest_compatibility(&manifest, "0.2.1", None).unwrap_err();
        assert_eq!(err_none.code, "os_version_unknown");

        // 2. Host macOS version unparseable -> FAIL CLOSED!
        for bad_os in ["", "unknown", "15", "15.foo", "15.0.0.1", "v15.0", "015.0"] {
            let err_bad =
                check_manifest_compatibility(&manifest, "0.2.1", Some(bad_os)).unwrap_err();
            assert_eq!(
                err_bad.code, "os_version_unknown",
                "expected os_version_unknown for '{bad_os}'"
            );
        }

        // 3. Host macOS version below minimum (11.7.10 < 12.0) -> OsTooOld!
        let verdict = check_manifest_compatibility(&manifest, "0.2.1", Some("11.7.10")).unwrap();
        assert_eq!(
            verdict,
            CompatVerdict::OsTooOld {
                required_min_macos: "12.0".to_owned(),
            }
        );

        // 4. Missing minMacosVersion in manifest -> invalid_manifest (fail closed)
        let mut missing_os_manifest = manifest.clone();
        missing_os_manifest.min_macos_version = None;
        let err_missing =
            check_manifest_compatibility(&missing_os_manifest, "0.2.1", Some("15.0")).unwrap_err();
        assert_eq!(err_missing.code, "invalid_manifest");

        // 5. Valid host macOS >= minMacosVersion -> Compatible!
        assert_eq!(
            check_manifest_compatibility(&manifest, "0.2.1", Some("12.0")).unwrap(),
            CompatVerdict::Compatible
        );
        assert_eq!(
            check_manifest_compatibility(&manifest, "0.2.1", Some("15.3.1")).unwrap(),
            CompatVerdict::Compatible
        );
    }

    #[cfg(unix)]
    #[test]
    fn strict_stable_version_policy_and_exact_binary_version_match() {
        // 1. Strict stable MAJOR.MINOR.PATCH policy rejects prereleases, build metadata, v-prefixes, malformed
        for valid in ["0.10.0", "0.11.0", "1.2.3", "10.20.30"] {
            assert!(
                parse_strict_stable_version(valid).is_ok(),
                "expected '{valid}' to be accepted"
            );
        }
        for invalid in [
            "",
            "0.11",
            "0.11.0.1",
            "v0.11.0",
            "0.11.0-alpha.1",
            "0.11.0-rc.1",
            "0.11.0+build.1",
            "01.11.0",
            "0.01.0",
            " 0.11.0",
            "0.11.0 ",
            "alibai 0.11.0",
        ] {
            assert!(
                parse_strict_stable_version(invalid).is_err(),
                "expected '{invalid}' to be rejected by strict stable version policy"
            );
        }

        // 2. Signed manifest containing prerelease version is rejected at parse_and_verify_manifest
        let kp = TestMinisignKeypair::generate();
        let (m_pre, s_pre, _) = build_signed_feed_routes(
            &kp,
            "http://127.0.0.1:9999",
            "0.11.0-rc.1",
            "0.2.1",
            build_test_cli_tar_gz("0.11.0-rc.1"),
            None,
        );
        let err_pre = parse_and_verify_manifest(
            &m_pre,
            &s_pre,
            &kp.tauri_pubkey_b64,
            true,
            "darwin",
            "aarch64",
        )
        .unwrap_err();
        assert_eq!(err_pre.code, "invalid_manifest");

        // 3. Binary `--version` MUST match manifest version EXACTLY (no loose token/prefix/prerelease stripping!)
        let root = make_temp_dir("exact-version-match");
        for (bin_output, label) in [
            ("0.99.9", "different version"),
            ("0.11.0-rc.1", "prerelease suffix"),
            ("v0.11.0", "v-prefix"),
            ("alibai 0.11.0", "extra prefix token"),
            ("0.11.0 extra", "extra suffix token"),
        ] {
            let bin = create_fake_binary(
                &root.join(format!("bin-{}", label.replace(' ', "-"))),
                bin_output,
            );
            let err = verify_staged_binary(&bin, "0.11.0", &BinaryVerificationMode::TestScript)
                .unwrap_err();
            assert_eq!(
                err.code, "version_mismatch",
                "binary output '{bin_output}' ({label}) must be rejected as version_mismatch"
            );
        }

        let exact_bin = create_fake_binary(&root.join("bin-exact"), "0.11.0");
        assert!(verify_staged_binary(&exact_bin, "0.11.0", &BinaryVerificationMode::TestScript).is_ok());

        let _ = fs::remove_dir_all(&root);
    }
}
