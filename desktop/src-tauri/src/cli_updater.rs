use crate::cli_install::{
    allow_elevated_override_path, build_elevated_global_cli_reconcile_shell_command,
    build_elevated_global_cli_update_shell_command, classify_cli_link_scope,
    cli_install_receipt_path, configured_extra_search_dirs, configured_target_link_path,
    current_home_dir, current_path_dirs, current_user_is_admin, global_managed_cli_root_dir,
    global_managed_metadata_needs_recovery, inspect_cli_status_with_roots,
    inspect_cli_status_with_roots_and_receipt_path, is_app_managed_status, is_executable_file,
    load_cli_install_receipt, load_cli_install_receipt_from_path,
    load_global_cli_install_receipt_with_policy, load_managed_version_metadata,
    managed_cli_current_link, managed_cli_pending_swap_path, managed_cli_receipt_path,
    managed_cli_root_dir, managed_cli_state_path,
    managed_cli_version_metadata_path, managed_cli_versions_dir, points_to_canonical_target,
    probe_cli_version, read_verified_regular_file_bytes, reconcile_user_managed_scope_full,
    renamex_swap_atomic, replace_symlink_atomic,
    run_elevated_macos_cli_update, user_managed_metadata_needs_recovery,
    validate_elevated_link_path_with_policy, validate_global_managed_cli,
    validate_global_managed_root_path_with_policy, validate_managed_cli,
    verify_global_link_path_safe, verify_global_managed_tree_safe, CliInstallReceipt,
    CliInstallScope, CliSourceKind, CliStatus, CliStatusKind, ElevatedExecResult,
    ElevatedGlobalCliUpdateRequest, ExpectedReceiptState, ExpectedSymlinkIdentity,
    GlobalRootOwnershipPolicy, ManagedCliVersionMetadata, PendingExternalSwapJournal,
    ScopeFileLock, MAX_RECEIPT_FILE_BYTES,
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
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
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
    pub metadata_needs_recovery: bool,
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
            metadata_needs_recovery: cli.metadata_needs_recovery,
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
        self.metadata_needs_recovery = cli.metadata_needs_recovery;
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    binary_sha256: Option<String>,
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

static STAGING_DIR_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

struct StagingGuard {
    path: PathBuf,
}

impl StagingGuard {
    /// Creates an isolated private (`0700`) staging directory OUTSIDE all managed CLI roots
    /// (`std::env::temp_dir()`) using atomic `mkdir` (`create`, never `create_dir_all`), so
    /// downloads and archive extractions perform ZERO writes inside `user_managed_root` before
    /// acquiring the verified `ScopeFileLock` and concurrent uninstalls cannot disrupt staging.
    fn new_isolated() -> Result<Self, CliUpdaterError> {
        let base_tmp = std::env::temp_dir();
        #[cfg(unix)]
        let euid = crate::cli_install::current_effective_uid();
        #[cfg(not(unix))]
        let euid = 0u32;

        for _ in 0..32 {
            let seq = STAGING_DIR_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let candidate = base_tmp.join(format!(
                "alibai-cli-stage-{euid}-{}-{seq}-{nanos}",
                std::process::id()
            ));
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(&candidate) {
                Ok(()) => {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::{MetadataExt, PermissionsExt};
                        let _ = fs::set_permissions(&candidate, fs::Permissions::from_mode(0o700));
                        let meta = fs::symlink_metadata(&candidate).map_err(|err| {
                            let _ = fs::remove_dir_all(&candidate);
                            CliUpdaterError::new(
                                "staging_failed",
                                format!("Failed to inspect staging directory {}: {err}", candidate.display()),
                            )
                        })?;
                        if meta.file_type().is_symlink()
                            || !meta.is_dir()
                            || meta.uid() != euid
                            || (meta.mode() & 0o077) != 0
                        {
                            let _ = fs::remove_dir_all(&candidate);
                            return Err(CliUpdaterError::new(
                                "staging_failed",
                                format!(
                                    "Isolated staging directory {} failed ownership/permission verification.",
                                    candidate.display()
                                ),
                            ));
                        }
                    }
                    let canonical = fs::canonicalize(&candidate).unwrap_or(candidate);
                    return Ok(Self { path: canonical });
                }
                Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
                Err(err) => {
                    return Err(CliUpdaterError::new(
                        "staging_failed",
                        format!(
                            "Failed to create isolated staging directory {}: {err}",
                            candidate.display()
                        ),
                    ));
                }
            }
        }

        Err(CliUpdaterError::new(
            "staging_failed",
            "Failed to allocate a unique isolated staging directory.",
        ))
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

fn copy_verified_tree_strict(src: &Path, dst: &Path) -> Result<(), CliUpdaterError> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dst).map_err(|err| {
        CliUpdaterError::new(
            "install_failed",
            format!("Failed to create promotion directory {}: {err}", dst.display()),
        )
    })?;

    for entry_res in fs::read_dir(src).map_err(|err| {
        CliUpdaterError::new(
            "install_failed",
            format!("Failed to read staged directory {}: {err}", src.display()),
        )
    })? {
        let entry = entry_res.map_err(|err| {
            CliUpdaterError::new(
                "install_failed",
                format!("Failed to read staged entry in {}: {err}", src.display()),
            )
        })?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        let meta = fs::symlink_metadata(&src_path).map_err(|err| {
            CliUpdaterError::new(
                "install_failed",
                format!("Failed to inspect staged path {}: {err}", src_path.display()),
            )
        })?;
        if meta.file_type().is_symlink() {
            return Err(CliUpdaterError::new(
                "invalid_archive",
                format!("Refusing symlink in staged tree: {}", src_path.display()),
            ));
        }
        if meta.is_dir() {
            copy_verified_tree_strict(&src_path, &dst_path)?;
        } else if meta.is_file() {
            fs::copy(&src_path, &dst_path).map_err(|err| {
                CliUpdaterError::new(
                    "install_failed",
                    format!(
                        "Failed to copy staged file {} into {}: {err}",
                        src_path.display(),
                        dst_path.display()
                    ),
                )
            })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::{MetadataExt, PermissionsExt};
                let mode = meta.mode() & 0o777;
                let _ = fs::set_permissions(&dst_path, fs::Permissions::from_mode(mode));
            }
        } else {
            return Err(CliUpdaterError::new(
                "invalid_archive",
                format!("Refusing non-regular entry in staged tree: {}", src_path.display()),
            ));
        }
    }

    Ok(())
}

/// Moves the verified extracted directory into `final_version_dir` while holding the scope lock.
/// Uses atomic same-filesystem `fs::rename` first, and safely falls back to a locked same-volume
/// copy + atomic `fs::rename` if isolated temp staging resides on a different filesystem (`EXDEV`).
fn promote_extracted_dir_under_lock(
    extracted_dir: &Path,
    versions_dir: &Path,
    final_version_dir: &Path,
) -> Result<(), CliUpdaterError> {
    match fs::rename(extracted_dir, final_version_dir) {
        Ok(()) => Ok(()),
        Err(err) => {
            #[cfg(unix)]
            let is_exdev = err.raw_os_error() == Some(18);
            #[cfg(not(unix))]
            let is_exdev = false;
            if !is_exdev {
                return Err(CliUpdaterError::new(
                    "install_failed",
                    format!(
                        "Failed to move verified CLI into {}: {err}",
                        final_version_dir.display()
                    ),
                ));
            }

            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let promote_tmp = versions_dir.join(format!(
                ".promote-tmp-{}-{nanos}",
                std::process::id()
            ));
            if let Err(copy_err) = copy_verified_tree_strict(extracted_dir, &promote_tmp) {
                let _ = fs::remove_dir_all(&promote_tmp);
                return Err(copy_err);
            }
            if let Err(rename_err) = fs::rename(&promote_tmp, final_version_dir) {
                let _ = fs::remove_dir_all(&promote_tmp);
                return Err(CliUpdaterError::new(
                    "install_failed",
                    format!(
                        "Failed to finalize verified CLI into {}: {rename_err}",
                        final_version_dir.display()
                    ),
                ));
            }
            Ok(())
        }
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachoSliceMinOs {
    pub arch: String,
    pub min_macos: (u64, u64, u64),
}

pub fn format_macos_version_tuple((major, minor, patch): (u64, u64, u64)) -> String {
    if patch == 0 {
        format!("{major}.{minor}")
    } else {
        format!("{major}.{minor}.{patch}")
    }
}

fn read_u32_endian(bytes: &[u8], offset: usize, is_be: bool) -> Option<u32> {
    let slice: [u8; 4] = bytes.get(offset..offset + 4)?.try_into().ok()?;
    Some(if is_be {
        u32::from_be_bytes(slice)
    } else {
        u32::from_le_bytes(slice)
    })
}

fn read_u64_endian(bytes: &[u8], offset: usize, is_be: bool) -> Option<u64> {
    let slice: [u8; 8] = bytes.get(offset..offset + 8)?.try_into().ok()?;
    Some(if is_be {
        u64::from_be_bytes(slice)
    } else {
        u64::from_le_bytes(slice)
    })
}

fn decode_macho_packed_version(raw: u32) -> (u64, u64, u64) {
    let major = ((raw >> 16) & 0xffff) as u64;
    let minor = ((raw >> 8) & 0xff) as u64;
    let patch = (raw & 0xff) as u64;
    (major, minor, patch)
}

fn macho_cputype_name(cputype: u32) -> String {
    match cputype {
        0x0100_000c => "arm64".to_owned(),
        0x0100_0007 => "x86_64".to_owned(),
        other => format!("cpu-0x{other:x}"),
    }
}

fn parse_thin_macho_slice(
    file: &mut File,
    slice_offset: u64,
    slice_size: u64,
) -> Result<MachoSliceMinOs, CliUpdaterError> {
    const MH_MAGIC_BE: [u8; 4] = [0xfe, 0xed, 0xfa, 0xce];
    const MH_MAGIC_LE: [u8; 4] = [0xce, 0xfa, 0xed, 0xfe];
    const MH_MAGIC_64_BE: [u8; 4] = [0xfe, 0xed, 0xfa, 0xcf];
    const MH_MAGIC_64_LE: [u8; 4] = [0xcf, 0xfa, 0xed, 0xfe];
    const LC_VERSION_MIN_MACOSX: u32 = 0x0000_0024;
    const LC_BUILD_VERSION: u32 = 0x0000_0032;
    const PLATFORM_MACOS: u32 = 1;
    const MAX_LOAD_CMDS_BYTES: u64 = 16 * 1024 * 1024;

    if slice_size < 28 {
        return Err(CliUpdaterError::new(
            "verification_failed",
            "Mach-O slice is truncated.",
        ));
    }

    file.seek(SeekFrom::Start(slice_offset)).map_err(|err| {
        CliUpdaterError::new(
            "verification_failed",
            format!("Failed to seek Mach-O slice: {err}"),
        )
    })?;
    let mut hdr = [0u8; 32];
    file.read_exact(&mut hdr[..28]).map_err(|_| {
        CliUpdaterError::new("verification_failed", "Mach-O slice header is truncated.")
    })?;
    let magic = [hdr[0], hdr[1], hdr[2], hdr[3]];
    let (is_64, is_be) = match magic {
        MH_MAGIC_BE => (false, true),
        MH_MAGIC_LE => (false, false),
        MH_MAGIC_64_BE => (true, true),
        MH_MAGIC_64_LE => (true, false),
        _ => {
            return Err(CliUpdaterError::new(
                "verification_failed",
                "Mach-O slice has an invalid header magic.",
            ));
        }
    };
    let header_size: u64 = if is_64 {
        if slice_size < 32 {
            return Err(CliUpdaterError::new(
                "verification_failed",
                "64-bit Mach-O slice header is truncated.",
            ));
        }
        file.read_exact(&mut hdr[28..32]).map_err(|_| {
            CliUpdaterError::new(
                "verification_failed",
                "64-bit Mach-O slice header is truncated.",
            )
        })?;
        32
    } else {
        28
    };

    let cputype = read_u32_endian(&hdr, 4, is_be).unwrap_or(0);
    let ncmds = read_u32_endian(&hdr, 16, is_be).unwrap_or(0) as usize;
    let sizeofcmds = read_u32_endian(&hdr, 20, is_be).unwrap_or(0) as u64;
    if sizeofcmds > MAX_LOAD_CMDS_BYTES || header_size.saturating_add(sizeofcmds) > slice_size {
        return Err(CliUpdaterError::new(
            "verification_failed",
            "Mach-O slice load commands exceed slice bounds.",
        ));
    }

    let mut cmds_buf = vec![0u8; sizeofcmds as usize];
    file.read_exact(&mut cmds_buf).map_err(|_| {
        CliUpdaterError::new(
            "verification_failed",
            "Failed to read Mach-O load commands.",
        )
    })?;

    let arch = macho_cputype_name(cputype);
    let mut cursor: usize = 0;
    let mut found_minos: Option<(u64, u64, u64)> = None;

    for _ in 0..ncmds {
        if cursor + 8 > cmds_buf.len() {
            return Err(CliUpdaterError::new(
                "verification_failed",
                format!("Truncated Mach-O load command in {arch} slice."),
            ));
        }
        let cmd = read_u32_endian(&cmds_buf, cursor, is_be).unwrap_or(0);
        let cmdsize = read_u32_endian(&cmds_buf, cursor + 4, is_be).unwrap_or(0) as usize;
        if cmdsize < 8 || cursor + cmdsize > cmds_buf.len() {
            return Err(CliUpdaterError::new(
                "verification_failed",
                format!("Invalid Mach-O load command size in {arch} slice."),
            ));
        }

        if cmd == LC_BUILD_VERSION && cmdsize >= 24 {
            let platform = read_u32_endian(&cmds_buf, cursor + 8, is_be).unwrap_or(0);
            if platform == PLATFORM_MACOS {
                let minos_raw = read_u32_endian(&cmds_buf, cursor + 12, is_be).unwrap_or(0);
                let decoded = decode_macho_packed_version(minos_raw);
                found_minos = Some(match found_minos {
                    Some(prev) => prev.max(decoded),
                    None => decoded,
                });
            }
        } else if cmd == LC_VERSION_MIN_MACOSX && cmdsize >= 16 {
            let ver_raw = read_u32_endian(&cmds_buf, cursor + 8, is_be).unwrap_or(0);
            let decoded = decode_macho_packed_version(ver_raw);
            found_minos = Some(match found_minos {
                Some(prev) => prev.max(decoded),
                None => decoded,
            });
        }

        cursor += cmdsize;
    }

    let min_macos = found_minos.ok_or_else(|| {
        CliUpdaterError::new(
            "verification_failed",
            format!(
                "Mach-O {arch} slice is missing LC_BUILD_VERSION/LC_VERSION_MIN_MACOSX macOS minimum version metadata."
            ),
        )
    })?;

    Ok(MachoSliceMinOs { arch, min_macos })
}

/// Inspects EVERY Mach-O slice (thin or universal Fat/Fat64) of `binary_path` and extracts
/// each slice's architecture and minimum macOS version (`LC_BUILD_VERSION` / `LC_VERSION_MIN_MACOSX`).
/// Fails closed if the binary is not valid Mach-O or if any slice lacks macOS `minos`.
pub fn inspect_macho_slices_min_macos(
    binary_path: &Path,
) -> Result<Vec<MachoSliceMinOs>, CliUpdaterError> {
    const FAT_MAGIC_BE: [u8; 4] = [0xca, 0xfe, 0xba, 0xbe];
    const FAT_MAGIC_LE: [u8; 4] = [0xbe, 0xba, 0xfe, 0xca];
    const FAT_MAGIC_64_BE: [u8; 4] = [0xca, 0xfe, 0xba, 0xbf];
    const FAT_MAGIC_64_LE: [u8; 4] = [0xbf, 0xba, 0xfe, 0xca];
    const MAX_FAT_SLICES: usize = 64;

    let mut file = File::open(binary_path).map_err(|err| {
        CliUpdaterError::new(
            "verification_failed",
            format!("Failed to open staged CLI binary: {err}"),
        )
    })?;
    let file_len = file
        .metadata()
        .map_err(|err| {
            CliUpdaterError::new(
                "verification_failed",
                format!("Failed to inspect staged CLI binary metadata: {err}"),
            )
        })?
        .len();
    if file_len < 8 {
        return Err(CliUpdaterError::new(
            "verification_failed",
            "Staged CLI binary is truncated or empty.",
        ));
    }

    let mut fat_hdr = [0u8; 8];
    file.read_exact(&mut fat_hdr).map_err(|_| {
        CliUpdaterError::new(
            "verification_failed",
            "Staged CLI binary is truncated or empty.",
        )
    })?;
    let magic = [fat_hdr[0], fat_hdr[1], fat_hdr[2], fat_hdr[3]];

    let fat_spec = match magic {
        FAT_MAGIC_BE => Some((false, true)),
        FAT_MAGIC_LE => Some((false, false)),
        FAT_MAGIC_64_BE => Some((true, true)),
        FAT_MAGIC_64_LE => Some((true, false)),
        _ => None,
    };

    if let Some((is_fat64, is_be)) = fat_spec {
        let nfat = read_u32_endian(&fat_hdr, 4, is_be).unwrap_or(0) as usize;
        if nfat == 0 || nfat > MAX_FAT_SLICES {
            return Err(CliUpdaterError::new(
                "verification_failed",
                format!("Invalid Mach-O universal slice count: {nfat}."),
            ));
        }
        let entry_size = if is_fat64 { 32 } else { 20 };
        let table_len = nfat.saturating_mul(entry_size);
        if 8u64.saturating_add(table_len as u64) > file_len {
            return Err(CliUpdaterError::new(
                "verification_failed",
                "Mach-O universal header table exceeds file size.",
            ));
        }
        let mut table = vec![0u8; table_len];
        file.read_exact(&mut table).map_err(|_| {
            CliUpdaterError::new(
                "verification_failed",
                "Failed to read Mach-O universal slice table.",
            )
        })?;

        let mut slices = Vec::with_capacity(nfat);
        for i in 0..nfat {
            let base = i * entry_size;
            let (offset, size) = if is_fat64 {
                (
                    read_u64_endian(&table, base + 8, is_be).unwrap_or(0),
                    read_u64_endian(&table, base + 16, is_be).unwrap_or(0),
                )
            } else {
                (
                    read_u32_endian(&table, base + 8, is_be).unwrap_or(0) as u64,
                    read_u32_endian(&table, base + 12, is_be).unwrap_or(0) as u64,
                )
            };
            if size == 0 || offset.saturating_add(size) > file_len {
                return Err(CliUpdaterError::new(
                    "verification_failed",
                    "Mach-O universal slice range exceeds file bounds.",
                ));
            }
            slices.push(parse_thin_macho_slice(&mut file, offset, size)?);
        }
        return Ok(slices);
    }

    let thin = parse_thin_macho_slice(&mut file, 0, file_len)?;
    Ok(vec![thin])
}

/// Verifies EVERY Mach-O slice of `binary_path` against `expected_host_arch`,
/// `manifest_min_macos`, and `host_macos_version`:
/// - Rejects binaries missing a slice for `expected_host_arch` (`unsupported_arch`).
/// - Rejects ANY slice whose `minos` exceeds `manifest_min_macos` (`minos_mismatch`).
/// - Rejects ANY slice whose `minos` exceeds `host_macos_version` (`incompatible_os_version`).
pub fn verify_macho_min_macos_compatibility(
    binary_path: &Path,
    expected_host_arch: &str,
    manifest_min_macos: &str,
    host_macos_version: Option<&str>,
) -> Result<Vec<MachoSliceMinOs>, CliUpdaterError> {
    let manifest_min = parse_macos_version_tuple(manifest_min_macos).ok_or_else(|| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!("Invalid minMacosVersion '{manifest_min_macos}' in CLI manifest."),
        )
    })?;
    let host_os_raw = host_macos_version.ok_or_else(|| {
        CliUpdaterError::new(
            "os_version_unknown",
            format!(
                "Could not determine host macOS version to verify staged binary compatibility (manifest requires macOS {manifest_min_macos})."
            ),
        )
    })?;
    let host_os = parse_macos_version_tuple(host_os_raw.trim()).ok_or_else(|| {
        CliUpdaterError::new(
            "os_version_unknown",
            format!(
                "Unparseable host macOS version '{host_os_raw}'; refusing installation requiring macOS {manifest_min_macos}."
            ),
        )
    })?;

    let slices = inspect_macho_slices_min_macos(binary_path)?;
    if !expected_host_arch.is_empty() && !slices.iter().any(|s| s.arch == expected_host_arch) {
        let found: Vec<&str> = slices.iter().map(|s| s.arch.as_str()).collect();
        return Err(CliUpdaterError::new(
            "unsupported_arch",
            format!(
                "Staged CLI binary architectures ({}) do not support host '{expected_host_arch}'.",
                found.join(" ")
            ),
        ));
    }

    for slice in &slices {
        if slice.min_macos > manifest_min {
            return Err(CliUpdaterError::new(
                "minos_mismatch",
                format!(
                    "Staged CLI Mach-O slice ({}) requires macOS {}, which exceeds manifest minMacosVersion {}.",
                    slice.arch,
                    format_macos_version_tuple(slice.min_macos),
                    manifest_min_macos
                ),
            ));
        }
        if host_os < slice.min_macos {
            return Err(CliUpdaterError::new(
                "incompatible_os_version",
                format!(
                    "Staged CLI Mach-O slice ({}) requires macOS {} or newer (host macOS: {}).",
                    slice.arch,
                    format_macos_version_tuple(slice.min_macos),
                    host_os_raw.trim()
                ),
            ));
        }
    }

    Ok(slices)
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
    manifest_min_macos: &str,
    host_macos_version: Option<&str>,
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
            let host_arch = if cfg!(target_arch = "aarch64") {
                "arm64"
            } else if cfg!(target_arch = "x86_64") {
                "x86_64"
            } else {
                ""
            };
            // Inspect EVERY Mach-O slice (arm64/x86_64) directly from binary headers:
            // enforces valid Mach-O, host architecture slice presence, slice minos <= manifest
            // minMacosVersion, and slice minos <= host macOS version!
            verify_macho_min_macos_compatibility(
                staged_bin,
                host_arch,
                manifest_min_macos,
                host_macos_version,
            )?;

            #[cfg(target_os = "macos")]
            {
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

fn serialize_version_metadata_json(
    version: &str,
    archive_sha256: &str,
    binary_sha256: &str,
    installed_at: &str,
) -> Result<String, CliUpdaterError> {
    let payload = ManagedCliVersionMetadata {
        version: version.to_owned(),
        archive_sha256: archive_sha256.to_ascii_lowercase(),
        binary_sha256: binary_sha256.to_ascii_lowercase(),
        installed_at: installed_at.to_owned(),
    };
    serde_json::to_string_pretty(&payload).map_err(|err| {
        CliUpdaterError::new(
            "state_write_failed",
            format!("Failed to serialize immutable version metadata: {err}"),
        )
    })
}

fn write_immutable_version_metadata(
    version_dir: &Path,
    version: &str,
    archive_sha256: &str,
    binary_sha256: &str,
    installed_at: &str,
) -> Result<(), CliUpdaterError> {
    let serialized =
        serialize_version_metadata_json(version, archive_sha256, binary_sha256, installed_at)?;
    let meta_path = managed_cli_version_metadata_path(version_dir);
    fs::write(&meta_path, format!("{serialized}\n")).map_err(|err| {
        CliUpdaterError::new(
            "state_write_failed",
            format!(
                "Failed to write immutable version metadata {}: {err}",
                meta_path.display()
            ),
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&meta_path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn serialize_managed_state_json(
    version: &str,
    archive_sha256: &str,
    binary_sha256: &str,
    updated_at: &str,
) -> Result<String, CliUpdaterError> {
    let payload = ManagedCliStateFile {
        version: version.to_owned(),
        sha256: Some(archive_sha256.to_ascii_lowercase()),
        binary_sha256: Some(binary_sha256.to_ascii_lowercase()),
        updated_at: updated_at.to_owned(),
    };
    serde_json::to_string_pretty(&payload).map_err(|err| {
        CliUpdaterError::new(
            "state_write_failed",
            format!("Failed to serialize managed CLI state: {err}"),
        )
    })
}

/// Validates `state.json` is not a directory/symlink and stages a sibling temp file ready for
/// atomic rename AFTER the single atomic publish flip.
fn stage_managed_state_file(
    managed_root: &Path,
    version: &str,
    archive_sha256: &str,
    binary_sha256: &str,
    updated_at: &str,
) -> Result<(PathBuf, PathBuf), CliUpdaterError> {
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
    let serialized = serialize_managed_state_json(version, archive_sha256, binary_sha256, updated_at)?;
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
    Ok((tmp, state_path))
}

/// Validates `receipt_path` is not a directory/symlink and stages a sibling temp file ready for
/// atomic rename AFTER the single atomic publish flip (so the pre-publish commitment check can
/// still verify the untouched original receipt right up to the atomic swap!).
fn stage_receipt_file(
    receipt_path: &Path,
    link_path: &Path,
    target_path: &Path,
) -> Result<PathBuf, CliUpdaterError> {
    if let Ok(meta) = fs::symlink_metadata(receipt_path) {
        if meta.is_dir() || meta.file_type().is_symlink() {
            return Err(CliUpdaterError::new(
                "receipt_write_failed",
                format!(
                    "Refusing to overwrite non-regular CLI install receipt path: {}",
                    receipt_path.display()
                ),
            ));
        }
    }
    let parent = receipt_path.parent().ok_or_else(|| {
        CliUpdaterError::new(
            "receipt_write_failed",
            format!("Receipt path has no parent directory: {}", receipt_path.display()),
        )
    })?;
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|err| {
            CliUpdaterError::new(
                "receipt_write_failed",
                format!("Failed to create receipt directory {}: {err}", parent.display()),
            )
        })?;
    }
    let receipt = CliInstallReceipt {
        link_path: link_path.display().to_string(),
        target_path: target_path.display().to_string(),
    };
    let serialized = serde_json::to_string_pretty(&receipt).map_err(|err| {
        CliUpdaterError::new(
            "receipt_write_failed",
            format!("Failed to serialize CLI install receipt: {err}"),
        )
    })?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = parent.join(format!(
        ".cli-install-receipt.tmp.{}.{nanos}",
        std::process::id()
    ));
    fs::write(&tmp, format!("{serialized}\n")).map_err(|err| {
        CliUpdaterError::new(
            "receipt_write_failed",
            format!("Failed to write temporary CLI install receipt {}: {err}", tmp.display()),
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    Ok(tmp)
}

#[cfg(test)]
fn write_managed_state_file(
    managed_root: &Path,
    version: &str,
    archive_sha256: &str,
) -> Result<(), CliUpdaterError> {
    let ts = now_iso_utc();
    let (tmp, state_path) =
        stage_managed_state_file(managed_root, version, archive_sha256, archive_sha256, &ts)?;
    fs::rename(&tmp, &state_path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        CliUpdaterError::new(
            "state_write_failed",
            format!("Failed to finalize managed CLI state: {err}"),
        )
    })
}

fn path_is_inside_or_equal(candidate: &Path, dir: &Path) -> bool {
    candidate == dir || candidate.starts_with(dir)
}

/// Returns `true` if a single `link` (raw symlink target OR canonicalized target) references
/// `version_dir` or any file inside it.
fn is_version_dir_referenced_by_link(version_dir: &Path, link: &Path) -> bool {
    let version_canon = fs::canonicalize(version_dir).ok();
    if let Ok(raw) = fs::read_link(link) {
        if path_is_inside_or_equal(&raw, version_dir) {
            return true;
        }
        if let Some(ref vc) = version_canon {
            if path_is_inside_or_equal(&raw, vc) {
                return true;
            }
        }
    }
    if let Ok(resolved) = fs::canonicalize(link) {
        if path_is_inside_or_equal(&resolved, version_dir) {
            return true;
        }
        if let Some(ref vc) = version_canon {
            if path_is_inside_or_equal(&resolved, vc) {
                return true;
            }
        }
    }
    false
}

/// Returns `true` if `managed_current` OR `active_link` (raw symlink target OR canonicalized
/// target) references `version_dir` or any file inside it.
pub(crate) fn is_version_dir_referenced(
    version_dir: &Path,
    managed_current: &Path,
    active_link: &Path,
) -> bool {
    is_version_dir_referenced_by_link(version_dir, managed_current)
        || is_version_dir_referenced_by_link(version_dir, active_link)
}

/// Safely removes `version_dir` ONLY if NEITHER `managed_current` NOR `active_link` references it.
pub(crate) fn remove_version_dir_if_unreferenced(
    version_dir: &Path,
    managed_current: &Path,
    active_link: &Path,
) -> bool {
    if fs::symlink_metadata(version_dir).is_err() {
        return false;
    }
    if is_version_dir_referenced(version_dir, managed_current, active_link) {
        return false;
    }
    let is_dir = fs::symlink_metadata(version_dir)
        .map(|m| !m.file_type().is_symlink() && m.is_dir())
        .unwrap_or(false);
    if is_dir {
        fs::remove_dir_all(version_dir).is_ok()
    } else {
        fs::remove_file(version_dir).is_ok()
    }
}

/// Reconciles any stale temp files or `state.json` drift left behind by an interrupted publish
/// while holding the exclusive scope lock. Delegates to `reconcile_user_managed_scope_locked`
/// which strictly sources hashes from immutable `versions/<live_ver>/metadata.json`.
#[cfg(test)]
pub(crate) fn reconcile_user_managed_scope(managed_root: &Path, active_link: &Path) {
    reconcile_user_managed_scope_full(managed_root, Some(active_link), None, false, true);
}

#[cfg(test)]
type PreSwapTestHook = Box<dyn FnOnce(&Path) + Send>;

#[cfg(test)]
static TEST_PRE_SWAP_HOOKS: std::sync::OnceLock<
    Mutex<std::collections::HashMap<PathBuf, PreSwapTestHook>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
static TEST_FORCE_SWAP_UNSUPPORTED_PATHS: std::sync::OnceLock<
    Mutex<std::collections::HashSet<PathBuf>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
static TEST_SIMULATE_POST_SWAP_CRASH_PATHS: std::sync::OnceLock<
    Mutex<std::collections::HashSet<PathBuf>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
struct PreSwapHookGuard(PathBuf);

#[cfg(test)]
impl Drop for PreSwapHookGuard {
    fn drop(&mut self) {
        if let Some(lock) = TEST_PRE_SWAP_HOOKS.get() {
            if let Ok(mut map) = lock.lock() {
                map.remove(&self.0);
            }
        }
    }
}

#[cfg(test)]
struct ForceSwapUnsupportedGuard(PathBuf);

#[cfg(test)]
impl Drop for ForceSwapUnsupportedGuard {
    fn drop(&mut self) {
        if let Some(lock) = TEST_FORCE_SWAP_UNSUPPORTED_PATHS.get() {
            if let Ok(mut set) = lock.lock() {
                set.remove(&self.0);
            }
        }
    }
}

#[cfg(test)]
struct SimulatePostSwapCrashGuard(PathBuf);

#[cfg(test)]
impl Drop for SimulatePostSwapCrashGuard {
    fn drop(&mut self) {
        if let Some(lock) = TEST_SIMULATE_POST_SWAP_CRASH_PATHS.get() {
            if let Ok(mut set) = lock.lock() {
                set.remove(&self.0);
            }
        }
    }
}

#[cfg(test)]
fn set_test_pre_swap_hook(dest_link: &Path, hook: PreSwapTestHook) -> PreSwapHookGuard {
    let key = dest_link.to_path_buf();
    let lock = TEST_PRE_SWAP_HOOKS.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    lock.lock().unwrap().insert(key.clone(), hook);
    PreSwapHookGuard(key)
}

#[cfg(test)]
fn set_test_force_swap_unsupported(dest_link: &Path) -> ForceSwapUnsupportedGuard {
    let key = dest_link.to_path_buf();
    let lock = TEST_FORCE_SWAP_UNSUPPORTED_PATHS
        .get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    lock.lock().unwrap().insert(key.clone());
    ForceSwapUnsupportedGuard(key)
}

#[cfg(test)]
fn set_test_simulate_post_swap_crash(dest_link: &Path) -> SimulatePostSwapCrashGuard {
    let key = dest_link.to_path_buf();
    let lock = TEST_SIMULATE_POST_SWAP_CRASH_PATHS
        .get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    lock.lock().unwrap().insert(key.clone());
    SimulatePostSwapCrashGuard(key)
}

#[cfg(test)]
fn run_test_pre_swap_hook(dest_link: &Path) {
    if let Some(lock) = TEST_PRE_SWAP_HOOKS.get() {
        if let Some(hook) = lock.lock().unwrap().remove(dest_link) {
            hook(dest_link);
        }
    }
}

#[cfg(test)]
fn take_test_force_swap_unsupported(dest_link: &Path) -> bool {
    TEST_FORCE_SWAP_UNSUPPORTED_PATHS
        .get()
        .map(|lock| lock.lock().unwrap().remove(dest_link))
        .unwrap_or(false)
}

#[cfg(test)]
fn take_test_simulate_post_swap_crash(dest_link: &Path) -> bool {
    TEST_SIMULATE_POST_SWAP_CRASH_PATHS
        .get()
        .map(|lock| lock.lock().unwrap().remove(dest_link))
        .unwrap_or(false)
}

#[cfg(test)]
type PrePostVerifyHook = Box<dyn FnOnce(&Path, &Path) + Send>;

#[cfg(test)]
static TEST_PRE_POST_VERIFY_HOOKS: std::sync::OnceLock<
    Mutex<std::collections::HashMap<PathBuf, PrePostVerifyHook>>,
> = std::sync::OnceLock::new();

#[cfg(test)]
struct PrePostVerifyHookGuard(PathBuf);

#[cfg(test)]
impl Drop for PrePostVerifyHookGuard {
    fn drop(&mut self) {
        if let Some(lock) = TEST_PRE_POST_VERIFY_HOOKS.get() {
            if let Ok(mut map) = lock.lock() {
                map.remove(&self.0);
            }
        }
    }
}

#[cfg(test)]
fn set_test_pre_post_verify_hook(
    active_link: &Path,
    hook: PrePostVerifyHook,
) -> PrePostVerifyHookGuard {
    let key = active_link.to_path_buf();
    let lock =
        TEST_PRE_POST_VERIFY_HOOKS.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    lock.lock().unwrap().insert(key.clone(), hook);
    PrePostVerifyHookGuard(key)
}

#[cfg(test)]
fn run_test_pre_post_verify_hook(active_link: &Path, managed_current: &Path) {
    if let Some(lock) = TEST_PRE_POST_VERIFY_HOOKS.get() {
        if let Some(hook) = lock.lock().unwrap().remove(active_link) {
            hook(active_link, managed_current);
        }
    }
}

fn symlink_matches_identity(
    link_path: &Path,
    expected_dev: u64,
    expected_ino: u64,
    expected_raw_target: &Path,
) -> bool {
    match fs::symlink_metadata(link_path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            #[cfg(unix)]
            let id_matches = {
                use std::os::unix::fs::MetadataExt;
                meta.dev() == expected_dev && meta.ino() == expected_ino
            };
            #[cfg(not(unix))]
            let id_matches = true;
            id_matches && fs::read_link(link_path).ok().as_deref() == Some(expected_raw_target)
        }
        _ => false,
    }
}

fn write_pending_swap_journal(
    user_managed_root: &Path,
    journal: &PendingExternalSwapJournal,
) -> Result<PathBuf, CliUpdaterError> {
    let journal_path = managed_cli_pending_swap_path(user_managed_root);
    // CRITICAL: NEVER overwrite an existing unresolved `.pending-swap.json` journal!
    if fs::symlink_metadata(&journal_path).is_ok() {
        return Err(CliUpdaterError::new(
            "pending_swap_unresolved",
            format!(
                "Refusing to overwrite existing unresolved swap recovery journal at {}.",
                journal_path.display()
            ),
        ));
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = user_managed_root.join(format!(
        ".pending-swap.json.tmp-{}-{nanos}",
        std::process::id()
    ));
    let body = serde_json::to_string_pretty(journal).map_err(|err| {
        CliUpdaterError::new(
            "install_failed",
            format!("Failed to serialize swap recovery journal: {err}"),
        )
    })?;
    fs::write(&tmp, format!("{body}\n")).map_err(|err| {
        CliUpdaterError::new(
            "install_failed",
            format!("Failed to write swap recovery journal: {err}"),
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    // Use `hard_link` (atomic non-overwriting `link(2)` -> EEXIST if journal appeared)
    // instead of `rename` so an existing unresolved journal can NEVER be overwritten!
    if let Err(err) = fs::hard_link(&tmp, &journal_path) {
        let _ = fs::remove_file(&tmp);
        if err.kind() == ErrorKind::AlreadyExists {
            return Err(CliUpdaterError::new(
                "pending_swap_unresolved",
                format!(
                    "Refusing to overwrite existing unresolved swap recovery journal at {}.",
                    journal_path.display()
                ),
            ));
        }
        return Err(CliUpdaterError::new(
            "install_failed",
            format!("Failed to finalize swap recovery journal: {err}"),
        ));
    }
    let _ = fs::remove_file(&tmp);
    Ok(journal_path)
}

/// Atomically replaces `dest_link` with `tmp_link` ONLY IF `dest_link` still has the exact
/// committed `(expected_dev, expected_ino, expected_raw_target)`.
///
/// Returns `Ok((staged_dev, staged_ino))` identifying the exact symlink inode now installed at
/// `dest_link`.
///
/// Guarantees:
/// 1. Uses lossless macOS `renamex_np(tmp_link, dest_link, RENAME_SWAP)` and NEVER falls back to
///    destructive plain `rename()`! If `RENAME_SWAP` is unsupported (`ENOTSUP`/`EINVAL`/etc.),
///    `tmp_link` is cleaned up, `dest_link` stays 100% untouched, and activation aborts cleanly.
/// 2. Records `<user_managed_root>/.pending-swap.json` BEFORE `renamex_np` (never overwriting an
///    existing unresolved journal) so that even if the process crashes immediately after the swap,
///    re-entry recovers or preserves the swapped entry without losing a single byte.
#[allow(clippy::too_many_arguments)]
fn swap_verified_symlink_lossless(
    user_managed_root: &Path,
    tmp_link: &Path,
    dest_link: &Path,
    staged_target: &Path,
    expected_dev: u64,
    expected_ino: u64,
    expected_raw_target: &Path,
    prev_current_target: Option<&Path>,
) -> Result<(u64, u64), CliUpdaterError> {
    #[cfg(test)]
    run_test_pre_swap_hook(dest_link);

    let staged_meta = fs::symlink_metadata(tmp_link).map_err(|err| {
        CliUpdaterError::new(
            "install_failed",
            format!("Failed to inspect staged symlink {}: {err}", tmp_link.display()),
        )
    })?;
    #[cfg(unix)]
    let (staged_dev, staged_ino) = {
        use std::os::unix::fs::MetadataExt;
        (staged_meta.dev(), staged_meta.ino())
    };
    #[cfg(not(unix))]
    let (staged_dev, staged_ino) = (0u64, 0u64);

    let journal = PendingExternalSwapJournal {
        dest_link: dest_link.display().to_string(),
        tmp_link: tmp_link.display().to_string(),
        expected_dev,
        expected_ino,
        expected_raw_target: expected_raw_target.display().to_string(),
        staged_dev,
        staged_ino,
        staged_target: staged_target.display().to_string(),
        prev_current_target: prev_current_target.map(|p| p.display().to_string()),
    };
    let journal_path = write_pending_swap_journal(user_managed_root, &journal)?;

    let swap_res: std::io::Result<()> = {
        #[cfg(test)]
        {
            if take_test_force_swap_unsupported(dest_link) {
                Err(std::io::Error::from_raw_os_error(45)) // ENOTSUP on macOS
            } else {
                renamex_swap_atomic(tmp_link, dest_link)
            }
        }
        #[cfg(not(test))]
        {
            renamex_swap_atomic(tmp_link, dest_link)
        }
    };

    if let Err(err) = swap_res {
        let _ = fs::remove_file(tmp_link);
        let _ = fs::remove_file(&journal_path);
        if err.kind() == ErrorKind::NotFound {
            return Err(CliUpdaterError::new(
                "slot_changed",
                format!(
                    "Refusing to overwrite {} because it disappeared immediately before activation.",
                    dest_link.display()
                ),
            ));
        }
        #[cfg(target_os = "macos")]
        let is_unsupported = matches!(err.raw_os_error(), Some(45) | Some(22))
            || err.kind() == ErrorKind::Unsupported;
        #[cfg(not(target_os = "macos"))]
        let is_unsupported = err.kind() == ErrorKind::Unsupported;
        if is_unsupported {
            return Err(CliUpdaterError::new(
                "atomic_swap_unsupported",
                format!(
                    "Refusing to overwrite {} because lossless atomic swap (RENAME_SWAP) is not supported on this filesystem ({err}); existing CLI was preserved untouched.",
                    dest_link.display()
                ),
            ));
        }
        return Err(CliUpdaterError::new(
            "install_failed",
            format!("Failed to atomically swap {}: {err}", dest_link.display()),
        ));
    }

    #[cfg(test)]
    if take_test_simulate_post_swap_crash(dest_link) {
        // Intentionally leave `tmp_link` and `.pending-swap.json` on disk right after `renamex_np`
        // to simulate a hard crash before post-swap verification/rollback/cleanup!
        return Err(CliUpdaterError::new(
            "simulated_post_swap_crash",
            "Simulated crash immediately after atomic swap before post-swap verification.",
        ));
    }

    // `tmp_link` now holds the EXACT entry that was at `dest_link` immediately before the swap!
    let old_matches =
        symlink_matches_identity(tmp_link, expected_dev, expected_ino, expected_raw_target);

    if old_matches {
        let _ = fs::remove_file(tmp_link);
        let _ = fs::remove_file(&journal_path);
        return Ok((staged_dev, staged_ino));
    }

    // Race detected! A third-party entry replaced `dest_link` right before `renamex_np`.
    // Restore the raced-in entry atomically back to `dest_link` via `renamex_swap_atomic`
    // ONLY while `dest_link` positively matches our staged `(dev, ino, target)` identity!
    // If identity is uncertain or swap-back fails, leave BOTH `tmp_link` and `.pending-swap.json`
    // untouched on disk!
    let dest_still_ours =
        symlink_matches_identity(dest_link, staged_dev, staged_ino, staged_target);
    if dest_still_ours && renamex_swap_atomic(tmp_link, dest_link).is_ok() {
        if symlink_matches_identity(tmp_link, staged_dev, staged_ino, staged_target) {
            let _ = fs::remove_file(tmp_link);
            let _ = fs::remove_file(&journal_path);
        }
    }
    Err(CliUpdaterError::new(
        "slot_changed",
        format!(
            "Refusing to overwrite {} because another process replaced it immediately before activation; existing entry was preserved.",
            dest_link.display()
        ),
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ReceiptFileSnapshot {
    Absent,
    Present {
        dev: u64,
        ino: u64,
        sha256: String,
    },
}

fn snapshot_receipt_file(
    path: &Path,
    global_policy: Option<&GlobalRootOwnershipPolicy>,
) -> Result<ReceiptFileSnapshot, CliUpdaterError> {
    match read_verified_regular_file_bytes(path, MAX_RECEIPT_FILE_BYTES, global_policy) {
        Ok(None) => Ok(ReceiptFileSnapshot::Absent),
        Ok(Some((bytes, dev, ino))) => Ok(ReceiptFileSnapshot::Present {
            dev,
            ino,
            sha256: compute_sha256_hex(&bytes),
        }),
        Err(reason) => {
            let lower = reason.to_ascii_lowercase();
            let code = if global_policy.is_some()
                && (lower.contains("acl")
                    || lower.contains("owned by uid")
                    || lower.contains("writable")
                    || lower.contains("symlinked directory"))
            {
                "unsafe_global_managed_dir"
            } else {
                "receipt_write_failed"
            };
            Err(CliUpdaterError::new(code, reason))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PreDownloadCommitment {
    link_path: PathBuf,
    scope: CliInstallScope,
    raw_target: PathBuf,
    canonical_target: PathBuf,
    committed_active_version: Option<String>,
    lstat_dev: u64,
    lstat_ino: u64,
    initial_status_kind: CliStatusKind,
    already_points_to_managed_current: bool,
    managed_current_raw_target: Option<PathBuf>,
    managed_current_dev: Option<u64>,
    managed_current_ino: Option<u64>,
    receipt_file_path: Option<PathBuf>,
    receipt_file_snapshot: ReceiptFileSnapshot,
    expected_bundled_canonical: Option<PathBuf>,
    expected_managed_canonical: Option<PathBuf>,
}

/// Captures and provenance-verifies the external CLI slot, managed `current` pointer, AND
/// on-disk receipt file together in ONE cohesive pass before any network download begins.
#[allow(clippy::too_many_arguments)]
fn capture_verified_pre_download_commitment(
    active_link: &Path,
    scope: CliInstallScope,
    initial_status_kind: CliStatusKind,
    scoped_managed_root: &Path,
    expected_sidecar_canonical: Option<&Path>,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    receipt_file_path: Option<PathBuf>,
) -> Result<PreDownloadCommitment, CliUpdaterError> {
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

    // Verify provenance directly on THIS exact snapshot (closes the gap between status
    // classification and snapshot capture).
    let scoped_current = managed_cli_current_link(scoped_managed_root);
    let mut expected_bundled_canonical = None;
    let mut expected_managed_canonical = None;
    let mut already_points_to_managed_current = false;
    let mut managed_current_raw_target = None;
    let mut managed_current_dev = None;
    let mut managed_current_ino = None;

    match initial_status_kind {
        CliStatusKind::InstalledBundled => {
            let Some(sidecar_canon) = expected_sidecar_canonical else {
                return Err(CliUpdaterError::new(
                    "sidecar_missing",
                    "Bundled Alibai sidecar path could not be verified before download.",
                ));
            };
            if canonical_target != sidecar_canon {
                return Err(CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to update {} because it no longer resolves to the bundled Alibai sidecar.",
                        active_link.display()
                    ),
                ));
            }
            expected_bundled_canonical = Some(sidecar_canon.to_path_buf());
        }
        CliStatusKind::InstalledStandalone => {
            let validated_managed = match scope {
                CliInstallScope::User => validate_managed_cli(Some(scoped_managed_root), false),
                CliInstallScope::Global => validate_global_managed_cli(
                    Some(scoped_managed_root),
                    global_ownership_policy,
                    false,
                ),
            }
            .ok_or_else(|| {
                CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to update {} because the managed standalone CLI could not be verified before download.",
                        active_link.display()
                    ),
                )
            })?;

            if canonical_target != validated_managed.canonical_bin {
                return Err(CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to update {} because it no longer resolves to the verified app-managed CLI.",
                        active_link.display()
                    ),
                ));
            }
            if raw_target != scoped_current {
                return Err(CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to update {} because it does not link directly to {}.",
                        active_link.display(),
                        scoped_current.display()
                    ),
                ));
            }

            let cur_meta = fs::symlink_metadata(&scoped_current).map_err(|err| {
                CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Managed CLI pointer {} could not be inspected before download: {err}",
                        scoped_current.display()
                    ),
                )
            })?;
            if !cur_meta.file_type().is_symlink() {
                return Err(CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Managed CLI pointer {} is not a symlink.",
                        scoped_current.display()
                    ),
                ));
            }
            #[cfg(unix)]
            let (cdev, cino) = {
                use std::os::unix::fs::MetadataExt;
                (cur_meta.dev(), cur_meta.ino())
            };
            #[cfg(not(unix))]
            let (cdev, cino) = (0u64, 0u64);

            let cur_raw = fs::read_link(&scoped_current).map_err(|err| {
                CliUpdaterError::new(
                    "broken_symlink",
                    format!(
                        "Managed CLI pointer {} could not be read before download: {err}",
                        scoped_current.display()
                    ),
                )
            })?;

            already_points_to_managed_current = true;
            managed_current_raw_target = Some(cur_raw);
            managed_current_dev = Some(cdev);
            managed_current_ino = Some(cino);
            expected_managed_canonical = Some(validated_managed.canonical_bin);
        }
        _ => {
            return Err(CliUpdaterError::new(
                "third_party_cli",
                format!(
                    "Refusing to update non-app-managed CLI at {}.",
                    active_link.display()
                ),
            ));
        }
    }

    let receipt_policy = match scope {
        CliInstallScope::Global => Some(global_ownership_policy),
        CliInstallScope::User => None,
    };
    let receipt_file_snapshot = match receipt_file_path.as_deref() {
        Some(path) => snapshot_receipt_file(path, receipt_policy)?,
        None => ReceiptFileSnapshot::Absent,
    };

    // Probe the effective active version directly from THIS exact committed canonical target
    // so version monotonicity is bound to the verified slot rather than a stale initial snapshot!
    let committed_active_version = probe_cli_version(&canonical_target);

    Ok(PreDownloadCommitment {
        link_path: active_link.to_path_buf(),
        scope,
        raw_target,
        canonical_target,
        committed_active_version,
        lstat_dev,
        lstat_ino,
        initial_status_kind,
        already_points_to_managed_current,
        managed_current_raw_target,
        managed_current_dev,
        managed_current_ino,
        receipt_file_path,
        receipt_file_snapshot,
        expected_bundled_canonical,
        expected_managed_canonical,
    })
}

fn verify_commitment_matches(
    commitment: &PreDownloadCommitment,
    scoped_managed_root: &Path,
    global_ownership_policy: &GlobalRootOwnershipPolicy,
    check_receipt: bool,
) -> Result<(), CliUpdaterError> {
    let meta = fs::symlink_metadata(&commitment.link_path).map_err(|_| {
        CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to modify {} because it disappeared or changed during the update.",
                commitment.link_path.display()
            ),
        )
    })?;
    if !meta.file_type().is_symlink() {
        return Err(CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because it was replaced by a non-symlink during the update.",
                commitment.link_path.display()
            ),
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != commitment.lstat_dev || meta.ino() != commitment.lstat_ino {
            return Err(CliUpdaterError::new(
                "slot_changed",
                format!(
                    "Refusing to overwrite {} because another process replaced the CLI link during the update.",
                    commitment.link_path.display()
                ),
            ));
        }
    }
    let current_raw = fs::read_link(&commitment.link_path).map_err(|_| {
        CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because its symlink target could not be verified.",
                commitment.link_path.display()
            ),
        )
    })?;
    if current_raw != commitment.raw_target {
        return Err(CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because its target changed during the update.",
                commitment.link_path.display()
            ),
        ));
    }
    let current_canon = fs::canonicalize(&commitment.link_path).map_err(|_| {
        CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because its resolved target changed during the update.",
                commitment.link_path.display()
            ),
        )
    })?;
    if current_canon != commitment.canonical_target {
        return Err(CliUpdaterError::new(
            "slot_changed",
            format!(
                "Refusing to overwrite {} because its resolved target changed during the update.",
                commitment.link_path.display()
            ),
        ));
    }

    match commitment.initial_status_kind {
        CliStatusKind::InstalledBundled => {
            if commitment.expected_bundled_canonical.as_deref() != Some(current_canon.as_path()) {
                return Err(CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to overwrite {} because it no longer resolves to the bundled Alibai sidecar.",
                        commitment.link_path.display()
                    ),
                ));
            }
        }
        CliStatusKind::InstalledStandalone => {
            let validated_managed = match commitment.scope {
                CliInstallScope::User => validate_managed_cli(Some(scoped_managed_root), false),
                CliInstallScope::Global => validate_global_managed_cli(
                    Some(scoped_managed_root),
                    global_ownership_policy,
                    false,
                ),
            }
            .ok_or_else(|| {
                CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to activate update because managed CLI provenance at {} changed during the update.",
                        scoped_managed_root.display()
                    ),
                )
            })?;
            if commitment.expected_managed_canonical.as_deref()
                != Some(validated_managed.canonical_bin.as_path())
            {
                return Err(CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to activate update because {} changed during the update.",
                        scoped_managed_root.display()
                    ),
                ));
            }
        }
        _ => {
            return Err(CliUpdaterError::new(
                "slot_changed",
                "Refusing to update non-app-managed CLI.",
            ));
        }
    }

    if commitment.already_points_to_managed_current {
        let scoped_current = managed_cli_current_link(scoped_managed_root);
        let cur_meta = fs::symlink_metadata(&scoped_current).map_err(|_| {
            CliUpdaterError::new(
                "slot_changed",
                format!(
                    "Refusing to activate update because {} disappeared during the update.",
                    scoped_current.display()
                ),
            )
        })?;
        if !cur_meta.file_type().is_symlink() {
            return Err(CliUpdaterError::new(
                "slot_changed",
                format!(
                    "Refusing to activate update because {} changed during the update.",
                    scoped_current.display()
                ),
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if Some(cur_meta.dev()) != commitment.managed_current_dev
                || Some(cur_meta.ino()) != commitment.managed_current_ino
            {
                return Err(CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to activate update because {} was replaced during the update.",
                        scoped_current.display()
                    ),
                ));
            }
        }
        let current_ptr_raw = fs::read_link(&scoped_current).ok();
        if current_ptr_raw.as_deref() != commitment.managed_current_raw_target.as_deref() {
            return Err(CliUpdaterError::new(
                "slot_changed",
                format!(
                    "Refusing to activate update because {} changed during the update.",
                    scoped_current.display()
                ),
            ));
        }
    }

    if check_receipt {
        if let Some(ref receipt_path) = commitment.receipt_file_path {
            let receipt_policy = match commitment.scope {
                CliInstallScope::Global => Some(global_ownership_policy),
                CliInstallScope::User => None,
            };
            let actual = snapshot_receipt_file(receipt_path, receipt_policy).map_err(|_| {
                CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to activate update because CLI receipt {} changed during the update.",
                        receipt_path.display()
                    ),
                )
            })?;
            if actual != commitment.receipt_file_snapshot {
                return Err(CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to activate update because CLI receipt {} changed externally during the update.",
                        receipt_path.display()
                    ),
                ));
            }
        }
    }

    Ok(())
}

fn check_monotonic_version_against(
    target_version: &str,
    active_version: Option<&str>,
) -> Result<(), CliUpdaterError> {
    let Some(active) = active_version else {
        return Ok(());
    };
    if is_newer_cli_version(target_version, Some(active))? {
        return Ok(());
    }
    let target_sv = parse_strict_stable_version(target_version).map_err(|_| {
        CliUpdaterError::new(
            "invalid_manifest",
            format!("Invalid target CLI version '{target_version}'."),
        )
    })?;
    let active_sv = parse_strict_stable_version(active).ok();
    if active_sv.is_some_and(|cur| target_sv < cur) {
        return Err(CliUpdaterError::new(
            "downgrade_rejected",
            format!(
                "Refusing to downgrade Alibai CLI from active v{active} to older v{target_version}."
            ),
        ));
    }
    Err(CliUpdaterError::new(
        "already_up_to_date",
        format!("Alibai CLI v{active} is already up to date."),
    ))
}

/// Resolves the live active version directory name (if any) currently pointed to by `managed_current`.
fn resolve_live_managed_version_dir_name(managed_root: &Path) -> Option<String> {
    let validated = validate_managed_cli(Some(managed_root), false)?;
    let versions_dir = managed_cli_versions_dir(managed_root);
    let vc = fs::canonicalize(&versions_dir).ok()?;
    let bc = fs::canonicalize(&validated.canonical_bin).ok()?;
    let rel = bc.strip_prefix(&vc).ok()?;
    match rel.components().next()? {
        Component::Normal(v) => Some(v.to_string_lossy().into_owned()),
        _ => None,
    }
}

/// Enforces strict monotonic version upgrade under the exclusive scope lock against the live
/// active binary on disk AND (when `check_managed_current` is true) any live managed `current`
/// version directory & immutable metadata.
fn enforce_monotonic_upgrade_under_lock(
    active_link: &Path,
    user_managed_root: &Path,
    committed_active_version: Option<&str>,
    target_version: &str,
    check_managed_current: bool,
) -> Result<(), CliUpdaterError> {
    check_monotonic_version_against(target_version, committed_active_version)?;

    if let Ok(live_canon) = fs::canonicalize(active_link) {
        if let Some(live_probed) = probe_cli_version(&live_canon) {
            check_monotonic_version_against(target_version, Some(live_probed.as_str()))?;
        }
    }

    if check_managed_current {
        if let Some(live_dir_ver) = resolve_live_managed_version_dir_name(user_managed_root) {
            if parse_strict_stable_version(&live_dir_ver).is_ok() {
                check_monotonic_version_against(target_version, Some(live_dir_ver.as_str()))?;
            }
            let ver_dir = managed_cli_versions_dir(user_managed_root).join(&live_dir_ver);
            if let Some(meta) = load_managed_version_metadata(&ver_dir, None) {
                check_monotonic_version_against(target_version, Some(meta.version.as_str()))?;
            }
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
    let user_effective_receipt_path: Option<PathBuf> = ctx
        .receipt_path_override
        .map(Path::to_path_buf)
        .or_else(|| {
            if ctx.save_receipt_to_config {
                cli_install_receipt_path()
            } else {
                None
            }
        });

    // 1. Inspect current CLI status (reconciling any user-scope post-flip crash drift including
    //    both `state.json` AND `receipt.json` before capturing commitment) and strictly enforce
    //    provenance ownership BEFORE downloading.
    let initial_status = inspect_cli_status_with_roots_and_receipt_path(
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
        user_effective_receipt_path.as_deref(),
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

    // Global-scope pre-flight guarantees BEFORE downloading or mutating anything:
    // - Never point global `/usr/local/bin/alibai` at user-writable Application Support
    // - Guarantee POSIX uid/mode AND macOS ACL safety across EVERY directory in BOTH
    //   the external global slot ancestor chain AND the global managed path tree
    // - Require administrator elevation on EVERY global standalone update
    let validated_global_root_opt = if scope == CliInstallScope::Global {
        let validated_link =
            validate_elevated_link_path_with_policy(&active_link, ctx.allow_elevated_override_for_qa)
                .map_err(|reason| {
                    CliUpdaterError::new(
                        "unsafe_global_managed_dir",
                        format!(
                            "Cannot update global CLI safely: {reason}. Your existing global CLI was left unchanged."
                        ),
                    )
                })?;
        verify_global_link_path_safe(&validated_link, &ctx.global_ownership_policy).map_err(
            |reason| {
                CliUpdaterError::new(
                    "unsafe_global_managed_dir",
                    format!(
                        "Refusing global CLI update because the global command path is unsafe: {reason} Your existing global CLI was left unchanged."
                    ),
                )
            },
        )?;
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
        verify_global_managed_tree_safe(&validated_global_root, None, &ctx.global_ownership_policy)
            .map_err(|reason| {
                let code = if reason.to_ascii_lowercase().contains("metadata") {
                    "state_write_failed"
                } else {
                    "unsafe_global_managed_dir"
                };
                CliUpdaterError::new(
                    code,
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
        Some(validated_global_root)
    } else {
        None
    };

    let commitment_receipt_path = match scope {
        CliInstallScope::User => user_effective_receipt_path.clone(),
        CliInstallScope::Global => validated_global_root_opt
            .as_deref()
            .map(managed_cli_receipt_path),
    };

    // Single-pass pre-download provenance + slot + receipt commitment BEFORE any network call!
    let expected_sidecar_canon = initial_status.bundled_path.as_deref().map(Path::new);
    let effective_scoped_root = validated_global_root_opt
        .as_deref()
        .unwrap_or(scoped_managed_root);
    let commitment = capture_verified_pre_download_commitment(
        &active_link,
        scope,
        initial_status.status,
        effective_scoped_root,
        expected_sidecar_canon,
        &ctx.global_ownership_policy,
        commitment_receipt_path,
    )?;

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

    let effective_committed_active_version = commitment
        .committed_active_version
        .as_deref()
        .or(initial_status.active_version.as_deref());

    // Post-flip crash recovery on same-version retry: if the external command is ALREADY live on
    // `manifest.version` (published to `<managed_root>/current` with verified immutable metadata),
    // but `state.json` and/or `receipt.json` is missing or stale due to a crash right after flip,
    // recover both metadata files cleanly (with admin elevation for global scope, or under the
    // user scope lock for user scope) instead of leaving metadata permanently broken!
    if initial_status.status == CliStatusKind::InstalledStandalone
        && commitment.already_points_to_managed_current
        && effective_committed_active_version == Some(version_dir_name.as_str())
    {
        if scope == CliInstallScope::Global {
            let validated_global_root = validated_global_root_opt
                .as_deref()
                .unwrap_or(ctx.global_managed_root);
            if global_managed_metadata_needs_recovery(
                validated_global_root,
                &active_link,
                &ctx.global_ownership_policy,
            ) {
                let shell_cmd = build_elevated_global_cli_reconcile_shell_command(
                    &active_link,
                    validated_global_root,
                    &ctx.global_ownership_policy,
                    ctx.allow_elevated_override_for_qa,
                )
                .map_err(|reason| CliUpdaterError::new("state_write_failed", reason))?;
                match run_elevated(&shell_cmd) {
                    ElevatedExecResult::Canceled => {
                        return Err(CliUpdaterError {
                            code: "auth_canceled",
                            message: "Administrator authorization was canceled. Global CLI metadata was not modified.".to_owned(),
                            manual_command: None,
                            auth_canceled: true,
                            permission_denied: false,
                        });
                    }
                    ElevatedExecResult::Failed(reason) => {
                        return Err(CliUpdaterError::new("state_write_failed", reason));
                    }
                    ElevatedExecResult::Succeeded => {}
                }
                if global_managed_metadata_needs_recovery(
                    validated_global_root,
                    &active_link,
                    &ctx.global_ownership_policy,
                ) {
                    return Err(CliUpdaterError::new(
                        "verification_failed",
                        "Elevated global CLI metadata recovery completed, but state or receipt could not be verified.",
                    ));
                }
                let refreshed_global_receipt = load_global_cli_install_receipt_with_policy(
                    validated_global_root,
                    &ctx.global_ownership_policy,
                )
                .ok()
                .flatten();
                let refreshed_status = inspect_cli_status_with_roots_and_receipt_path(
                    ctx.target_link,
                    ctx.sidecar_bin,
                    ctx.path_dirs,
                    ctx.extra_dirs,
                    ctx.home,
                    Some(ctx.user_managed_root),
                    Some(validated_global_root),
                    &ctx.global_ownership_policy,
                    ctx.receipt,
                    refreshed_global_receipt.as_ref().or(ctx.global_receipt),
                    user_effective_receipt_path.as_deref(),
                    ctx.is_admin_user,
                    true,
                );
                return Ok((version_dir_name, refreshed_status));
            }
        } else if user_managed_metadata_needs_recovery(
            ctx.user_managed_root,
            &active_link,
            user_effective_receipt_path.as_deref(),
        ) {
            let _scope_lock = ScopeFileLock::acquire(ctx.user_managed_root)
                .map_err(|reason| CliUpdaterError::new("install_failed", reason))?;
            reconcile_user_managed_scope_full(
                ctx.user_managed_root,
                Some(&active_link),
                user_effective_receipt_path.as_deref(),
                true,
                true,
            );
            let refreshed_user_receipt = user_effective_receipt_path
                .as_deref()
                .and_then(load_cli_install_receipt_from_path);
            let refreshed_status = inspect_cli_status_with_roots_and_receipt_path(
                ctx.target_link,
                ctx.sidecar_bin,
                ctx.path_dirs,
                ctx.extra_dirs,
                ctx.home,
                Some(ctx.user_managed_root),
                Some(ctx.global_managed_root),
                &ctx.global_ownership_policy,
                refreshed_user_receipt.as_ref().or(ctx.receipt),
                ctx.global_receipt,
                user_effective_receipt_path.as_deref(),
                ctx.is_admin_user,
                true,
            );
            return Ok((version_dir_name, refreshed_status));
        }
    }

    check_monotonic_version_against(&manifest.version, effective_committed_active_version)?;

    // 3. Prepare isolated private user-space staging OUTSIDE any managed CLI root (0700;
    //    auto-cleaned on drop) so ZERO writes touch `user_managed_root` before acquiring the
    //    verified scope lock and concurrent uninstalls cannot disrupt downloads/extraction!
    let staging = StagingGuard::new_isolated()?;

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

    // 6. Safely extract into staging directory & verify Mach-O slices/minos/codesign/TeamID + exact `--version`.
    let extracted_dir = staging.path().join("extracted");
    let staged_bin = extract_verified_archive(&archive_bytes, &extracted_dir)?;
    let manifest_min_macos = manifest.min_macos_version.as_deref().unwrap_or("");
    verify_staged_binary(
        &staged_bin,
        &version_dir_name,
        manifest_min_macos,
        ctx.host_macos_version,
        &ctx.verification_mode,
    )?;
    let staged_bin_bytes = fs::read(&staged_bin).map_err(|err| {
        CliUpdaterError::new(
            "verification_failed",
            format!("Failed to read verified staged CLI binary for digest: {err}"),
        )
    })?;
    let actual_binary_sha256 = compute_sha256_hex(&staged_bin_bytes);
    let installed_at = now_iso_utc();

    // 7. Pre-publish re-check #1: verify external slot, managed pointer, provenance, AND receipt
    //    STILL match the pre-download commitment!
    verify_commitment_matches(
        &commitment,
        effective_scoped_root,
        &ctx.global_ownership_policy,
        true,
    )?;

    on_phase(
        CliUpdaterPhase::Installing,
        archive_bytes.len() as u64,
        Some(archive_bytes.len() as u64),
    );

    // 8A. Global scope: install into root-owned global managed directory via hardened elevated script!
    if scope == CliInstallScope::Global {
        let validated_link =
            validate_elevated_link_path_with_policy(&active_link, ctx.allow_elevated_override_for_qa)
                .map_err(|reason| {
                    CliUpdaterError::new(
                        "unsafe_global_managed_dir",
                        format!(
                            "Cannot update global CLI safely: {reason}. Your existing global CLI was left unchanged."
                        ),
                    )
                })?;
        verify_global_link_path_safe(&validated_link, &ctx.global_ownership_policy).map_err(
            |reason| {
                CliUpdaterError::new(
                    "unsafe_global_managed_dir",
                    format!(
                        "Refusing global CLI update because the global command path is unsafe: {reason} Your existing global CLI was left unchanged."
                    ),
                )
            },
        )?;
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
        verify_global_managed_tree_safe(
            &validated_global_root,
            Some(&version_dir_name),
            &ctx.global_ownership_policy,
        )
        .map_err(|reason| {
            let code = if reason.to_ascii_lowercase().contains("metadata") {
                "state_write_failed"
            } else {
                "unsafe_global_managed_dir"
            };
            CliUpdaterError::new(
                code,
                format!(
                    "Refusing global CLI update because the root-owned managed directory is unsafe: {reason} Your existing global CLI was left unchanged."
                ),
            )
        })?;

        // Write verified raw tarball to user-private staging file and record its exact (dev, ino, size);
        // the elevated boundary opens it with O_RDONLY|O_NOFOLLOW|O_NONBLOCK, verifies fstat S_ISREG,
        // dev/ino identity, hard byte cap, and single-stream SHA-256 BEFORE extracting!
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
        let staged_archive_meta = fs::symlink_metadata(&staged_archive_path).map_err(|err| {
            CliUpdaterError::new(
                "staging_failed",
                format!("Failed to inspect staged CLI archive metadata: {err}"),
            )
        })?;
        #[cfg(unix)]
        let (expected_archive_dev, expected_archive_ino) = {
            use std::os::unix::fs::MetadataExt;
            (staged_archive_meta.dev(), staged_archive_meta.ino())
        };
        #[cfg(not(unix))]
        let (expected_archive_dev, expected_archive_ino) = (0u64, 0u64);
        let expected_archive_size = archive_bytes.len() as u64;

        let version_metadata_json = serialize_version_metadata_json(
            &version_dir_name,
            &actual_sha256,
            &actual_binary_sha256,
            &installed_at,
        )?;
        let state_json = serialize_managed_state_json(
            &version_dir_name,
            &actual_sha256,
            &actual_binary_sha256,
            &installed_at,
        )?;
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

        let expected_current = if commitment.already_points_to_managed_current {
            Some(ExpectedSymlinkIdentity {
                raw_target: commitment
                    .managed_current_raw_target
                    .as_deref()
                    .ok_or_else(|| {
                        CliUpdaterError::new(
                            "slot_changed",
                            "Missing expected managed current symlink target.",
                        )
                    })?,
                dev: commitment.managed_current_dev.unwrap_or(0),
                ino: commitment.managed_current_ino.unwrap_or(0),
            })
        } else {
            None
        };
        let expected_receipt = match &commitment.receipt_file_snapshot {
            ReceiptFileSnapshot::Absent => ExpectedReceiptState::Absent,
            ReceiptFileSnapshot::Present { dev, ino, sha256 } => ExpectedReceiptState::Present {
                dev: *dev,
                ino: *ino,
                sha256: sha256.as_str(),
            },
        };
        let expected_active_ver = effective_committed_active_version.unwrap_or("");

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let unique_suffix = format!("{}-{nanos}", std::process::id());
        let shell_cmd = build_elevated_global_cli_update_shell_command(
            &ElevatedGlobalCliUpdateRequest {
                active_link: &active_link,
                expected_link: ExpectedSymlinkIdentity {
                    raw_target: &commitment.raw_target,
                    dev: commitment.lstat_dev,
                    ino: commitment.lstat_ino,
                },
                already_points_to_managed_current: commitment.already_points_to_managed_current,
                expected_current,
                expected_receipt,
                expected_active_version: expected_active_ver,
                global_managed_root: &validated_global_root,
                staged_archive_path: &staged_archive_path,
                expected_archive_dev,
                expected_archive_ino,
                expected_archive_size,
                max_archive_bytes: MAX_ARCHIVE_BYTES,
                expected_archive_sha256: &actual_sha256,
                expected_binary_sha256: &actual_binary_sha256,
                version_dir_name: &version_dir_name,
                version_metadata_json_content: &version_metadata_json,
                state_json_content: &state_json,
                receipt_json_content: &receipt_json,
                unique_suffix: &unique_suffix,
                allow_override_for_qa: ctx.allow_elevated_override_for_qa,
                ownership_policy: &ctx.global_ownership_policy,
            },
        )
        .map_err(|reason| {
            let code = if reason.to_ascii_lowercase().contains("metadata") {
                "state_write_failed"
            } else {
                "unsafe_global_managed_dir"
            };
            CliUpdaterError::new(
                code,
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
                let code = if lower.contains("downgrade") {
                    "downgrade_rejected"
                } else if lower.contains("changed before")
                    || lower.contains("changed during")
                    || lower.contains("refusing to overwrite")
                {
                    "slot_changed"
                } else if lower.contains("sha-256 mismatch") {
                    "checksum_mismatch"
                } else if lower.contains("staged archive")
                    || lower.contains("extracted cli archive")
                    || lower.contains("symlink entry")
                    || lower.contains("hardlinked file")
                    || lower.contains("non-regular entry")
                {
                    "invalid_archive"
                } else if lower.contains("unsafe global")
                    || lower.contains("unsafe extracted")
                    || lower.contains("not a real directory")
                    || lower.contains("macos acl")
                {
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

        let refreshed_global_receipt = load_global_cli_install_receipt_with_policy(
            &validated_global_root,
            &ctx.global_ownership_policy,
        )
        .ok()
        .flatten();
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
    // Write immutable per-version metadata INSIDE `extracted_dir` BEFORE acquiring lock & promoting!
    write_immutable_version_metadata(
        &extracted_dir,
        &version_dir_name,
        &actual_sha256,
        &actual_binary_sha256,
        &installed_at,
    )?;

    // Acquire cross-process exclusive scope lock BEFORE mutating anything in `user_managed_root`!
    let _scope_lock = ScopeFileLock::acquire(ctx.user_managed_root).map_err(|reason| {
        CliUpdaterError::new("install_failed", reason)
    })?;

    // Reconcile pending post-swap recovery, stale temp files, and (only when `current` is already
    // published to `active_link`) `state.json` drift under the lock, WITHOUT mutating live
    // `receipt.json` before `verify_commitment_matches(..., true)`.
    reconcile_user_managed_scope_full(
        ctx.user_managed_root,
        if commitment.already_points_to_managed_current {
            Some(active_link.as_path())
        } else {
            None
        },
        None,
        false,
        true,
    );

    // Fail-closed: if an unresolved `.pending-swap.json` journal still exists after recovery,
    // abort immediately with zero further mutations so the journal and its preserved temp entry
    // are never deleted or overwritten!
    if fs::symlink_metadata(managed_cli_pending_swap_path(ctx.user_managed_root)).is_ok() {
        return Err(CliUpdaterError::new(
            "pending_swap_unresolved",
            format!(
                "An unresolved swap recovery journal exists at {}; preserving recovery files untouched.",
                managed_cli_pending_swap_path(ctx.user_managed_root).display()
            ),
        ));
    }

    // Re-verify FULL pre-download commitment (slot + current + provenance + receipt) AND strict
    // monotonic version upgrade INSIDE the exclusive lock before touching versions/ or symlinks!
    verify_commitment_matches(
        &commitment,
        ctx.user_managed_root,
        &ctx.global_ownership_policy,
        true,
    )?;
    enforce_monotonic_upgrade_under_lock(
        &active_link,
        ctx.user_managed_root,
        effective_committed_active_version,
        &version_dir_name,
        commitment.already_points_to_managed_current,
    )?;

    let versions_dir = managed_cli_versions_dir(ctx.user_managed_root);
    ensure_private_real_dir(&versions_dir)?;
    let managed_current = managed_cli_current_link(ctx.user_managed_root);
    let final_version_dir = versions_dir.join(&version_dir_name);
    let final_bin = final_version_dir.join("bin").join("alibai");

    let mut prev_current_target = fs::read_link(&managed_current).ok();
    let effective_receipt_path = user_effective_receipt_path;

    // Validate & pre-stage derived `state.json` and `receipt.json` mirror temp files BEFORE
    // promoting or flipping any symlink, WITHOUT mutating the live `state.json`/`receipt.json`
    // yet so `check_receipt = true` stays intact right up to the single atomic publish point!
    let (staged_state_tmp, state_path) = stage_managed_state_file(
        ctx.user_managed_root,
        &version_dir_name,
        &actual_sha256,
        &actual_binary_sha256,
        &installed_at,
    )?;
    let staged_receipt_tmp: Option<PathBuf> = match effective_receipt_path.as_deref() {
        Some(rpath) => match stage_receipt_file(rpath, &active_link, &managed_current) {
            Ok(tmp) => Some(tmp),
            Err(err) => {
                let _ = fs::remove_file(&staged_state_tmp);
                return Err(err);
            }
        },
        None => None,
    };

    let cleanup_staged_mirrors = || {
        let _ = fs::remove_file(&staged_state_tmp);
        if let Some(ref rtmp) = staged_receipt_tmp {
            let _ = fs::remove_file(rtmp);
        }
    };

    // NEVER delete or overwrite a live version directory!
    // During an interrupted first transition retry (`!commitment.already_points_to_managed_current`),
    // external `active_link` still points to the bundled CLI while internal `managed_current` may
    // point to an unpublished `final_version_dir`. Verify `active_link` does NOT reference
    // `final_version_dir` (nor `managed_current`), detach the unpublished `managed_current` if
    // needed, and cleanly install the verified release!
    if fs::symlink_metadata(&final_version_dir).is_ok() {
        if commitment.already_points_to_managed_current {
            if is_version_dir_referenced(&final_version_dir, &managed_current, &active_link) {
                cleanup_staged_mirrors();
                return Err(CliUpdaterError::new(
                    "already_up_to_date",
                    format!("Alibai CLI v{version_dir_name} is already active."),
                ));
            }
        } else {
            if is_version_dir_referenced_by_link(&final_version_dir, &active_link)
                || fs::read_link(&active_link).ok().as_deref() == Some(managed_current.as_path())
            {
                cleanup_staged_mirrors();
                return Err(CliUpdaterError::new(
                    "slot_changed",
                    format!(
                        "Refusing to overwrite version directory {} referenced by active CLI link.",
                        final_version_dir.display()
                    ),
                ));
            }
            if is_version_dir_referenced_by_link(&final_version_dir, &managed_current) {
                if let Err(err) = fs::remove_file(&managed_current) {
                    cleanup_staged_mirrors();
                    return Err(CliUpdaterError::new(
                        "install_failed",
                        format!(
                            "Failed to detach unpublished managed CLI pointer {}: {err}",
                            managed_current.display()
                        ),
                    ));
                }
                prev_current_target = None;
            }
        }
        remove_version_dir_if_unreferenced(&final_version_dir, &managed_current, &active_link);
        if fs::symlink_metadata(&final_version_dir).is_ok() {
            cleanup_staged_mirrors();
            return Err(CliUpdaterError::new(
                "slot_changed",
                format!(
                    "Refusing to overwrite referenced version directory {}.",
                    final_version_dir.display()
                ),
            ));
        }
    }

    if let Err(err) = promote_extracted_dir_under_lock(&extracted_dir, &versions_dir, &final_version_dir) {
        cleanup_staged_mirrors();
        return Err(err);
    }

    let rollback_user_unpublished = |restore_current: bool| {
        cleanup_staged_mirrors();
        if restore_current {
            if let Some(ref prev) = prev_current_target {
                let _ = replace_symlink_atomic(prev, &managed_current);
            } else {
                let _ = fs::remove_file(&managed_current);
            }
        }
        remove_version_dir_if_unreferenced(&final_version_dir, &managed_current, &active_link);
    };

    let swap_nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    let (published_dev, published_ino, initial_current_id) =
        if !commitment.already_points_to_managed_current {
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
            let staged_cur_id: Option<(u64, u64)> =
                fs::symlink_metadata(&managed_current).ok().and_then(|meta| {
                    if meta.file_type().is_symlink()
                        && fs::read_link(&managed_current).ok().as_deref()
                            == Some(final_bin.as_path())
                    {
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::MetadataExt;
                            Some((meta.dev(), meta.ino()))
                        }
                        #[cfg(not(unix))]
                        {
                            Some((0, 0))
                        }
                    } else {
                        None
                    }
                });

            // Step U2: stage temp symlink next to `active_link`.
            let link_parent = match active_link.parent() {
                Some(p) => p,
                None => {
                    rollback_user_unpublished(true);
                    return Err(CliUpdaterError::new(
                        "install_failed",
                        "Active CLI link has no parent directory.",
                    ));
                }
            };
            let tmp_link = link_parent.join(format!(
                ".alibai-link-tmp-{}-{swap_nanos}",
                std::process::id()
            ));
            #[cfg(unix)]
            let tmp_link_res = std::os::unix::fs::symlink(&managed_current, &tmp_link);
            #[cfg(not(unix))]
            let tmp_link_res: std::io::Result<()> = Err(std::io::Error::new(
                ErrorKind::Unsupported,
                "Symlinks are only supported on Unix",
            ));
            if let Err(err) = tmp_link_res {
                rollback_user_unpublished(true);
                return Err(CliUpdaterError::new(
                    "install_failed",
                    format!("Failed to stage link {}: {err}", active_link.display()),
                ));
            }

            // Step U3: final pre-publish verification (slot + provenance + untouched receipt WITH
            //          check_receipt=true + monotonic version) immediately before lossless atomic swap!
            if let Err(err) = verify_commitment_matches(
                &commitment,
                ctx.user_managed_root,
                &ctx.global_ownership_policy,
                true,
            ) {
                let _ = fs::remove_file(&tmp_link);
                rollback_user_unpublished(true);
                return Err(err);
            }
            if let Err(err) = enforce_monotonic_upgrade_under_lock(
                &active_link,
                ctx.user_managed_root,
                effective_committed_active_version,
                &version_dir_name,
                false,
            ) {
                let _ = fs::remove_file(&tmp_link);
                rollback_user_unpublished(true);
                return Err(err);
            }

            // Step U4: SINGLE ATOMIC PUBLISH POINT using lossless macOS `renamex_np(..., RENAME_SWAP)`
            //          with pre-swap journal recovery (ZERO plain `rename()` fallback!).
            match swap_verified_symlink_lossless(
                ctx.user_managed_root,
                &tmp_link,
                &active_link,
                &managed_current,
                commitment.lstat_dev,
                commitment.lstat_ino,
                &commitment.raw_target,
                prev_current_target.as_deref(),
            ) {
                Ok((dev, ino)) => (dev, ino, staged_cur_id),
                Err(err) => {
                    let has_unresolved_journal =
                        fs::symlink_metadata(managed_cli_pending_swap_path(ctx.user_managed_root))
                            .is_ok();
                    if err.code != "simulated_post_swap_crash" && !has_unresolved_journal {
                        rollback_user_unpublished(true);
                    } else {
                        cleanup_staged_mirrors();
                    }
                    return Err(err);
                }
            }
        } else {
            // Existing user-scope standalone upgrade (v1 -> v2):
            // Step S1: stage temp symlink next to `managed_current`.
            let tmp_current = ctx.user_managed_root.join(format!(
                ".current-tmp-{}-{swap_nanos}",
                std::process::id()
            ));
            #[cfg(unix)]
            let tmp_cur_res = std::os::unix::fs::symlink(&final_bin, &tmp_current);
            #[cfg(not(unix))]
            let tmp_cur_res: std::io::Result<()> = Err(std::io::Error::new(
                ErrorKind::Unsupported,
                "Symlinks are only supported on Unix",
            ));
            if let Err(err) = tmp_cur_res {
                rollback_user_unpublished(false);
                return Err(CliUpdaterError::new(
                    "install_failed",
                    format!(
                        "Failed to stage managed CLI pointer {}: {err}",
                        managed_current.display()
                    ),
                ));
            }

            // Step S2: final pre-publish verification (slot + current + untouched receipt WITH
            //          check_receipt=true + monotonic version) immediately before atomic swap!
            if let Err(err) = verify_commitment_matches(
                &commitment,
                ctx.user_managed_root,
                &ctx.global_ownership_policy,
                true,
            ) {
                let _ = fs::remove_file(&tmp_current);
                rollback_user_unpublished(false);
                return Err(err);
            }
            if let Err(err) = enforce_monotonic_upgrade_under_lock(
                &active_link,
                ctx.user_managed_root,
                effective_committed_active_version,
                &version_dir_name,
                true,
            ) {
                let _ = fs::remove_file(&tmp_current);
                rollback_user_unpublished(false);
                return Err(err);
            }

            // Step S3: SINGLE ATOMIC PUBLISH POINT flipping `current` -> `versions/<new>/bin/alibai`
            //          (which already carries immutable `versions/<new>/metadata.json`!).
            let expected_cur_raw = commitment
                .managed_current_raw_target
                .as_deref()
                .unwrap_or_else(|| Path::new(""));
            match swap_verified_symlink_lossless(
                ctx.user_managed_root,
                &tmp_current,
                &managed_current,
                &final_bin,
                commitment.managed_current_dev.unwrap_or(0),
                commitment.managed_current_ino.unwrap_or(0),
                expected_cur_raw,
                prev_current_target.as_deref(),
            ) {
                Ok((dev, ino)) => (dev, ino, None),
                Err(err) => {
                    let has_unresolved_journal =
                        fs::symlink_metadata(managed_cli_pending_swap_path(ctx.user_managed_root))
                            .is_ok();
                    if err.code != "simulated_post_swap_crash" && !has_unresolved_journal {
                        rollback_user_unpublished(false);
                    } else {
                        cleanup_staged_mirrors();
                    }
                    return Err(err);
                }
            }
        };

    // 9. Post-swap verification on the live active link BEFORE finalizing derived mirrors!
    //    Any executable resolution failure, invalid/non-executable binary, or active-link
    //    mismatch routes through the EXACT SAME identity-proven lossless rollback path, while
    //    deferring `state.json` & `receipt.json` writes until verification succeeds!
    #[cfg(test)]
    run_test_pre_post_verify_hook(&active_link, &managed_current);

    let post_verify_error: Option<String> = match fs::symlink_metadata(&final_bin) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => {
            match fs::canonicalize(&final_bin) {
                Ok(final_bin_canon) => {
                    if !final_bin_canon.is_file() || !is_executable_file(&final_bin_canon) {
                        Some(format!(
                            "Activated CLI binary at {} is not a valid executable file.",
                            final_bin.display()
                        ))
                    } else if !points_to_canonical_target(&active_link, &final_bin_canon) {
                        Some(format!(
                            "Activated CLI at {} did not resolve to the newly installed binary.",
                            active_link.display()
                        ))
                    } else {
                        None
                    }
                }
                Err(err) => Some(format!(
                    "Failed to canonicalize activated CLI binary: {err}"
                )),
            }
        }
        Ok(_) => Some(format!(
            "Activated CLI binary at {} is not a regular file.",
            final_bin.display()
        )),
        Err(err) => Some(format!(
            "Failed to inspect activated CLI binary {}: {err}",
            final_bin.display()
        )),
    };

    if let Some(verify_err_msg) = post_verify_error {
        cleanup_staged_mirrors();
        // NEVER overwrite or delete anything if an unresolved `.pending-swap.json` exists,
        // and NEVER roll back a slot (external OR internal `current`) unless its exact
        // `(dev, ino, target)` identity is positively proven AND rollback uses lossless
        // `swap_verified_symlink_lossless` (ZERO plain rename)!
        let has_unresolved_journal =
            fs::symlink_metadata(managed_cli_pending_swap_path(ctx.user_managed_root)).is_ok();
        if !has_unresolved_journal {
            let rb_nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            if !commitment.already_points_to_managed_current {
                if symlink_matches_identity(
                    &active_link,
                    published_dev,
                    published_ino,
                    &managed_current,
                ) {
                    if let Some(link_parent) = active_link.parent() {
                        let rb_tmp = link_parent.join(format!(
                            ".alibai-link-tmp-rb-{}-{rb_nanos}",
                            std::process::id()
                        ));
                        #[cfg(unix)]
                        let rb_stage_ok =
                            std::os::unix::fs::symlink(&commitment.raw_target, &rb_tmp).is_ok();
                        #[cfg(not(unix))]
                        let rb_stage_ok = false;
                        if rb_stage_ok {
                            let rb_res = swap_verified_symlink_lossless(
                                ctx.user_managed_root,
                                &rb_tmp,
                                &active_link,
                                &commitment.raw_target,
                                published_dev,
                                published_ino,
                                &managed_current,
                                None,
                            );
                            if rb_res.is_ok()
                                && fs::symlink_metadata(managed_cli_pending_swap_path(
                                    ctx.user_managed_root,
                                ))
                                .is_err()
                                && points_to_canonical_target(
                                    &active_link,
                                    &commitment.canonical_target,
                                )
                            {
                                if let Some((cur_dev, cur_ino)) = initial_current_id {
                                    if symlink_matches_identity(
                                        &managed_current,
                                        cur_dev,
                                        cur_ino,
                                        &final_bin,
                                    ) {
                                        if let Some(ref prev) = prev_current_target {
                                            let cur_rb_tmp = ctx.user_managed_root.join(format!(
                                                ".current-tmp-rb-{}-{rb_nanos}",
                                                std::process::id()
                                            ));
                                            #[cfg(unix)]
                                            let cur_rb_stage_ok =
                                                std::os::unix::fs::symlink(prev, &cur_rb_tmp)
                                                    .is_ok();
                                            #[cfg(not(unix))]
                                            let cur_rb_stage_ok = false;
                                            if cur_rb_stage_ok {
                                                let _ = swap_verified_symlink_lossless(
                                                    ctx.user_managed_root,
                                                    &cur_rb_tmp,
                                                    &managed_current,
                                                    prev,
                                                    cur_dev,
                                                    cur_ino,
                                                    &final_bin,
                                                    None,
                                                );
                                            }
                                        } else {
                                            let _ = fs::remove_file(&managed_current);
                                        }
                                    }
                                }
                                if fs::symlink_metadata(managed_cli_pending_swap_path(
                                    ctx.user_managed_root,
                                ))
                                .is_err()
                                {
                                    remove_version_dir_if_unreferenced(
                                        &final_version_dir,
                                        &managed_current,
                                        &active_link,
                                    );
                                }
                            }
                        }
                    }
                }
            } else if let Some(ref prev) = prev_current_target {
                if symlink_matches_identity(
                    &managed_current,
                    published_dev,
                    published_ino,
                    &final_bin,
                ) {
                    let rb_tmp = ctx.user_managed_root.join(format!(
                        ".current-tmp-rb-{}-{rb_nanos}",
                        std::process::id()
                    ));
                    #[cfg(unix)]
                    let rb_stage_ok = std::os::unix::fs::symlink(prev, &rb_tmp).is_ok();
                    #[cfg(not(unix))]
                    let rb_stage_ok = false;
                    if rb_stage_ok {
                        let rb_res = swap_verified_symlink_lossless(
                            ctx.user_managed_root,
                            &rb_tmp,
                            &managed_current,
                            prev,
                            published_dev,
                            published_ino,
                            &final_bin,
                            None,
                        );
                        if rb_res.is_ok()
                            && fs::symlink_metadata(managed_cli_pending_swap_path(
                                ctx.user_managed_root,
                            ))
                            .is_err()
                        {
                            reconcile_user_managed_scope_full(
                                ctx.user_managed_root,
                                Some(&active_link),
                                effective_receipt_path.as_deref(),
                                effective_receipt_path.is_some(),
                                true,
                            );
                            remove_version_dir_if_unreferenced(
                                &final_version_dir,
                                &managed_current,
                                &active_link,
                            );
                        }
                    }
                }
            }
        }
        return Err(CliUpdaterError::new("verification_failed", verify_err_msg));
    }

    // 10. Post-verification derived mirror updates (`state.json` & `receipt.json`).
    //     Only published AFTER post-swap verification succeeds, so failed activations never leave
    //     stale/inconsistent `state.json` or `receipt.json` claiming the failed version is active!
    if let Err(err) = fs::rename(&staged_state_tmp, &state_path) {
        let _ = fs::remove_file(&staged_state_tmp);
        if let Some(ref rtmp) = staged_receipt_tmp {
            let _ = fs::remove_file(rtmp);
        }
        return Err(CliUpdaterError::new(
            "state_write_failed",
            format!("Failed to finalize managed CLI state: {err}"),
        ));
    }
    if let (Some(ref rtmp), Some(ref rpath)) = (&staged_receipt_tmp, &effective_receipt_path) {
        if let Err(err) = fs::rename(rtmp, rpath) {
            let _ = fs::remove_file(rtmp);
            return Err(CliUpdaterError::new(
                "receipt_write_failed",
                format!("Failed to finalize CLI install receipt: {err}"),
            ));
        }
    }

    let updated_receipt = CliInstallReceipt {
        link_path: active_link.display().to_string(),
        target_path: managed_current.display().to_string(),
    };
    let refreshed_status = inspect_cli_status_with_roots_and_receipt_path(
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
        effective_receipt_path.as_deref(),
        ctx.is_admin_user,
        true,
    );

    Ok((version_dir_name, refreshed_status))
}

pub fn standalone_cli_updater_supported() -> bool {
    cfg!(target_os = "macos")
}

fn resolve_runtime_feed_config<R: Runtime>(app: &AppHandle<R>) -> Option<CliFeedConfig> {
    if !standalone_cli_updater_supported() {
        let _ = app;
        return None;
    }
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
    #[cfg(any(windows, target_os = "linux"))]
    {
        return crate::cli_install::inspect_current_cli_status(true);
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let target_link = configured_target_link_path();
        let path_dirs = current_path_dirs();
        let extra_dirs = configured_extra_search_dirs();
        let sidecar = resolve_sidecar_path().ok();
        let home = current_home_dir();
        let user_managed_root = managed_cli_root_dir();
        let global_managed_root = global_managed_cli_root_dir();
        let global_policy = GlobalRootOwnershipPolicy::strict_root();
        let receipt_path = cli_install_receipt_path();
        let receipt = receipt_path
            .as_deref()
            .and_then(load_cli_install_receipt_from_path);
        let global_receipt = load_global_cli_install_receipt_with_policy(&global_managed_root, &global_policy)
            .ok()
            .flatten();
        inspect_cli_status_with_roots_and_receipt_path(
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
            receipt_path.as_deref(),
            current_user_is_admin(),
            true,
        )
    }
}

pub fn current_cli_updater_snapshot<R: Runtime>(app: &AppHandle<R>) -> CliUpdaterStatusSnapshot {
    let cli = inspect_runtime_cli_status();
    let current_app_version = app.package_info().version.to_string();
    let configured = standalone_cli_updater_supported() && resolve_runtime_feed_config(app).is_some();
    let mut snapshot = app
        .state::<CliUpdaterState>()
        .snapshot_or_init(&cli, current_app_version, configured);
    if !standalone_cli_updater_supported() {
        snapshot.configured = false;
        snapshot.can_update_cli = false;
        snapshot.phase = CliUpdaterPhase::Unconfigured;
        snapshot.error_code = Some("unsupported_platform".to_owned());
    }
    snapshot
}

pub fn check_for_cli_updates_via_ipc<R: Runtime>(app: &AppHandle<R>) -> CliUpdaterStatusSnapshot {
    let fallback = current_cli_updater_snapshot(app);
    if !standalone_cli_updater_supported() {
        let snap = app
            .state::<CliUpdaterState>()
            .update_snapshot(fallback, |s| {
                s.configured = false;
                s.can_update_cli = false;
                s.phase = CliUpdaterPhase::Unconfigured;
                s.error = Some(
                    "Standalone CLI updates are only supported on macOS; update Alibai Desktop instead."
                        .to_owned(),
                );
                s.error_code = Some("unsupported_platform".to_owned());
            });
        emit_cli_updater_status(app, &snap);
        return snap;
    }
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
    if !standalone_cli_updater_supported() {
        return Err(
            "Standalone CLI updates are only supported on macOS; update Alibai Desktop instead."
                .to_owned(),
        );
    }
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
        let global_policy = GlobalRootOwnershipPolicy::strict_root();
        let receipt = load_cli_install_receipt();
        let global_receipt =
            load_global_cli_install_receipt_with_policy(&global_managed_root, &global_policy)
                .ok()
                .flatten();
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
    #[cfg(target_os = "macos")]
    use crate::cli_install::{
        install_cli_with_roots_and_runner, managed_cli_lock_path, managed_cli_receipt_path,
        probe_cli_version, uninstall_cli_with_managed_root, uninstall_cli_with_roots_and_runner,
        validate_macos_ls_acl_output, verify_global_managed_root_safe, CliActionOutcomeKind,
        CliInstallOptions,
    };
    use flate2::write::GzEncoder;
    use flate2::Compression;
    #[cfg(unix)]
    use ring::rand::SystemRandom;
    #[cfg(unix)]
    use ring::signature::{Ed25519KeyPair, KeyPair};
    #[cfg(target_os = "macos")]
    use std::io::{BufRead, BufReader};
    #[cfg(target_os = "macos")]
    use std::net::TcpListener;
    #[cfg(target_os = "macos")]
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    #[cfg(target_os = "macos")]
    use std::thread;

    #[cfg(target_os = "macos")]
    fn current_test_uid() -> u32 {
        use std::os::unix::fs::MetadataExt;
        let dir = make_temp_dir("uid-probe");
        let uid = fs::metadata(&dir).unwrap().uid();
        let _ = fs::remove_dir_all(&dir);
        uid
    }

    #[cfg(target_os = "macos")]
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

    #[cfg(target_os = "macos")]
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

    #[cfg(target_os = "macos")]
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

    #[cfg(target_os = "macos")]
    fn make_test_feed(server: &MockHttpServer, kp: &TestMinisignKeypair) -> CliFeedConfig {
        CliFeedConfig {
            manifest_url: format!("{}/cli-latest.json", server.base_url),
            manifest_sig_url: format!("{}/cli-latest.json.sig", server.base_url),
            pubkey: kp.tauri_pubkey_b64.clone(),
            allow_test_override: true,
            allow_adhoc_codesign: true,
        }
    }

    #[cfg(unix)]
    struct TestMinisignKeypair {
        key_id: [u8; 8],
        pair: Ed25519KeyPair,
        tauri_pubkey_b64: String,
    }

    #[cfg(unix)]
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

    #[cfg(unix)]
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

    #[cfg(unix)]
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

    #[cfg(target_os = "macos")]
    struct MockHttpServer {
        base_url: String,
        stop: Arc<AtomicBool>,
        handle: Option<thread::JoinHandle<()>>,
    }

    #[cfg(target_os = "macos")]
    impl Drop for MockHttpServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    #[cfg(unix)]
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
    fn standalone_cli_updater_support_matches_target_os() {
        assert_eq!(standalone_cli_updater_supported(), cfg!(target_os = "macos"));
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

    #[cfg(target_os = "macos")]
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
            // Retention safety: immediately previous version (0.11.0) is retained while 0.12.0 is active!
            assert!(managed_cli_versions_dir(&user_managed_root).join("0.11.0").exists());
            assert!(managed_cli_versions_dir(&user_managed_root).join("0.12.0").exists());

            // Step C: Cleanup / uninstall removes active_link + standalone CLI contents while
            // preserving the stable `.lock` file (exact same inode!) and bundled sidecar!
            #[cfg(unix)]
            let lock_id_before = {
                use std::os::unix::fs::MetadataExt;
                let m = fs::symlink_metadata(managed_cli_lock_path(&user_managed_root)).unwrap();
                (m.dev(), m.ino())
            };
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
            assert!(!managed_cli_versions_dir(&user_managed_root).exists());
            assert!(!managed_cli_current_link(&user_managed_root).exists());
            assert!(!managed_cli_state_path(&user_managed_root).exists());
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                let m = fs::symlink_metadata(managed_cli_lock_path(&user_managed_root)).unwrap();
                assert_eq!(
                    (m.dev(), m.ino()),
                    lock_id_before,
                    "uninstall must preserve user scope lock file inode"
                );
            }
            assert!(sidecar.exists(), "bundled sidecar must NEVER be deleted by cleanup");
            assert_eq!(cleanup.status.status, CliStatusKind::NotInstalled);

            let _ = fs::remove_dir_all(&root);
        });
    }

    // =========================================================================
    // Suite 2: Global-Scope Tests (mocked root/elevation runner + isolated sandbox)
    // =========================================================================

    #[cfg(target_os = "macos")]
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
            // Verify elevated script contains hardened in-root SHA-256, O_NOFOLLOW, flock, ACL, and readlink checks!
            let s1 = captured_script_1.lock().unwrap().clone();
            assert!(s1.contains("Archive SHA-256 mismatch inside elevated installer"));
            assert!(s1.contains("readlink($active_link)"));
            assert!(s1.contains("O_NOFOLLOW"));
            assert!(s1.contains("LOCK_EX"));
            assert!(s1.contains("check_macos_acl_safe"));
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
            // Retention safety: immediately previous version (0.11.0) is retained while 0.12.0 is active!
            assert!(managed_cli_versions_dir(&global_managed_root).join("0.11.0").exists());
            assert!(managed_cli_versions_dir(&global_managed_root).join("0.12.0").exists());

            // 3. Global reinstall/repair resets global link back to bundled sidecar via elevation
            let gb3 = global_bin.clone();
            let global_rec = load_global_cli_install_receipt_with_policy(&global_managed_root, &policy)
                .ok()
                .flatten();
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

            // 4. Global elevated uninstall cleans up global link AND standalone contents while
            //    preserving global `.lock` inode and bundled sidecar!
            let global_lock_before = {
                use std::os::unix::fs::MetadataExt;
                let m = fs::symlink_metadata(managed_cli_lock_path(&global_managed_root)).unwrap();
                (m.dev(), m.ino())
            };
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
            assert!(!managed_cli_versions_dir(&global_managed_root).exists());
            assert!(!managed_cli_current_link(&global_managed_root).exists());
            assert!(!managed_cli_state_path(&global_managed_root).exists());
            assert!(!managed_cli_receipt_path(&global_managed_root).exists());
            {
                use std::os::unix::fs::MetadataExt;
                let m = fs::symlink_metadata(managed_cli_lock_path(&global_managed_root)).unwrap();
                assert_eq!(
                    (m.dev(), m.ino()),
                    global_lock_before,
                    "global uninstall must preserve stable `.lock` inode"
                );
            }
            assert!(sidecar.exists(), "bundled sidecar must stay untouched");

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        });
    }

    #[cfg(target_os = "macos")]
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
                    // Locate isolated staged verified-archive.tar.gz (outside user_managed_root) and tamper with 1 byte!
                    let arch = shell_cmd
                        .split('\'')
                        .find(|tok| tok.ends_with("/verified-archive.tar.gz"))
                        .map(PathBuf::from)
                        .expect("staged archive path must appear in elevated shell_cmd");
                    assert!(
                        !arch.starts_with(&umr_toctou),
                        "staged archive must live outside user_managed_root"
                    );
                    let mut bytes = fs::read(&arch).unwrap();
                    bytes[0] ^= 0xff;
                    fs::write(&arch, &bytes).unwrap();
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

    #[cfg(target_os = "macos")]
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
            assert!(
                !crate::cli_install::managed_cli_staging_dir(&user_managed_root).exists(),
                "staging must live outside user_managed_root and leave zero staging dir inside it"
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

    #[cfg(target_os = "macos")]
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

    #[cfg(target_os = "macos")]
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

            assert!(
                !crate::cli_install::managed_cli_staging_dir(&user_managed_root).exists(),
                "staging must never be created inside user_managed_root"
            );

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
        #[cfg(target_os = "macos")]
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

    #[cfg(unix)]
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
            let err = verify_staged_binary(
                &bin,
                "0.11.0",
                "12.0",
                Some("15.0"),
                &BinaryVerificationMode::TestScript,
            )
            .unwrap_err();
            assert_eq!(
                err.code, "version_mismatch",
                "binary output '{bin_output}' ({label}) must be rejected as version_mismatch"
            );
        }

        let exact_bin = create_fake_binary(&root.join("bin-exact"), "0.11.0");
        assert!(verify_staged_binary(
            &exact_bin,
            "0.11.0",
            "12.0",
            Some("15.0"),
            &BinaryVerificationMode::TestScript,
        )
        .is_ok());

        let _ = fs::remove_dir_all(&root);
    }

    // =========================================================================
    // Suite 5: Hardened Regression Coverage for Global Path Safety (POSIX + ACL),
    // Elevation Archive Boundary, Pre-Download Commitment, Scope Lock & Recovery,
    // and Mach-O Per-Slice MinOS / Strict u64 Semver Parity
    // =========================================================================

    #[cfg(target_os = "macos")]
    #[test]
    fn global_ancestor_and_managed_tree_posix_and_macos_acl_rejected_before_any_mutation() {
        use std::os::unix::fs::PermissionsExt;

        // 1. Fail-closed macOS ACL parser coverage (cross-platform unit checks)
        let sample_path = Path::new("/Library/Application Support/dev.alibai.desktop/cli");
        assert!(validate_macos_ls_acl_output(
            "drwxr-xr-x 2 root wheel 64 Dec 15 00:00 cli\n",
            0,
            sample_path
        )
        .is_ok());
        assert!(validate_macos_ls_acl_output(
            "drwxr-xr-x+ 2 root wheel 64 Dec 15 00:00 cli\n 0: group:everyone deny delete\n 1: user:root allow add_file,delete\n 2: group:staff allow list,search,readattr\n",
            0,
            sample_path
        )
        .is_ok());
        for unsafe_acl in [
            "",
            "drwxr-xr-x+ 2 root wheel 64 Dec 15 00:00 cli\n malformed-acl-line\n",
            "drwxr-xr-x+ 2 root wheel 64 Dec 15 00:00 cli\n 0: group:everyone allow add_file\n",
            "drwxr-xr-x+ 2 root wheel 64 Dec 15 00:00 cli\n 0: group:staff inherited allow delete,add_subdirectory\n",
            "drwxr-xr-x+ 2 root wheel 64 Dec 15 00:00 cli\n 0: user:alice allow write,append\n",
            "drwxr-xr-x+ 2 root wheel 64 Dec 15 00:00 cli\n 0: user:alice allow chown,writesecurity\n",
            "drwxr-xr-x+ 2 root wheel 64 Dec 15 00:00 cli\n 0: group:staff allow unknown_future_perm\n",
        ] {
            assert!(
                validate_macos_ls_acl_output(unsafe_acl, 0, sample_path).is_err(),
                "expected macOS ACL output to fail closed: {unsafe_acl:?}"
            );
        }

        tauri::async_runtime::block_on(async {
            let sandbox = make_private_tmp_sandbox("acl-and-posix-guards");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let link_parent_outer = sandbox.join("global-prefix");
            let global_bin = link_parent_outer.join("bin");
            fs::create_dir_all(&global_bin).unwrap();
            let active_link = global_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();

            let home_dir = sandbox.join("home");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
            let global_versions = managed_cli_versions_dir(&global_managed);
            fs::create_dir_all(&global_versions).unwrap();
            for d in [
                sandbox.join("global-root"),
                sandbox.join("global-root/dev.alibai.desktop"),
                global_managed.clone(),
                global_versions.clone(),
                link_parent_outer.clone(),
            ] {
                fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
            }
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
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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

            // 2. Unsafe POSIX mode (0o775) on external global slot ancestor rejected BEFORE download/elevation
            fs::set_permissions(&link_parent_outer, fs::Permissions::from_mode(0o775)).unwrap();
            let err_link_anc = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("unsafe external link ancestor must abort before elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_link_anc.code, "unsafe_global_managed_dir");
            assert_eq!(
                fs::metadata(&link_parent_outer).unwrap().permissions().mode() & 0o777,
                0o775,
                "rejected unsafe link ancestor mode must not be mutated"
            );
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            fs::set_permissions(&link_parent_outer, fs::Permissions::from_mode(0o755)).unwrap();

            // 3. Pre-existing `versions` with unsafe mode (0o775) rejected BEFORE download AND inside elevated script without chmod!
            fs::set_permissions(&global_versions, fs::Permissions::from_mode(0o775)).unwrap();
            let err_ver_pre = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("unsafe existing versions dir must abort before elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_ver_pre.code, "unsafe_global_managed_dir");
            assert_eq!(
                fs::metadata(&global_versions).unwrap().permissions().mode() & 0o777,
                0o775,
                "unsafe pre-existing versions dir must NOT be chmodded"
            );
            fs::set_permissions(&global_versions, fs::Permissions::from_mode(0o755)).unwrap();

            // Mutate `versions` to 0o775 RIGHT before elevated script executes -> elevated script MUST fail BEFORE any chmod/mkdir!
            let gv_race = global_versions.clone();
            let gb_race = global_bin.clone();
            let err_ver_elev = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    fs::set_permissions(&gv_race, fs::Permissions::from_mode(0o775)).unwrap();
                    fs::set_permissions(&gb_race, fs::Permissions::from_mode(0o755)).unwrap();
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
            assert_eq!(err_ver_elev.code, "unsafe_global_managed_dir");
            assert_eq!(
                fs::metadata(&global_versions).unwrap().permissions().mode() & 0o777,
                0o775,
                "elevated script must reject unsafe versions dir BEFORE running chmod or creating files"
            );
            assert!(!managed_cli_current_link(&global_managed).exists());
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            fs::set_permissions(&global_versions, fs::Permissions::from_mode(0o755)).unwrap();

            // 4. Live macOS ACL regression: unsafe write/delete ACL on external link ancestor AND on managed versions dir
            #[cfg(target_os = "macos")]
            {
                let add_acl = Command::new("/bin/chmod")
                    .args(["+a", "everyone allow add_file,delete"])
                    .arg(&link_parent_outer)
                    .status()
                    .unwrap();
                assert!(add_acl.success(), "chmod +a must succeed on /private/tmp");

                let err_acl_link = perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    |_| panic!("unsafe macOS ACL on external link ancestor must abort before elevation"),
                )
                .await
                .unwrap_err();
                assert_eq!(err_acl_link.code, "unsafe_global_managed_dir");
                assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

                let _ = Command::new("/bin/chmod").args(["-N"]).arg(&link_parent_outer).status();

                // Attach ACL to `versions` right before elevated script runs -> elevated script MUST reject via macOS ACL check!
                let gv_acl = global_versions.clone();
                let gb_acl = global_bin.clone();
                let err_acl_elev = perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    move |shell_cmd| {
                        let st = Command::new("/bin/chmod")
                            .args(["+a", "everyone allow add_file,delete"])
                            .arg(&gv_acl)
                            .status()
                            .unwrap();
                        assert!(st.success());
                        fs::set_permissions(&gb_acl, fs::Permissions::from_mode(0o755)).unwrap();
                        let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                        fs::set_permissions(&gb_acl, fs::Permissions::from_mode(0o555)).unwrap();
                        let _ = Command::new("/bin/chmod").args(["-N"]).arg(&gv_acl).status();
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
                assert_eq!(err_acl_elev.code, "unsafe_global_managed_dir");
                assert!(!managed_cli_current_link(&global_managed).exists());
                assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));
            }

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn elevation_boundary_rejects_symlink_fifo_identity_swap_and_oversized_archive() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            let sandbox = make_private_tmp_sandbox("elev-archive-boundary");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let global_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            let active_link = global_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o555)).unwrap();

            let home_dir = sandbox.join("home");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_parent = sandbox.join("global-root/dev.alibai.desktop");
            let global_managed = global_parent.join("cli");
            fs::create_dir_all(&global_parent).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(&global_parent, fs::Permissions::from_mode(0o755)).unwrap();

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
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
                global_ownership_policy: policy,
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

            let locate_staged_archive = |shell_cmd: &str, umr: &Path| -> PathBuf {
                let arch = shell_cmd
                    .split('\'')
                    .find(|tok| tok.ends_with("/verified-archive.tar.gz"))
                    .map(PathBuf::from)
                    .expect("staged archive not found in shell_cmd");
                assert!(
                    !arch.starts_with(umr),
                    "staged archive must live outside user_managed_root"
                );
                arch
            };

            // 1. Symlink swap (pointing to exact same archive bytes!) -> REJECTED via O_NOFOLLOW
            let umr1 = user_managed.clone();
            let gb1 = global_bin.clone();
            let copy_target = sandbox.join("sym-copy.tar.gz");
            let ct1 = copy_target.clone();
            let err_sym = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    let arch = locate_staged_archive(shell_cmd, &umr1);
                    fs::copy(&arch, &ct1).unwrap();
                    fs::remove_file(&arch).unwrap();
                    std::os::unix::fs::symlink(&ct1, &arch).unwrap();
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
            .unwrap_err();
            assert_eq!(err_sym.code, "invalid_archive");
            assert!(!managed_cli_current_link(&global_managed).exists());
            assert!(!managed_cli_versions_dir(&global_managed).join("0.11.0").exists());

            // 2. Non-regular FIFO swap -> REJECTED immediately without hanging (O_NONBLOCK + S_ISREG)
            let umr2 = user_managed.clone();
            let gb2 = global_bin.clone();
            let err_fifo = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    let arch = locate_staged_archive(shell_cmd, &umr2);
                    fs::remove_file(&arch).unwrap();
                    let st = Command::new("/usr/bin/mkfifo").arg(&arch).status().unwrap();
                    assert!(st.success());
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
            .unwrap_err();
            assert_eq!(err_fifo.code, "invalid_archive");
            assert!(!managed_cli_current_link(&global_managed).exists());

            // 3. Regular file replaced by new inode (identical bytes!) -> REJECTED by (dev, ino) identity check
            let umr3 = user_managed.clone();
            let gb3 = global_bin.clone();
            let err_ino = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    let arch = locate_staged_archive(shell_cmd, &umr3);
                    let bytes = fs::read(&arch).unwrap();
                    let alt = arch.with_extension("alt");
                    fs::write(&alt, &bytes).unwrap();
                    fs::rename(&alt, &arch).unwrap();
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
            )
            .await
            .unwrap_err();
            assert_eq!(err_ino.code, "invalid_archive");
            assert!(!managed_cli_current_link(&global_managed).exists());

            // 4. Oversized / appended bytes in-place (same inode) -> REJECTED by strict size/cap check
            let umr4 = user_managed.clone();
            let gb4 = global_bin.clone();
            let err_size = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    let arch = locate_staged_archive(shell_cmd, &umr4);
                    let mut f = fs::OpenOptions::new().append(true).open(&arch).unwrap();
                    f.write_all(&vec![0x42u8; 4096]).unwrap();
                    drop(f);
                    fs::set_permissions(&gb4, fs::Permissions::from_mode(0o755)).unwrap();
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
            )
            .await
            .unwrap_err();
            assert_eq!(err_size.code, "invalid_archive");
            assert!(!managed_cli_current_link(&global_managed).exists());
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.10.0"));

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mid_download_and_pre_publish_receipt_or_inode_mutations_abort_cleanly() {
        use std::os::unix::fs::PermissionsExt;

        tauri::async_runtime::block_on(async {
            // --- Part A: User scope receipt mutation mid-download aborts WITHOUT overwriting modified receipt ---
            let root = make_temp_dir("commitment-receipt");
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
            let receipt_file = home_dir.join(".config/alibai/cli-install-receipt.json");

            let kp = TestMinisignKeypair::generate();
            let server_v11 = start_version_mock_server(&kp, "0.11.0");
            let feed_v11 = make_test_feed(&server_v11, &kp);
            let server_v12 = start_version_mock_server(&kp, "0.12.0");
            let feed_v12 = make_test_feed(&server_v12, &kp);

            let ctx = StandaloneInstallContext {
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
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: Some(&receipt_file),
            };

            let (v11, _) = perform_standalone_cli_install(
                &ctx,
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
            assert!(receipt_file.is_file());

            // Mutate receipt externally mid-download during 0.11.0 -> 0.12.0 upgrade!
            let mutated_receipt_content = "{\"linkPath\":\"/external/alibai\",\"targetPath\":\"/external/bin\"}\n";
            let rf_cb = receipt_file.clone();
            let mutated_flag = Arc::new(AtomicBool::new(false));
            let mf_cb = Arc::clone(&mutated_flag);
            let err_rec = perform_standalone_cli_install(
                &ctx,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                move |phase, _, _| {
                    if phase == CliUpdaterPhase::Downloading && !mf_cb.swap(true, Ordering::SeqCst) {
                        fs::write(&rf_cb, mutated_receipt_content).unwrap();
                    }
                },
                |_| panic!("no elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err_rec.code, "slot_changed");
            assert_eq!(
                fs::read_to_string(&receipt_file).unwrap(),
                mutated_receipt_content,
                "externally updated receipt must NOT be overwritten or rolled back"
            );
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));

            // --- Part B: Global scope receipt mutation AND same-target symlink inode replacement caught INSIDE elevated root script ---
            let sandbox = make_private_tmp_sandbox("commitment-global");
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

            let g_parent = sandbox.join("global-root/dev.alibai.desktop");
            let g_managed = g_parent.join("cli");
            fs::create_dir_all(&g_parent).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(&g_parent, fs::Permissions::from_mode(0o755)).unwrap();

            let g_policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let g_ctx = StandaloneInstallContext {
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

            // B1: Replace active_link with a BRAND NEW symlink pointing to the EXACT SAME target string (new inode!) during auth wait
            let gb_ino = g_bin.clone();
            let gl_ino = g_link.clone();
            let gs_ino = g_sidecar.clone();
            let err_g_ino = perform_standalone_cli_install(
                &g_ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    fs::set_permissions(&gb_ino, fs::Permissions::from_mode(0o755)).unwrap();
                    replace_symlink_atomic(&gs_ino, &gl_ino).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb_ino, fs::Permissions::from_mode(0o555)).unwrap();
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
            assert_eq!(
                err_g_ino.code, "slot_changed",
                "elevated root script must verify link (dev, ino), not just readlink string"
            );

            // Install 0.11.0 cleanly first so global receipt exists
            let gb_ok = g_bin.clone();
            let (gv11, _) = perform_standalone_cli_install(
                &g_ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    fs::set_permissions(&gb_ok, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb_ok, fs::Permissions::from_mode(0o555)).unwrap();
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
            .unwrap();
            assert_eq!(gv11, "0.11.0");

            // B2: Mutate global receipt.json during auth wait on 0.11.0 -> 0.12.0 -> elevated script MUST detect & abort!
            let g_rec_path = managed_cli_receipt_path(&g_managed);
            let external_g_rec = "{\"linkPath\":\"/external/global\",\"targetPath\":\"/external/cur\"}\n";
            let gb_rec = g_bin.clone();
            let grp_cb = g_rec_path.clone();
            let err_g_rec = perform_standalone_cli_install(
                &g_ctx,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                move |shell_cmd| {
                    fs::write(&grp_cb, external_g_rec).unwrap();
                    fs::set_permissions(&gb_rec, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb_rec, fs::Permissions::from_mode(0o555)).unwrap();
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
            assert_eq!(err_g_rec.code, "slot_changed");
            assert_eq!(
                fs::read_to_string(&g_rec_path).unwrap(),
                external_g_rec,
                "externally modified global receipt must stay untouched"
            );
            assert_eq!(probe_cli_version(&g_link).as_deref(), Some("0.11.0"));

            let _ = fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
            let _ = fs::remove_dir_all(&root);
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn shared_scope_flock_serialization_referenced_version_protection_and_interrupted_recovery() {
        let root = make_temp_dir("flock-recovery-ref");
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
        fs::create_dir_all(&user_managed).unwrap();

        let kp = TestMinisignKeypair::generate();
        let server_v11 = start_version_mock_server(&kp, "0.11.0");
        let feed_v11 = make_test_feed(&server_v11, &kp);
        let server_v12 = start_version_mock_server(&kp, "0.12.0");
        let feed_v12 = make_test_feed(&server_v12, &kp);

        // 1. Concurrent shared-scope serialization via ScopeFileLock:
        //    Holder thread acquires scope lock, simulates another process finishing 0.11.0 activation
        //    while concurrent installer blocks on ScopeFileLock, then releases lock -> installer MUST
        //    abort with `slot_changed` and NEVER delete holder's live `versions/0.11.0`!
        let lock_holder_entered = Arc::new(AtomicBool::new(false));
        let lock_holder_released_at = Arc::new(Mutex::new(None::<Instant>));
        let um_holder = user_managed.clone();
        let al_holder = active_link.clone();
        let entered_flag = Arc::clone(&lock_holder_entered);
        let released_at = Arc::clone(&lock_holder_released_at);

        let holder = thread::spawn(move || {
            let _lock = ScopeFileLock::acquire(&um_holder).unwrap();
            entered_flag.store(true, Ordering::SeqCst);
            thread::sleep(Duration::from_millis(180));
            // Another process installs & activates 0.11.0 while holding the scope lock!
            let v11_bin = create_fake_binary(
                &managed_cli_versions_dir(&um_holder).join("0.11.0/bin/alibai"),
                "0.11.0",
            );
            let cur = managed_cli_current_link(&um_holder);
            replace_symlink_atomic(&v11_bin, &cur).unwrap();
            replace_symlink_atomic(&cur, &al_holder).unwrap();
            *released_at.lock().unwrap() = Some(Instant::now());
        });

        while !lock_holder_entered.load(Ordering::SeqCst) {
            thread::sleep(Duration::from_millis(5));
        }

        let installer_finished_at = tauri::async_runtime::block_on(async {
            let ctx = StandaloneInstallContext {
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
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
            };
            let err = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("no elevation"),
            )
            .await
            .unwrap_err();
            assert_eq!(err.code, "slot_changed");
            Instant::now()
        });
        holder.join().unwrap();

        let rel_ts = lock_holder_released_at.lock().unwrap().unwrap();
        assert!(
            installer_finished_at >= rel_ts,
            "concurrent updater must serialize on ScopeFileLock"
        );
        assert_eq!(
            probe_cli_version(&active_link).as_deref(),
            Some("0.11.0"),
            "live 0.11.0 activated by winning process must remain intact and executable"
        );
        assert!(
            managed_cli_versions_dir(&user_managed)
                .join("0.11.0/bin/alibai")
                .is_file(),
            "losing concurrent process must NEVER delete live versions/0.11.0"
        );

        // 2. Reference-safe removal NEVER deletes any version referenced by `current` OR by `active_link`!
        let versions_dir = managed_cli_versions_dir(&user_managed);
        let managed_current = managed_cli_current_link(&user_managed);
        let v10_unreferenced = versions_dir.join("0.10.0");
        create_fake_binary(&v10_unreferenced.join("bin/alibai"), "0.10.0");
        let v11_referenced_by_current = versions_dir.join("0.11.0");
        let v115_referenced_by_ext = versions_dir.join("0.11.5");
        let v115_bin = create_fake_binary(&v115_referenced_by_ext.join("bin/alibai"), "0.11.5");
        let extra_ext_link = user_bin.join("alibai-ext-ref");
        std::os::unix::fs::symlink(&v115_bin, &extra_ext_link).unwrap();

        assert!(!remove_version_dir_if_unreferenced(
            &v11_referenced_by_current,
            &managed_current,
            &active_link
        ));
        assert!(v11_referenced_by_current.is_dir());
        assert!(!remove_version_dir_if_unreferenced(
            &v115_referenced_by_ext,
            &managed_current,
            &extra_ext_link
        ));
        assert!(
            v115_referenced_by_ext.is_dir(),
            "version referenced by external link MUST NEVER be deleted"
        );
        assert!(remove_version_dir_if_unreferenced(
            &v10_unreferenced,
            &managed_current,
            &extra_ext_link
        ));
        assert!(
            !v10_unreferenced.exists(),
            "explicitly unreferenced version dir should be removable on rollback"
        );
        let _ = fs::remove_file(&extra_ext_link);
        let _ = fs::remove_dir_all(&v115_referenced_by_ext);

        // 3. Interrupted mid-publish (state.json written for 0.12.0 + temp files left behind BEFORE
        //    flipping `current` from 0.11.0) leaves executable 0.11.0 intact AND cleanly recovers
        //    using genuine immutable versions/0.11.0/metadata.json hashes (never zeros / mixed hashes)!
        let v11_genuine_archive_sha = "1".repeat(64);
        let v11_genuine_binary_sha =
            compute_sha256_hex(&fs::read(versions_dir.join("0.11.0/bin/alibai")).unwrap());
        write_immutable_version_metadata(
            &versions_dir.join("0.11.0"),
            "0.11.0",
            &v11_genuine_archive_sha,
            &v11_genuine_binary_sha,
            "2026-01-01T00:00:00Z",
        )
        .unwrap();
        write_managed_state_file(&user_managed, "0.12.0", &"a".repeat(64)).unwrap();
        fs::write(user_managed.join(".current-tmp-99999"), "abandoned").unwrap();
        create_fake_binary(&versions_dir.join("0.12.0/bin/alibai"), "0.12.0");
        assert_eq!(
            probe_cli_version(&active_link).as_deref(),
            Some("0.11.0"),
            "interrupted mid-publish must keep old CLI 0.11.0 intact and executable"
        );

        {
            let _lock = ScopeFileLock::acquire(&user_managed).unwrap();
            reconcile_user_managed_scope(&user_managed, &active_link);
        }
        assert!(!user_managed.join(".current-tmp-99999").exists());
        let reconciled_state: ManagedCliStateFile =
            serde_json::from_str(&fs::read_to_string(managed_cli_state_path(&user_managed)).unwrap())
                .unwrap();
        assert_eq!(reconciled_state.version, "0.11.0");
        assert_eq!(
            reconciled_state.sha256.as_deref(),
            Some(v11_genuine_archive_sha.as_str()),
            "reconciled state.json must preserve genuine archive SHA-256"
        );
        assert_eq!(
            reconciled_state.binary_sha256.as_deref(),
            Some(v11_genuine_binary_sha.as_str()),
            "reconciled state.json must preserve genuine binary SHA-256 separately"
        );

        // Retry full update to 0.12.0 after interrupted publish -> succeeds cleanly!
        tauri::async_runtime::block_on(async {
            let ctx = StandaloneInstallContext {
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
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
            };
            let (v12, status12) = perform_standalone_cli_install(
                &ctx,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("no elevation"),
            )
            .await
            .unwrap();
            assert_eq!(v12, "0.12.0");
            assert_eq!(status12.active_version.as_deref(), Some("0.12.0"));
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.12.0"));
        });

        // 4. Global scope concurrent flock serialization: hold ScopeFileLock on global_managed_root,
        //    activate 0.11.0 while holding lock, verify elevated script blocks until release and then
        //    aborts with `slot_changed` WITHOUT deleting the winning process's live `versions/0.11.0`!
        {
            use std::os::unix::fs::PermissionsExt;

            let sandbox = make_private_tmp_sandbox("flock-global");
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
            fs::create_dir_all(managed_cli_versions_dir(&g_managed)).unwrap();
            for d in [
                sandbox.join("global-root"),
                sandbox.join("global-root/dev.alibai.desktop"),
                g_managed.clone(),
                managed_cli_versions_dir(&g_managed),
            ] {
                fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
            }

            let g_policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let g_ctx = StandaloneInstallContext {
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

            let gm_holder = g_managed.clone();
            let gb_holder = g_bin.clone();
            let gl_holder = g_link.clone();
            let g_released_at = Arc::new(Mutex::new(None::<Instant>));
            let g_rel_cb = Arc::clone(&g_released_at);

            let g_done_at = tauri::async_runtime::block_on(async {
                let err_g = perform_standalone_cli_install(
                    &g_ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    move |shell_cmd| {
                        // Acquire global scope lock on a background thread BEFORE launching elevated script!
                        let entered = Arc::new(AtomicBool::new(false));
                        let ent_t = Arc::clone(&entered);
                        let gm_t = gm_holder.clone();
                        let gb_t = gb_holder.clone();
                        let gl_t = gl_holder.clone();
                        let rel_t = Arc::clone(&g_rel_cb);
                        let lock_thread = thread::spawn(move || {
                            let _lk = ScopeFileLock::acquire(&gm_t).unwrap();
                            ent_t.store(true, Ordering::SeqCst);
                            thread::sleep(Duration::from_millis(180));
                            let live_v11 = create_fake_binary(
                                &managed_cli_versions_dir(&gm_t).join("0.11.0/bin/alibai"),
                                "0.11.0",
                            );
                            let cur = managed_cli_current_link(&gm_t);
                            replace_symlink_atomic(&live_v11, &cur).unwrap();
                            fs::set_permissions(&gb_t, fs::Permissions::from_mode(0o755)).unwrap();
                            replace_symlink_atomic(&cur, &gl_t).unwrap();
                            *rel_t.lock().unwrap() = Some(Instant::now());
                        });
                        while !entered.load(Ordering::SeqCst) {
                            thread::sleep(Duration::from_millis(5));
                        }
                        let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                        lock_thread.join().unwrap();
                        let _ = fs::set_permissions(&gb_holder, fs::Permissions::from_mode(0o555));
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
                Instant::now()
            });

            let g_rel_ts = g_released_at.lock().unwrap().unwrap();
            assert!(
                g_done_at >= g_rel_ts,
                "elevated global script must block on global ScopeFileLock"
            );
            assert_eq!(
                probe_cli_version(&g_link).as_deref(),
                Some("0.11.0"),
                "winning global process's live 0.11.0 must stay intact and executable"
            );
            assert!(
                managed_cli_versions_dir(&g_managed)
                    .join("0.11.0/bin/alibai")
                    .is_file(),
                "losing global process must NEVER delete live versions/0.11.0"
            );

            let _ = fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        }

        let _ = fs::remove_dir_all(&root);
    }

    fn build_synthetic_thin_macho_64_le(
        cputype: u32,
        minos: Option<(u16, u8, u8)>,
        use_legacy_version_min: bool,
    ) -> Vec<u8> {
        let mut cmds = Vec::new();
        let mut ncmds: u32 = 0;
        if let Some((maj, min, pat)) = minos {
            let packed = ((maj as u32) << 16) | ((min as u32) << 8) | (pat as u32);
            if use_legacy_version_min {
                // LC_VERSION_MIN_MACOSX (0x24), cmdsize = 16
                cmds.extend_from_slice(&0x0000_0024u32.to_le_bytes());
                cmds.extend_from_slice(&16u32.to_le_bytes());
                cmds.extend_from_slice(&packed.to_le_bytes());
                cmds.extend_from_slice(&packed.to_le_bytes()); // sdk
            } else {
                // LC_BUILD_VERSION (0x32), cmdsize = 24, platform = 1 (MACOS)
                cmds.extend_from_slice(&0x0000_0032u32.to_le_bytes());
                cmds.extend_from_slice(&24u32.to_le_bytes());
                cmds.extend_from_slice(&1u32.to_le_bytes()); // PLATFORM_MACOS
                cmds.extend_from_slice(&packed.to_le_bytes()); // minos
                cmds.extend_from_slice(&packed.to_le_bytes()); // sdk
                cmds.extend_from_slice(&0u32.to_le_bytes()); // ntools
            }
            ncmds = 1;
        }
        let mut out = Vec::new();
        // MH_MAGIC_64 little-endian: cf fa ed fe
        out.extend_from_slice(&[0xcf, 0xfa, 0xed, 0xfe]);
        out.extend_from_slice(&cputype.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes()); // cpusubtype
        out.extend_from_slice(&2u32.to_le_bytes()); // MH_EXECUTE
        out.extend_from_slice(&ncmds.to_le_bytes());
        out.extend_from_slice(&(cmds.len() as u32).to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes()); // flags
        out.extend_from_slice(&0u32.to_le_bytes()); // reserved
        out.extend_from_slice(&cmds);
        out
    }

    fn build_synthetic_universal_macho(slices: &[(u32, Vec<u8>)]) -> Vec<u8> {
        let nfat = slices.len() as u32;
        let header_len = 8 + slices.len() * 20;
        let mut offsets = Vec::with_capacity(slices.len());
        let mut cursor = header_len;
        for (_, data) in slices {
            offsets.push(cursor);
            cursor += data.len();
        }
        let mut out = Vec::with_capacity(cursor);
        // FAT_MAGIC big-endian: ca fe ba be
        out.extend_from_slice(&[0xca, 0xfe, 0xba, 0xbe]);
        out.extend_from_slice(&nfat.to_be_bytes());
        for ((cputype, data), offset) in slices.iter().zip(offsets.iter()) {
            out.extend_from_slice(&cputype.to_be_bytes());
            out.extend_from_slice(&0u32.to_be_bytes()); // cpusubtype
            out.extend_from_slice(&(*offset as u32).to_be_bytes());
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            out.extend_from_slice(&12u32.to_be_bytes()); // align
        }
        for (_, data) in slices {
            out.extend_from_slice(data);
        }
        out
    }

    #[test]
    fn macho_per_slice_minos_parity_and_exact_u64_semver_bounds() {
        const CPU_ARM64: u32 = 0x0100_000c;
        const CPU_X86_64: u32 = 0x0100_0007;

        let root = make_temp_dir("macho-minos");

        // 1. Universal binary: arm64 (LC_VERSION_MIN_MACOSX 12.0) + x86_64 (LC_BUILD_VERSION 13.0)
        let arm_12 = build_synthetic_thin_macho_64_le(CPU_ARM64, Some((12, 0, 0)), true);
        let x64_13 = build_synthetic_thin_macho_64_le(CPU_X86_64, Some((13, 0, 0)), false);
        let uni_path = root.join("universal-12-13");
        fs::write(
            &uni_path,
            build_synthetic_universal_macho(&[(CPU_ARM64, arm_12), (CPU_X86_64, x64_13)]),
        )
        .unwrap();

        let slices = inspect_macho_slices_min_macos(&uni_path).unwrap();
        assert_eq!(slices.len(), 2);
        assert_eq!(slices[0].arch, "arm64");
        assert_eq!(slices[0].min_macos, (12, 0, 0));
        assert_eq!(slices[1].arch, "x86_64");
        assert_eq!(slices[1].min_macos, (13, 0, 0));

        // Manifest claims 12.0 while x86_64 slice requires 13.0 -> REJECTED as minos_mismatch!
        let err_mismatch =
            verify_macho_min_macos_compatibility(&uni_path, "arm64", "12.0", Some("15.0"))
                .unwrap_err();
        assert_eq!(err_mismatch.code, "minos_mismatch");

        // Manifest matches 13.0, host macOS is 12.7 -> REJECTED as incompatible_os_version!
        let err_os = verify_macho_min_macos_compatibility(&uni_path, "arm64", "13.0", Some("12.7"))
            .unwrap_err();
        assert_eq!(err_os.code, "incompatible_os_version");

        // Manifest 13.0 + host macOS 13.0 -> ACCEPTED!
        assert!(
            verify_macho_min_macos_compatibility(&uni_path, "arm64", "13.0", Some("13.0")).is_ok()
        );
        assert!(
            verify_macho_min_macos_compatibility(&uni_path, "x86_64", "13.0", Some("15.2")).is_ok()
        );

        // 2. Thin x86_64-only binary on arm64 host -> REJECTED as unsupported_arch!
        let thin_x64 = root.join("thin-x64");
        fs::write(
            &thin_x64,
            build_synthetic_thin_macho_64_le(CPU_X86_64, Some((13, 0, 0)), false),
        )
        .unwrap();
        let err_arch =
            verify_macho_min_macos_compatibility(&thin_x64, "arm64", "13.0", Some("15.0"))
                .unwrap_err();
        assert_eq!(err_arch.code, "unsupported_arch");

        // 3. Slice missing LC_BUILD_VERSION / LC_VERSION_MIN_MACOSX -> FAIL CLOSED!
        let no_minos = root.join("thin-no-minos");
        fs::write(&no_minos, build_synthetic_thin_macho_64_le(CPU_ARM64, None, false)).unwrap();
        let err_missing = inspect_macho_slices_min_macos(&no_minos).unwrap_err();
        assert_eq!(err_missing.code, "verification_failed");

        // 4. Exact u64::MAX semver & macOS version numeric boundaries (identical to package-cli-release.mjs)
        for valid in [
            "0.0.0",
            "18446744073709551615.0.0",
            "0.18446744073709551615.18446744073709551615",
        ] {
            assert!(
                parse_strict_stable_version(valid).is_ok(),
                "expected '{valid}' to be accepted"
            );
        }
        for invalid in [
            "18446744073709551616.0.0",
            "0.18446744073709551616.0",
            "0.0.18446744073709551616",
            "99999999999999999999999999.0.0",
            "01.0.0",
            "1.02.0",
            "1.2.03",
            "1.2.3-rc.1",
            "1.2.3+build.1",
        ] {
            assert!(
                parse_strict_stable_version(invalid).is_err(),
                "expected '{invalid}' to be rejected"
            );
        }

        assert_eq!(
            parse_macos_version_tuple("18446744073709551615.0"),
            Some((u64::MAX, 0, 0))
        );
        assert_eq!(parse_macos_version_tuple("18446744073709551616.0"), None);
        assert_eq!(parse_macos_version_tuple("99999999999999999999999999.0"), None);

        let _ = fs::remove_dir_all(&root);
    }

    // =========================================================================
    // Regression Suite A: Shared Stable Lock Contention Across Update, Repair &
    // Uninstall + Exact Lock Inode Preservation (User & Global Scopes)
    // =========================================================================

    #[cfg(target_os = "macos")]
    #[test]
    fn shared_scope_lock_serializes_update_repair_and_uninstall_preserving_lock_inode() {
        use crate::cli_install::{
            has_removable_managed_cli_entries, install_cli_with_roots_receipt_path_and_runner,
            managed_cli_lock_path, uninstall_cli_with_roots_receipt_path_and_runner,
        };
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        // --- Part 1: User Scope ---
        {
            let root = make_temp_dir("shared-lock-user");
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
            let receipt_file = root.join("config/cli-install-receipt.json");

            let kp = TestMinisignKeypair::generate();
            let server_v11 = start_version_mock_server(&kp, "0.11.0");
            let feed_v11 = make_test_feed(&server_v11, &kp);

            tauri::async_runtime::block_on(async {
                let ctx = StandaloneInstallContext {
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
                    verification_mode: BinaryVerificationMode::TestScript,
                    save_receipt_to_config: false,
                    receipt_path_override: Some(&receipt_file),
                };
                let (v11, _) = perform_standalone_cli_install(
                    &ctx,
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
            });

            let lock_path = managed_cli_lock_path(&user_managed);
            let initial_lock_meta = fs::symlink_metadata(&lock_path).unwrap();
            let initial_lock_id = (initial_lock_meta.dev(), initial_lock_meta.ino());

            // 1A. Hold user scope lock, spawn bundled repair/reinstall -> repair MUST block until
            //     lock release and update both link & receipt cleanly on the exact same inode!
            let entered_repair = Arc::new(AtomicBool::new(false));
            let released_repair_at = Arc::new(Mutex::new(None::<Instant>));
            let um_t = user_managed.clone();
            let ent_t = Arc::clone(&entered_repair);
            let rel_t = Arc::clone(&released_repair_at);
            let holder = thread::spawn(move || {
                let _lk = ScopeFileLock::acquire(&um_t).unwrap();
                ent_t.store(true, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(160));
                *rel_t.lock().unwrap() = Some(Instant::now());
            });
            while !entered_repair.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(5));
            }
            let repaired = install_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                CliInstallOptions {
                    repair_only: true,
                    ..Default::default()
                },
                false,
                |_| panic!("no elevation"),
            );
            let repair_done_at = Instant::now();
            holder.join().unwrap();
            assert!(
                repair_done_at >= released_repair_at.lock().unwrap().unwrap(),
                "bundled repair MUST serialize on the exact same user ScopeFileLock"
            );
            assert_eq!(repaired.outcome, CliActionOutcomeKind::Repaired);
            assert_eq!(repaired.status.status, CliStatusKind::InstalledBundled);
            let repaired_rec =
                crate::cli_install::load_cli_install_receipt_from_path(&receipt_file).unwrap();
            assert_eq!(
                PathBuf::from(&repaired_rec.target_path),
                fs::canonicalize(&sidecar).unwrap()
            );

            // 1B. Hold user scope lock, spawn uninstall -> uninstall MUST block until lock release,
            //     remove all standalone CLI artifacts + active link + receipt, and preserve the
            //     EXACT SAME `.lock` inode!
            let entered_uninst = Arc::new(AtomicBool::new(false));
            let released_uninst_at = Arc::new(Mutex::new(None::<Instant>));
            let um_t2 = user_managed.clone();
            let ent_t2 = Arc::clone(&entered_uninst);
            let rel_t2 = Arc::clone(&released_uninst_at);
            let holder2 = thread::spawn(move || {
                let _lk = ScopeFileLock::acquire(&um_t2).unwrap();
                ent_t2.store(true, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(160));
                *rel_t2.lock().unwrap() = Some(Instant::now());
            });
            while !entered_uninst.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(5));
            }
            let uninstalled = uninstall_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                false,
                false,
                true,
                |_| panic!("no elevation"),
            );
            let uninst_done_at = Instant::now();
            holder2.join().unwrap();
            assert!(
                uninst_done_at >= released_uninst_at.lock().unwrap().unwrap(),
                "user uninstall MUST serialize on the exact same user ScopeFileLock"
            );
            assert!(uninstalled.failed.is_empty());
            assert!(fs::symlink_metadata(&active_link).is_err());
            assert!(!receipt_file.exists(), "user receipt must be cleared under lock");
            assert!(
                !has_removable_managed_cli_entries(&user_managed),
                "all standalone CLI artifacts must be deleted"
            );
            let after_lock_meta = fs::symlink_metadata(&lock_path).unwrap();
            assert_eq!(
                (after_lock_meta.dev(), after_lock_meta.ino()),
                initial_lock_id,
                "user uninstall MUST preserve `.lock` file and its exact inode"
            );

            // Second uninstall reports already_absent while still preserving lock inode!
            let second_uninst = uninstall_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                false,
                false,
                true,
                |_| panic!("no elevation"),
            );
            assert!(second_uninst.already_absent);
            let after2_lock_meta = fs::symlink_metadata(&lock_path).unwrap();
            assert_eq!((after2_lock_meta.dev(), after2_lock_meta.ino()), initial_lock_id);

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 2: Global Scope (mocked elevation in isolated /private/tmp sandbox) ---
        {
            let sandbox = make_private_tmp_sandbox("shared-lock-global");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let global_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            let active_link = global_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o555)).unwrap();

            let home_dir = sandbox.join("home");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
            fs::create_dir_all(global_managed.parent().unwrap()).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(
                global_managed.parent().unwrap(),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();

            let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let kp = TestMinisignKeypair::generate();
            let server_v11 = start_version_mock_server(&kp, "0.11.0");
            let feed_v11 = make_test_feed(&server_v11, &kp);

            tauri::async_runtime::block_on(async {
                let ctx = StandaloneInstallContext {
                    target_link: &active_link,
                    sidecar_bin: Some(&sidecar),
                    path_dirs: std::slice::from_ref(&global_bin),
                    extra_dirs: &[],
                    home: Some(&home_dir),
                    user_managed_root: &user_managed,
                    global_managed_root: &global_managed,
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
                let gb = global_bin.clone();
                let (v11, _) = perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    move |shell_cmd| {
                        fs::set_permissions(&gb, fs::Permissions::from_mode(0o755)).unwrap();
                        let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                        fs::set_permissions(&gb, fs::Permissions::from_mode(0o555)).unwrap();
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
                .unwrap();
                assert_eq!(v11, "0.11.0");
            });

            let g_lock_path = managed_cli_lock_path(&global_managed);
            let g_lock_before = {
                let m = fs::symlink_metadata(&g_lock_path).unwrap();
                (m.dev(), m.ino())
            };

            // 2A. Hold global `.lock`, run elevated bundled repair -> MUST block on same lock inode!
            let g_rel_repair = Arc::new(Mutex::new(None::<Instant>));
            let g_rel_r_cb = Arc::clone(&g_rel_repair);
            let gm_r = global_managed.clone();
            let gb_r = global_bin.clone();
            let repaired = install_cli_with_roots_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                true,
                CliInstallOptions {
                    repair_only: true,
                    elevate: true,
                    ..Default::default()
                },
                true,
                move |shell_cmd| {
                    let entered = Arc::new(AtomicBool::new(false));
                    let ent = Arc::clone(&entered);
                    let gm_t = gm_r.clone();
                    let rel_t = Arc::clone(&g_rel_r_cb);
                    let th = thread::spawn(move || {
                        let _lk = ScopeFileLock::acquire(&gm_t).unwrap();
                        ent.store(true, Ordering::SeqCst);
                        thread::sleep(Duration::from_millis(160));
                        *rel_t.lock().unwrap() = Some(Instant::now());
                    });
                    while !entered.load(Ordering::SeqCst) {
                        thread::sleep(Duration::from_millis(5));
                    }
                    fs::set_permissions(&gb_r, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    th.join().unwrap();
                    fs::set_permissions(&gb_r, fs::Permissions::from_mode(0o555)).unwrap();
                    if out.status.success() {
                        ElevatedExecResult::Succeeded
                    } else {
                        ElevatedExecResult::Failed(
                            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                        )
                    }
                },
            );
            let g_repair_done = Instant::now();
            assert!(
                g_repair_done >= g_rel_repair.lock().unwrap().unwrap(),
                "elevated global repair MUST block on shared `<global_root>/.lock`"
            );
            assert_eq!(repaired.outcome, CliActionOutcomeKind::Repaired);
            assert_eq!(repaired.status.status, CliStatusKind::InstalledBundled);

            // 2B. Hold global `.lock`, run elevated global uninstall -> MUST block on same lock inode,
            //     delete global link + standalone contents, and preserve `<global_root>/.lock` inode!
            let g_rel_uninst = Arc::new(Mutex::new(None::<Instant>));
            let g_rel_u_cb = Arc::clone(&g_rel_uninst);
            let gm_u = global_managed.clone();
            let gb_u = global_bin.clone();
            fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o555)).unwrap();
            let uninstalled = uninstall_cli_with_roots_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                true,
                true,
                true,
                true,
                move |shell_cmd| {
                    fs::set_permissions(&gm_u, fs::Permissions::from_mode(0o755)).unwrap();
                    let entered = Arc::new(AtomicBool::new(false));
                    let ent = Arc::clone(&entered);
                    let gm_t = gm_u.clone();
                    let rel_t = Arc::clone(&g_rel_u_cb);
                    let th = thread::spawn(move || {
                        let _lk = ScopeFileLock::acquire(&gm_t).unwrap();
                        ent.store(true, Ordering::SeqCst);
                        thread::sleep(Duration::from_millis(160));
                        *rel_t.lock().unwrap() = Some(Instant::now());
                    });
                    while !entered.load(Ordering::SeqCst) {
                        thread::sleep(Duration::from_millis(5));
                    }
                    fs::set_permissions(&gb_u, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    th.join().unwrap();
                    fs::set_permissions(&gb_u, fs::Permissions::from_mode(0o555)).unwrap();
                    if out.status.success() {
                        ElevatedExecResult::Succeeded
                    } else {
                        ElevatedExecResult::Failed(
                            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                        )
                    }
                },
            );
            let g_uninst_done = Instant::now();
            assert!(
                g_uninst_done >= g_rel_uninst.lock().unwrap().unwrap(),
                "elevated global uninstall MUST block on shared `<global_root>/.lock`"
            );
            assert!(uninstalled.failed.is_empty(), "errors: {:?}", uninstalled.failed);
            assert!(fs::symlink_metadata(&active_link).is_err());
            assert!(!has_removable_managed_cli_entries(&global_managed));
            let g_lock_after = {
                let m = fs::symlink_metadata(&g_lock_path).unwrap();
                (m.dev(), m.ino())
            };
            assert_eq!(
                g_lock_after, g_lock_before,
                "global elevated uninstall MUST preserve `<global_root>/.lock` inode"
            );

            // Second global uninstall sees only `.lock` -> already_absent == true & zero elevation!
            let second_g_uninst = uninstall_cli_with_roots_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                true,
                true,
                true,
                true,
                |_| panic!("second global uninstall must NOT invoke elevation when only .lock remains"),
            );
            assert!(second_g_uninst.already_absent);
            let g_lock_after2 = {
                let m = fs::symlink_metadata(&g_lock_path).unwrap();
                (m.dev(), m.ino())
            };
            assert_eq!(g_lock_after2, g_lock_before);

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        }
    }

    // =========================================================================
    // Regression Suite B: Interrupted Mid-Publish Crash Recovery, Immutable
    // Per-Version Hashes (Zero Fake/Mixed Hashes), & Retention Safety (User & Global)
    // =========================================================================

    #[cfg(target_os = "macos")]
    #[test]
    fn interrupted_mid_publish_recovers_cleanly_across_all_entries_with_genuine_immutable_hashes() {
        use std::os::unix::fs::PermissionsExt;

        let kp = TestMinisignKeypair::generate();
        let archive_v11_sha = compute_sha256_hex(&build_test_cli_tar_gz("0.11.0"));
        let archive_v12_sha = compute_sha256_hex(&build_test_cli_tar_gz("0.12.0"));
        let archive_v13_sha = compute_sha256_hex(&build_test_cli_tar_gz("0.13.0"));
        let server_v11 = start_version_mock_server(&kp, "0.11.0");
        let server_v12 = start_version_mock_server(&kp, "0.12.0");
        let server_v13 = start_version_mock_server(&kp, "0.13.0");
        let feed_v11 = make_test_feed(&server_v11, &kp);
        let feed_v12 = make_test_feed(&server_v12, &kp);
        let feed_v13 = make_test_feed(&server_v13, &kp);

        // --- Part 1: User scope interrupted BEFORE & AFTER `current` flip + retention ---
        {
            let root = make_temp_dir("crash-recovery-user");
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

            let ctx = StandaloneInstallContext {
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
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
            };

            tauri::async_runtime::block_on(async {
                let (v11, _) = perform_standalone_cli_install(
                    &ctx, &feed_v11, None, "darwin", "aarch64", |_, _, _| {}, |_| panic!(),
                )
                .await
                .unwrap();
                assert_eq!(v11, "0.11.0");
            });

            // Verify immutable metadata.json has genuine distinct archiveSha256 and binarySha256!
            let v11_dir = managed_cli_versions_dir(&user_managed).join("0.11.0");
            let v11_meta = load_managed_version_metadata(&v11_dir, None).unwrap();
            let v11_actual_bin_sha =
                compute_sha256_hex(&fs::read(v11_dir.join("bin/alibai")).unwrap());
            assert_eq!(v11_meta.version, "0.11.0");
            assert_eq!(v11_meta.archive_sha256, archive_v11_sha);
            assert_eq!(v11_meta.binary_sha256, v11_actual_bin_sha);
            assert_ne!(
                v11_meta.archive_sha256, v11_meta.binary_sha256,
                "archive SHA-256 and binary SHA-256 must never be mixed"
            );
            assert_ne!(v11_meta.archive_sha256, "0".repeat(64));

            // Simulate interrupted publish: corrupt state.json (wrong version) + abandoned temp file
            fs::write(
                managed_cli_state_path(&user_managed),
                r#"{"version":"0.99.0","sha256":"deadbeef","updatedAt":"2026-01-01T00:00:00Z"}"#,
            )
            .unwrap();
            fs::write(user_managed.join(".current-tmp-abandoned"), "stale").unwrap();

            // Next entry = READ-ONLY STATUS CHECK -> recognizes runnable 0.11.0 AND reconciles
            // state.json cleanly from immutable versions/0.11.0/metadata.json!
            let st_after_crash = inspect_cli_status_with_roots(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                false,
                true,
            );
            assert_eq!(st_after_crash.status, CliStatusKind::InstalledStandalone);
            assert_eq!(st_after_crash.active_version.as_deref(), Some("0.11.0"));
            assert!(!user_managed.join(".current-tmp-abandoned").exists());
            let rec_state: ManagedCliStateFile = serde_json::from_str(
                &fs::read_to_string(managed_cli_state_path(&user_managed)).unwrap(),
            )
            .unwrap();
            assert_eq!(rec_state.version, "0.11.0");
            assert_eq!(rec_state.sha256.as_deref(), Some(archive_v11_sha.as_str()));
            assert_eq!(rec_state.binary_sha256.as_deref(), Some(v11_actual_bin_sha.as_str()));

            // Upgrade 0.11.0 -> 0.12.0 -> 0.13.0 and verify retention (keeps active + 1 previous, prunes 3rd oldest!)
            tauri::async_runtime::block_on(async {
                let (v12, _) = perform_standalone_cli_install(
                    &ctx, &feed_v12, None, "darwin", "aarch64", |_, _, _| {}, |_| panic!(),
                )
                .await
                .unwrap();
                assert_eq!(v12, "0.12.0");
                assert!(managed_cli_versions_dir(&user_managed).join("0.11.0").exists());
                assert!(managed_cli_versions_dir(&user_managed).join("0.12.0").exists());

                // Simulate interrupted AFTER `current` flipped to 0.12.0 BEFORE state.json updated!
                fs::remove_file(managed_cli_state_path(&user_managed)).unwrap();
                let st_missing_state = inspect_cli_status_with_roots(
                    &active_link,
                    Some(&sidecar),
                    std::slice::from_ref(&user_bin),
                    &[],
                    Some(&home_dir),
                    Some(&user_managed),
                    None,
                    &GlobalRootOwnershipPolicy::strict_root(),
                    None,
                    None,
                    false,
                    true,
                );
                assert_eq!(st_missing_state.status, CliStatusKind::InstalledStandalone);
                assert_eq!(st_missing_state.active_version.as_deref(), Some("0.12.0"));
                let rec_v12: ManagedCliStateFile = serde_json::from_str(
                    &fs::read_to_string(managed_cli_state_path(&user_managed)).unwrap(),
                )
                .unwrap();
                assert_eq!(rec_v12.version, "0.12.0");
                assert_eq!(rec_v12.sha256.as_deref(), Some(archive_v12_sha.as_str()));

                let (v13, _) = perform_standalone_cli_install(
                    &ctx, &feed_v13, None, "darwin", "aarch64", |_, _, _| {}, |_| panic!(),
                )
                .await
                .unwrap();
                assert_eq!(v13, "0.13.0");
                // Older versions are preserved safely (no risky bulk version pruning on update!)
                assert!(managed_cli_versions_dir(&user_managed).join("0.11.0").exists());
                assert!(managed_cli_versions_dir(&user_managed).join("0.12.0").exists());
                assert!(managed_cli_versions_dir(&user_managed).join("0.13.0").exists());
            });

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 2: Global scope interrupted mid-publish recovery across status, update, repair, uninstall ---
        {
            let sandbox = make_private_tmp_sandbox("crash-recovery-global");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let global_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            let active_link = global_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o555)).unwrap();

            let home_dir = sandbox.join("home");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
            fs::create_dir_all(global_managed.parent().unwrap()).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(
                global_managed.parent().unwrap(),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();

            let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let run_mock_elev = |gb: PathBuf| {
                move |shell_cmd: &str| {
                    fs::set_permissions(&gb, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    fs::set_permissions(&gb, fs::Permissions::from_mode(0o555)).unwrap();
                    if out.status.success() {
                        ElevatedExecResult::Succeeded
                    } else {
                        ElevatedExecResult::Failed(
                            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                        )
                    }
                }
            };

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&global_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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

            tauri::async_runtime::block_on(async {
                let (v11, _) = perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    run_mock_elev(global_bin.clone()),
                )
                .await
                .unwrap();
                assert_eq!(v11, "0.11.0");
            });

            // Verify global immutable metadata.json has genuine archive + binary SHA-256!
            let g_v11_dir = managed_cli_versions_dir(&global_managed).join("0.11.0");
            let g_v11_meta = load_managed_version_metadata(&g_v11_dir, Some(&policy)).unwrap();
            assert_eq!(g_v11_meta.version, "0.11.0");
            assert_eq!(g_v11_meta.archive_sha256, archive_v11_sha);
            assert_ne!(g_v11_meta.archive_sha256, g_v11_meta.binary_sha256);

            // Simulate global mid-publish crash: stale state.json + abandoned `.staging-*` & `.current-tmp-*`
            // while `current` still points to runnable 0.11.0!
            fs::write(
                managed_cli_state_path(&global_managed),
                r#"{"version":"0.12.0","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","updatedAt":"2026-01-01T00:00:00Z"}"#,
            )
            .unwrap();
            fs::create_dir_all(global_managed.join(".staging-abandoned")).unwrap();
            fs::write(global_managed.join(".current-tmp-abandoned"), "stale").unwrap();

            // 1. Status check immediately recognizes runnable global 0.11.0!
            let g_status = inspect_cli_status_with_roots(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                true,
                true,
            );
            assert_eq!(g_status.status, CliStatusKind::InstalledStandalone);
            assert_eq!(g_status.active_version.as_deref(), Some("0.11.0"));

            // 2. Next global update to 0.12.0 cleans stale temp files and succeeds cleanly!
            let g_rec = load_global_cli_install_receipt_with_policy(&global_managed, &policy)
                .unwrap();
            let ctx2 = StandaloneInstallContext {
                global_receipt: g_rec.as_ref(),
                ..ctx.clone()
            };
            tauri::async_runtime::block_on(async {
                let (v12, st12) = perform_standalone_cli_install(
                    &ctx2,
                    &feed_v12,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    run_mock_elev(global_bin.clone()),
                )
                .await
                .unwrap();
                assert_eq!(v12, "0.12.0");
                assert_eq!(st12.active_version.as_deref(), Some("0.12.0"));
            });
            assert!(!global_managed.join(".staging-abandoned").exists());
            assert!(!global_managed.join(".current-tmp-abandoned").exists());

            // 3. Simulate global crash AFTER `current` flipped to 0.12.0 and BEFORE state.json &
            //    receipt.json updated (missing state.json and missing receipt.json!).
            fs::remove_file(managed_cli_state_path(&global_managed)).unwrap();
            fs::remove_file(managed_cli_receipt_path(&global_managed)).unwrap();

            // Status check STILL recognizes runnable global 0.12.0!
            let g_status_after = inspect_cli_status_with_roots(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                true,
                true,
            );
            assert_eq!(g_status_after.status, CliStatusKind::InstalledStandalone);
            assert_eq!(g_status_after.active_version.as_deref(), Some("0.12.0"));

            // Next global update to 0.13.0 reconciles & succeeds cleanly!
            tauri::async_runtime::block_on(async {
                let (v13, st13) = perform_standalone_cli_install(
                    &ctx,
                    &feed_v13,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    run_mock_elev(global_bin.clone()),
                )
                .await
                .unwrap();
                assert_eq!(v13, "0.13.0");
                assert_eq!(st13.active_version.as_deref(), Some("0.13.0"));
            });
            let g_state_13: ManagedCliStateFile = serde_json::from_str(
                &fs::read_to_string(managed_cli_state_path(&global_managed)).unwrap(),
            )
            .unwrap();
            assert_eq!(g_state_13.version, "0.13.0");
            assert_eq!(g_state_13.sha256.as_deref(), Some(archive_v13_sha.as_str()));
            assert!(managed_cli_versions_dir(&global_managed).join("0.12.0").exists());
            assert!(managed_cli_versions_dir(&global_managed).join("0.11.0").exists());

            // 4. Even with missing state.json & receipt.json again, global uninstall recognizes
            //    runnable standalone CLI and cleans up cleanly while preserving `.lock`!
            fs::remove_file(managed_cli_state_path(&global_managed)).unwrap();
            fs::remove_file(managed_cli_receipt_path(&global_managed)).unwrap();
            let cleaned = uninstall_cli_with_roots_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                true,
                true,
                true,
                true,
                run_mock_elev(global_bin.clone()),
            );
            assert!(cleaned.failed.is_empty(), "errors: {:?}", cleaned.failed);
            assert!(fs::symlink_metadata(&active_link).is_err());

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        }
    }

    // =========================================================================
    // Regression Suite C: Pre-Read Receipt Type/Ownership/ACL Rejection on Status
    // & Install Entry + Hardened Elevated Extraction Tree Verification
    // =========================================================================

    #[cfg(target_os = "macos")]
    #[test]
    fn pre_read_receipt_validation_and_elevated_extraction_tree_hardening() {
        use crate::cli_install::{
            load_cli_install_receipt_from_path_checked,
            load_global_cli_install_receipt_with_policy,
        };
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let sandbox = make_private_tmp_sandbox("receipt-extract-hardening");
        let uid = current_test_uid();
        let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
        let g_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
        fs::create_dir_all(&g_managed).unwrap();
        for d in [
            sandbox.join("global-root"),
            sandbox.join("global-root/dev.alibai.desktop"),
            g_managed.clone(),
        ] {
            fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let g_rec_path = managed_cli_receipt_path(&g_managed);
        let valid_rec_json = r#"{"linkPath":"/usr/local/bin/alibai","targetPath":"/tmp/x"}"#;

        // 1. Symlinked global receipt -> REJECTED before reading!
        let real_other = sandbox.join("other-receipt.json");
        fs::write(&real_other, valid_rec_json).unwrap();
        std::os::unix::fs::symlink(&real_other, &g_rec_path).unwrap();
        assert!(
            load_global_cli_install_receipt_with_policy(&g_managed, &policy).is_err(),
            "symlinked global receipt must be rejected BEFORE reading"
        );
        assert!(
            snapshot_receipt_file(&g_rec_path, Some(&policy)).is_err(),
            "snapshot_receipt_file must reject symlinked receipt"
        );
        fs::remove_file(&g_rec_path).unwrap();

        // 2. FIFO (named pipe) receipt -> REJECTED immediately without hanging!
        let mkfifo_ok = Command::new("/usr/bin/mkfifo")
            .arg(&g_rec_path)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if mkfifo_ok {
            let t0 = Instant::now();
            assert!(
                load_global_cli_install_receipt_with_policy(&g_managed, &policy).is_err(),
                "FIFO global receipt must be rejected BEFORE open/read without hanging"
            );
            assert!(t0.elapsed() < Duration::from_secs(2));
            fs::remove_file(&g_rec_path).unwrap();
        }

        // 3. Group/world-writable receipt (0666) -> REJECTED before reading on BOTH global & user!
        fs::write(&g_rec_path, valid_rec_json).unwrap();
        fs::set_permissions(&g_rec_path, fs::Permissions::from_mode(0o666)).unwrap();
        assert!(
            load_global_cli_install_receipt_with_policy(&g_managed, &policy).is_err(),
            "world-writable global receipt must be rejected BEFORE reading"
        );
        assert!(
            load_cli_install_receipt_from_path_checked(&g_rec_path, None).is_err(),
            "world-writable user receipt must be rejected BEFORE reading"
        );

        // 4. Wrong-owner global receipt (policy expects uid != current uid) -> REJECTED before reading!
        fs::set_permissions(&g_rec_path, fs::Permissions::from_mode(0o644)).unwrap();
        let wrong_owner_policy = GlobalRootOwnershipPolicy::for_isolated_test(
            uid.saturating_add(1),
            g_rec_path.clone(),
        );
        assert!(
            load_global_cli_install_receipt_with_policy(&g_managed, &wrong_owner_policy).is_err(),
            "wrong-owner global receipt must be rejected BEFORE reading"
        );

        // 5. macOS unsafe write ACL on receipt -> REJECTED before reading on BOTH global & user!
        #[cfg(target_os = "macos")]
        {
            let acl_added = Command::new("/bin/chmod")
                .args(["+a", "everyone allow write"])
                .arg(&g_rec_path)
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if acl_added {
                assert!(
                    load_global_cli_install_receipt_with_policy(&g_managed, &policy).is_err(),
                    "ACL-writable global receipt must be rejected BEFORE reading"
                );
                assert!(
                    load_cli_install_receipt_from_path_checked(&g_rec_path, None).is_err(),
                    "ACL-writable user receipt must be rejected BEFORE reading"
                );
                let _ = Command::new("/bin/chmod").args(["-N"]).arg(&g_rec_path).status();
            }
        }
        // Clean 0644 receipt owned by expected uid -> accepted!
        assert!(load_global_cli_install_receipt_with_policy(&g_managed, &policy)
            .unwrap()
            .is_some());
        fs::remove_file(&g_rec_path).unwrap();

        // 6. Hardened elevated extraction:
        //    - Verify bsdtar metadata-suppression flags in generated command
        //    - Verify symlink entry inside archive fed to elevated script is REJECTED BEFORE activation,
        //      keeping existing runnable CLI completely untouched!
        let g_sidecar = create_fake_binary(
            &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "0.10.0",
        );
        let g_bin = sandbox.join("readonly-global-bin");
        fs::create_dir_all(&g_bin).unwrap();
        let g_link = g_bin.join("alibai");
        std::os::unix::fs::symlink(&g_sidecar, &g_link).unwrap();
        fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o555)).unwrap();

        let malicious_tar_path = sandbox.join("malicious-symlink.tar.gz");
        let mut tar_buf = Vec::new();
        {
            let enc = GzEncoder::new(&mut tar_buf, Compression::default());
            let mut builder = tar::Builder::new(enc);

            let bin_script = b"#!/bin/sh\necho 0.11.0\n";
            let mut h = tar::Header::new_gnu();
            h.set_size(bin_script.len() as u64);
            h.set_mode(0o777);
            h.set_cksum();
            builder.append_data(&mut h, "bin/alibai", &bin_script[..]).unwrap();

            for rel in [
                "resources/viewer/index.html",
                "resources/browser/grouped-evidence.js",
                "resources/skills/alibai/SKILL.md",
            ] {
                let data = b"ok\n";
                let mut rh = tar::Header::new_gnu();
                rh.set_size(data.len() as u64);
                rh.set_mode(0o666);
                rh.set_cksum();
                builder.append_data(&mut rh, rel, &data[..]).unwrap();
            }

            // Inject a forbidden symlink entry!
            let mut sh = tar::Header::new_gnu();
            sh.set_entry_type(tar::EntryType::Symlink);
            sh.set_size(0);
            sh.set_mode(0o777);
            sh.set_link_name("/etc/passwd").unwrap();
            sh.set_cksum();
            builder.append_data(&mut sh, "resources/evil-link", std::io::empty()).unwrap();

            builder.into_inner().unwrap().finish().unwrap();
        }
        fs::write(&malicious_tar_path, &tar_buf).unwrap();
        let mal_meta = fs::symlink_metadata(&malicious_tar_path).unwrap();
        let mal_sha = compute_sha256_hex(&tar_buf);
        let bin_sha = compute_sha256_hex(b"#!/bin/sh\necho 0.11.0\n");

        let link_meta = fs::symlink_metadata(&g_link).unwrap();
        let link_raw = fs::read_link(&g_link).unwrap();
        let vmeta_json = serialize_version_metadata_json(
            "0.11.0",
            &mal_sha,
            &bin_sha,
            "2026-01-01T00:00:00Z",
        )
        .unwrap();
        let state_json = serialize_managed_state_json(
            "0.11.0",
            &mal_sha,
            &bin_sha,
            "2026-01-01T00:00:00Z",
        )
        .unwrap();
        let rec_json = serde_json::to_string(&CliInstallReceipt {
            link_path: g_link.display().to_string(),
            target_path: managed_cli_current_link(&g_managed).display().to_string(),
        })
        .unwrap();

        let elev_cmd = build_elevated_global_cli_update_shell_command(
            &ElevatedGlobalCliUpdateRequest {
                active_link: &g_link,
                expected_link: ExpectedSymlinkIdentity {
                    raw_target: &link_raw,
                    dev: link_meta.dev(),
                    ino: link_meta.ino(),
                },
                already_points_to_managed_current: false,
                expected_current: None,
                expected_receipt: ExpectedReceiptState::Absent,
                expected_active_version: "0.10.0",
                global_managed_root: &g_managed,
                staged_archive_path: &malicious_tar_path,
                expected_archive_dev: mal_meta.dev(),
                expected_archive_ino: mal_meta.ino(),
                expected_archive_size: tar_buf.len() as u64,
                max_archive_bytes: MAX_ARCHIVE_BYTES,
                expected_archive_sha256: &mal_sha,
                expected_binary_sha256: &bin_sha,
                version_dir_name: "0.11.0",
                version_metadata_json_content: &vmeta_json,
                state_json_content: &state_json,
                receipt_json_content: &rec_json,
                unique_suffix: "mal-sym-1",
                allow_override_for_qa: true,
                ownership_policy: &policy,
            },
        )
        .unwrap();

        assert!(elev_cmd.contains("--no-same-owner"));
        assert!(elev_cmd.contains("--no-same-permissions"));
        assert!(elev_cmd.contains("--no-acls"));
        assert!(elev_cmd.contains("--no-xattrs"));
        assert!(elev_cmd.contains("--no-fflags"));
        assert!(elev_cmd.contains("--no-mac-metadata"));

        fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let out = Command::new("/bin/sh").arg("-c").arg(&elev_cmd).output().unwrap();
        fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o555)).unwrap();
        assert!(
            !out.status.success(),
            "elevated extraction MUST reject symlink entry in extracted tree BEFORE activation"
        );
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.to_ascii_lowercase().contains("symlink entry"),
            "unexpected stderr: {stderr}"
        );
        assert_eq!(
            probe_cli_version(&g_link).as_deref(),
            Some("0.10.0"),
            "existing runnable CLI MUST stay intact after rejected elevated extraction"
        );
        assert!(!managed_cli_current_link(&g_managed).exists());
        assert!(!managed_cli_versions_dir(&g_managed).join("0.11.0").exists());

        // 7. Hardlink entry inside archive -> REJECTED inside elevated extraction BEFORE activation!
        let hardlink_tar_path = sandbox.join("malicious-hardlink.tar.gz");
        let mut hl_buf = Vec::new();
        {
            let enc = GzEncoder::new(&mut hl_buf, Compression::default());
            let mut builder = tar::Builder::new(enc);
            let bin_script = b"#!/bin/sh\necho 0.11.0\n";
            let mut h = tar::Header::new_gnu();
            h.set_size(bin_script.len() as u64);
            h.set_mode(0o755);
            h.set_cksum();
            builder.append_data(&mut h, "bin/alibai", &bin_script[..]).unwrap();
            for rel in [
                "resources/viewer/index.html",
                "resources/browser/grouped-evidence.js",
                "resources/skills/alibai/SKILL.md",
            ] {
                let data = b"ok\n";
                let mut rh = tar::Header::new_gnu();
                rh.set_size(data.len() as u64);
                rh.set_mode(0o644);
                rh.set_cksum();
                builder.append_data(&mut rh, rel, &data[..]).unwrap();
            }
            let mut hlh = tar::Header::new_gnu();
            hlh.set_entry_type(tar::EntryType::Link);
            hlh.set_size(0);
            hlh.set_mode(0o644);
            hlh.set_link_name("resources/viewer/index.html").unwrap();
            hlh.set_cksum();
            builder.append_data(&mut hlh, "resources/viewer/hardlink-copy.html", std::io::empty()).unwrap();
            builder.into_inner().unwrap().finish().unwrap();
        }
        fs::write(&hardlink_tar_path, &hl_buf).unwrap();
        let hl_meta = fs::symlink_metadata(&hardlink_tar_path).unwrap();
        let hl_sha = compute_sha256_hex(&hl_buf);
        let hl_cmd = build_elevated_global_cli_update_shell_command(
            &ElevatedGlobalCliUpdateRequest {
                active_link: &g_link,
                expected_link: ExpectedSymlinkIdentity {
                    raw_target: &link_raw,
                    dev: link_meta.dev(),
                    ino: link_meta.ino(),
                },
                already_points_to_managed_current: false,
                expected_current: None,
                expected_receipt: ExpectedReceiptState::Absent,
                expected_active_version: "0.10.0",
                global_managed_root: &g_managed,
                staged_archive_path: &hardlink_tar_path,
                expected_archive_dev: hl_meta.dev(),
                expected_archive_ino: hl_meta.ino(),
                expected_archive_size: hl_buf.len() as u64,
                max_archive_bytes: MAX_ARCHIVE_BYTES,
                expected_archive_sha256: &hl_sha,
                expected_binary_sha256: &bin_sha,
                version_dir_name: "0.11.0",
                version_metadata_json_content: &vmeta_json,
                state_json_content: &state_json,
                receipt_json_content: &rec_json,
                unique_suffix: "mal-hl-1",
                allow_override_for_qa: true,
                ownership_policy: &policy,
            },
        )
        .unwrap();
        fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let hl_out = Command::new("/bin/sh").arg("-c").arg(&hl_cmd).output().unwrap();
        fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o555)).unwrap();
        assert!(!hl_out.status.success(), "hardlink inside archive must be rejected before activation");
        assert!(
            String::from_utf8_lossy(&hl_out.stderr)
                .to_ascii_lowercase()
                .contains("hardlinked"),
            "unexpected stderr: {}",
            String::from_utf8_lossy(&hl_out.stderr)
        );
        assert_eq!(probe_cli_version(&g_link).as_deref(), Some("0.10.0"));
        assert!(!managed_cli_current_link(&g_managed).exists());

        // 8. Archive with wrong extracted binary SHA-256 -> REJECTED inside elevated extraction BEFORE activation!
        let good_tar = build_test_cli_tar_gz("0.11.0");
        let good_tar_path = sandbox.join("good-tar-bad-binsha.tar.gz");
        fs::write(&good_tar_path, &good_tar).unwrap();
        let gt_meta = fs::symlink_metadata(&good_tar_path).unwrap();
        let gt_sha = compute_sha256_hex(&good_tar);
        let wrong_bin_sha = "f".repeat(64);
        let bad_bsha_cmd = build_elevated_global_cli_update_shell_command(
            &ElevatedGlobalCliUpdateRequest {
                active_link: &g_link,
                expected_link: ExpectedSymlinkIdentity {
                    raw_target: &link_raw,
                    dev: link_meta.dev(),
                    ino: link_meta.ino(),
                },
                already_points_to_managed_current: false,
                expected_current: None,
                expected_receipt: ExpectedReceiptState::Absent,
                expected_active_version: "0.10.0",
                global_managed_root: &g_managed,
                staged_archive_path: &good_tar_path,
                expected_archive_dev: gt_meta.dev(),
                expected_archive_ino: gt_meta.ino(),
                expected_archive_size: good_tar.len() as u64,
                max_archive_bytes: MAX_ARCHIVE_BYTES,
                expected_archive_sha256: &gt_sha,
                expected_binary_sha256: &wrong_bin_sha,
                version_dir_name: "0.11.0",
                version_metadata_json_content: &vmeta_json,
                state_json_content: &state_json,
                receipt_json_content: &rec_json,
                unique_suffix: "bad-bsha-1",
                allow_override_for_qa: true,
                ownership_policy: &policy,
            },
        )
        .unwrap();
        fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let bsha_out = Command::new("/bin/sh").arg("-c").arg(&bad_bsha_cmd).output().unwrap();
        fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o555)).unwrap();
        assert!(!bsha_out.status.success(), "extracted binary SHA-256 mismatch must be rejected");
        assert!(
            String::from_utf8_lossy(&bsha_out.stderr)
                .to_ascii_lowercase()
                .contains("binary sha-256 mismatch"),
            "unexpected stderr: {}",
            String::from_utf8_lossy(&bsha_out.stderr)
        );
        assert_eq!(probe_cli_version(&g_link).as_deref(), Some("0.10.0"));
        assert!(!managed_cli_current_link(&g_managed).exists());

        let _ = fs::set_permissions(&g_bin, fs::Permissions::from_mode(0o755));
        let _ = fs::remove_dir_all(&sandbox);
    }

    // =========================================================================
    // Regression Suite D: First User-Scope Transition Lossless Swap Against
    // Third-Party Race + Monotonic Version Enforcement Under Lock (User & Global)
    // =========================================================================

    #[cfg(target_os = "macos")]
    #[test]
    fn first_user_transition_lossless_third_party_race_and_monotonic_version_enforcement() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let kp = TestMinisignKeypair::generate();
        let server_v11 = start_version_mock_server(&kp, "0.11.0");
        let server_v12 = start_version_mock_server(&kp, "0.12.0");
        let feed_v11 = make_test_feed(&server_v11, &kp);
        let feed_v12 = make_test_feed(&server_v12, &kp);

        // --- Part 1: First user-scope transition microsecond race -> lossless preservation! ---
        {
            let root = make_temp_dir("first-user-lossless-race");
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
            let receipt_file = root.join("config/cli-install-receipt.json");

            let third_party_id = Arc::new(Mutex::new(None::<(u64, u64)>));
            let tp_id_cb = Arc::clone(&third_party_id);
            let third_party_body = "#!/bin/sh\necho 9.9.9-npm-third-party\n";

            // Inject a third-party binary right AFTER the final pre-swap check and RIGHT BEFORE
            // `swap_verified_symlink_lossless` (`renamex_np(..., RENAME_SWAP)` on macOS)!
            let _hook_guard = set_test_pre_swap_hook(&active_link, Box::new(move |dest_link: &Path| {
                let tmp_tp = dest_link.parent().unwrap().join(".third-party-race");
                fs::write(&tmp_tp, third_party_body).unwrap();
                fs::set_permissions(&tmp_tp, fs::Permissions::from_mode(0o755)).unwrap();
                fs::rename(&tmp_tp, dest_link).unwrap();
                let m = fs::symlink_metadata(dest_link).unwrap();
                *tp_id_cb.lock().unwrap() = Some((m.dev(), m.ino()));
            }));

            let ctx = StandaloneInstallContext {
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
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: Some(&receipt_file),
            };

            let err = tauri::async_runtime::block_on(async {
                perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    |_| panic!("no elevation"),
                )
                .await
                .unwrap_err()
            });
            assert_eq!(
                err.code, "slot_changed",
                "microsecond third-party slot race MUST be detected and aborted"
            );

            // Prove the raced-in third-party binary was preserved with ZERO loss and EXACT SAME INODE!
            let after_meta = fs::symlink_metadata(&active_link).unwrap();
            assert!(!after_meta.file_type().is_symlink() && after_meta.is_file());
            assert_eq!(
                (after_meta.dev(), after_meta.ino()),
                third_party_id.lock().unwrap().unwrap(),
                "third-party binary must be restored with its exact original inode"
            );
            assert_eq!(fs::read_to_string(&active_link).unwrap(), third_party_body);
            assert!(!managed_cli_current_link(&user_managed).exists());
            assert!(!receipt_file.exists(), "receipt must NOT be written when swap aborted");

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 2: Monotonic version enforcement under lock (User scope) ---
        {
            let root = make_temp_dir("monotonic-user");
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

            let ctx = StandaloneInstallContext {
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
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: None,
            };

            // Install 0.12.0 first
            tauri::async_runtime::block_on(async {
                let (v12, _) = perform_standalone_cli_install(
                    &ctx, &feed_v12, None, "darwin", "aarch64", |_, _, _| {}, |_| panic!(),
                )
                .await
                .unwrap();
                assert_eq!(v12, "0.12.0");

                // Stale feed offering older 0.11.0 MUST be rejected with `downgrade_rejected`!
                let err_down = perform_standalone_cli_install(
                    &ctx, &feed_v11, None, "darwin", "aarch64", |_, _, _| {}, |_| panic!(),
                )
                .await
                .unwrap_err();
                assert_eq!(err_down.code, "downgrade_rejected");
                assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.12.0"));

                // Direct lock-scoped monotonic helper also rejects downgrade & equal version!
                let err_lock_down = enforce_monotonic_upgrade_under_lock(
                    &active_link,
                    &user_managed,
                    Some("0.10.0"),
                    "0.11.0",
                    true,
                )
                .unwrap_err();
                assert_eq!(err_lock_down.code, "downgrade_rejected");
                let err_lock_eq = enforce_monotonic_upgrade_under_lock(
                    &active_link,
                    &user_managed,
                    Some("0.10.0"),
                    "0.12.0",
                    true,
                )
                .unwrap_err();
                assert_eq!(err_lock_eq.code, "already_up_to_date");
            });

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 3: Monotonic version enforcement inside root Perl under global flock ---
        {
            let sandbox = make_private_tmp_sandbox("monotonic-global");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let global_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            let active_link = global_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o555)).unwrap();

            let home_dir = sandbox.join("home");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
            fs::create_dir_all(global_managed.parent().unwrap()).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(
                global_managed.parent().unwrap(),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&global_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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

            let gb_inst = global_bin.clone();
            tauri::async_runtime::block_on(async {
                let (v12, _) = perform_standalone_cli_install(
                    &ctx,
                    &feed_v12,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    move |shell_cmd| {
                        fs::set_permissions(&gb_inst, fs::Permissions::from_mode(0o755)).unwrap();
                        let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                        fs::set_permissions(&gb_inst, fs::Permissions::from_mode(0o555)).unwrap();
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
                .unwrap();
                assert_eq!(v12, "0.12.0");

                // 3A. Stale feed (0.11.0) rejected by updater before download!
                let err_g_down = perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    |_| panic!("downgrade must be rejected before invoking elevation"),
                )
                .await
                .unwrap_err();
                assert_eq!(err_g_down.code, "downgrade_rejected");
            });

            // 3B. Direct invocation of elevated global Perl script targeting older 0.11.0 even with
            //     matching slot/current/receipt commitment MUST be rejected inside root `flock`!
            let archive_v11_bytes = build_test_cli_tar_gz("0.11.0");
            let archive_v11_sha = compute_sha256_hex(&archive_v11_bytes);
            let staged_v11 = sandbox.join("staged-v11.tar.gz");
            fs::write(&staged_v11, &archive_v11_bytes).unwrap();
            let sm = fs::symlink_metadata(&staged_v11).unwrap();
            let link_m = fs::symlink_metadata(&active_link).unwrap();
            let link_raw = fs::read_link(&active_link).unwrap();
            let g_cur = managed_cli_current_link(&global_managed);
            let cur_m = fs::symlink_metadata(&g_cur).unwrap();
            let cur_raw = fs::read_link(&g_cur).unwrap();
            let rec_path = managed_cli_receipt_path(&global_managed);
            let rec_m = fs::symlink_metadata(&rec_path).unwrap();
            let rec_sha = compute_sha256_hex(&fs::read(&rec_path).unwrap());

            let fake_bin_sha = "b".repeat(64);
            let vmeta_json = serialize_version_metadata_json(
                "0.11.0",
                &archive_v11_sha,
                &fake_bin_sha,
                "2026-01-01T00:00:00Z",
            )
            .unwrap();
            let state_json = serialize_managed_state_json(
                "0.11.0",
                &archive_v11_sha,
                &fake_bin_sha,
                "2026-01-01T00:00:00Z",
            )
            .unwrap();
            let rec_json = fs::read_to_string(&rec_path).unwrap();

            let cmd_down = build_elevated_global_cli_update_shell_command(
                &ElevatedGlobalCliUpdateRequest {
                    active_link: &active_link,
                    expected_link: ExpectedSymlinkIdentity {
                        raw_target: &link_raw,
                        dev: link_m.dev(),
                        ino: link_m.ino(),
                    },
                    already_points_to_managed_current: true,
                    expected_current: Some(ExpectedSymlinkIdentity {
                        raw_target: &cur_raw,
                        dev: cur_m.dev(),
                        ino: cur_m.ino(),
                    }),
                    expected_receipt: ExpectedReceiptState::Present {
                        dev: rec_m.dev(),
                        ino: rec_m.ino(),
                        sha256: &rec_sha,
                    },
                    expected_active_version: "0.10.0", // intentionally stale!
                    global_managed_root: &global_managed,
                    staged_archive_path: &staged_v11,
                    expected_archive_dev: sm.dev(),
                    expected_archive_ino: sm.ino(),
                    expected_archive_size: archive_v11_bytes.len() as u64,
                    max_archive_bytes: MAX_ARCHIVE_BYTES,
                    expected_archive_sha256: &archive_v11_sha,
                    expected_binary_sha256: &fake_bin_sha,
                    version_dir_name: "0.11.0",
                    version_metadata_json_content: &vmeta_json,
                    state_json_content: &state_json,
                    receipt_json_content: &rec_json,
                    unique_suffix: "down-root-1",
                    allow_override_for_qa: true,
                    ownership_policy: &policy,
                },
            )
            .unwrap();

            let out = Command::new("/bin/sh").arg("-c").arg(&cmd_down).output().unwrap();
            assert_eq!(
                out.status.code(),
                Some(78),
                "elevated root script MUST reject downgrade under flock with exit 78; stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert_eq!(
                probe_cli_version(&active_link).as_deref(),
                Some("0.12.0"),
                "active global CLI 0.12.0 MUST stay untouched"
            );

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_fail_closed_scope_locks_and_post_lock_slot_recheck_across_production_entry_points() {
        use crate::cli_install::{
            install_cli_with_roots_receipt_path_and_runner, save_cli_install_receipt_to_path,
            uninstall_cli_with_roots_receipt_path_and_runner,
        };
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        // --- Part 1: Unsafe user `.lock` (symlink AND group/world-writable 0666) aborts ALL
        //     production user mutation entry points with 0 writes (install, repair, reinstall,
        //     late PATH-selected user slot, uninstall, update). ---
        {
            let root = make_temp_dir("fail-closed-user-lock");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            let global_bin = root.join("global-bin");
            fs::create_dir_all(&user_bin).unwrap();
            fs::create_dir_all(&global_bin).unwrap();
            let sidecar =
                create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "0.10.0");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            fs::create_dir_all(&user_managed).unwrap();
            let active_link = user_bin.join("alibai");
            let global_target_link = global_bin.join("alibai");
            let receipt_file = root.join("config/cli-install-receipt.json");
            let lock_path = managed_cli_lock_path(&user_managed);

            // Subcase 1A: Fresh user-scope install fails closed when `.lock` is a symlink.
            let decoy = root.join("decoy-lock");
            fs::write(&decoy, b"decoy").unwrap();
            std::os::unix::fs::symlink(&decoy, &lock_path).unwrap();

            let user_install = install_cli_with_roots_receipt_path_and_runner(
                &global_target_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                CliInstallOptions {
                    user_scope: true,
                    ..Default::default()
                },
                false,
                |_| panic!("no elevation"),
            );
            assert_eq!(user_install.outcome, CliActionOutcomeKind::Failed);
            assert!(
                fs::symlink_metadata(&active_link).is_err(),
                "fresh user install MUST NOT create symlink when user lock fails"
            );
            assert!(!receipt_file.exists(), "receipt must not be written when lock fails");

            // Subcase 1B: Existing user standalone CLI + group/world-writable `.lock` (0666):
            //   repair, reinstall (including late PATH-selected user slot when target_link is global!),
            //   uninstall, and update MUST ALL fail closed with 0 writes!
            fs::remove_file(&lock_path).unwrap();
            let v11_bin = create_fake_binary(
                &managed_cli_versions_dir(&user_managed).join("0.11.0/bin/alibai"),
                "0.11.0",
            );
            let managed_current = managed_cli_current_link(&user_managed);
            std::os::unix::fs::symlink(&v11_bin, &managed_current).unwrap();
            std::os::unix::fs::symlink(&managed_current, &active_link).unwrap();
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &managed_current).unwrap();

            // Corrupt lock permissions to 0666 (group/world writable)
            fs::write(&lock_path, b"").unwrap();
            fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o666)).unwrap();

            let link_meta_before = fs::symlink_metadata(&active_link).unwrap();
            let receipt_before = fs::read(&receipt_file).unwrap();

            // Late PATH-selected user slot (`target_link` = global_target_link, PATH has `user_bin`!)
            let repair_res = install_cli_with_roots_receipt_path_and_runner(
                &global_target_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                CliInstallOptions {
                    repair_only: true,
                    ..Default::default()
                },
                false,
                |_| panic!("no elevation"),
            );
            assert_eq!(repair_res.outcome, CliActionOutcomeKind::Failed);
            assert_eq!(
                fs::read_link(&active_link).unwrap(),
                managed_current,
                "repair MUST NOT mutate active_link when user lock validation fails"
            );
            assert_eq!(
                fs::symlink_metadata(&active_link).unwrap().ino(),
                link_meta_before.ino()
            );
            assert_eq!(fs::read(&receipt_file).unwrap(), receipt_before);

            let reinstall_res = install_cli_with_roots_receipt_path_and_runner(
                &global_target_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                CliInstallOptions {
                    replace_existing: true,
                    ..Default::default()
                },
                false,
                |_| panic!("no elevation"),
            );
            assert_eq!(reinstall_res.outcome, CliActionOutcomeKind::Failed);
            assert_eq!(fs::read_link(&active_link).unwrap(), managed_current);
            assert_eq!(fs::read(&receipt_file).unwrap(), receipt_before);

            // Uninstall MUST abort ALL user-scope mutations when user lock fails!
            let uninstall_res = uninstall_cli_with_roots_receipt_path_and_runner(
                &global_target_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                false,
                false,
                true,
                |_| panic!("no elevation"),
            );
            assert!(!uninstall_res.failed.is_empty());
            assert!(
                uninstall_res.removed.is_empty(),
                "uninstall MUST perform 0 removals when user scope lock fails"
            );
            assert_eq!(
                fs::read_link(&active_link).unwrap(),
                managed_current,
                "active_link MUST remain intact when uninstall lock fails"
            );
            assert!(
                v11_bin.is_file(),
                "managed versions MUST remain intact when uninstall lock fails"
            );
            assert_eq!(
                fs::read(&receipt_file).unwrap(),
                receipt_before,
                "user receipt MUST remain intact when uninstall lock fails"
            );

            // Update MUST fail closed when user lock validation fails!
            let kp = TestMinisignKeypair::generate();
            let server_v12 = start_version_mock_server(&kp, "0.12.0");
            let feed_v12 = make_test_feed(&server_v12, &kp);
            let ctx = StandaloneInstallContext {
                target_link: &global_target_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &root.join("unused-global"),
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
                receipt_path_override: Some(&receipt_file),
            };
            tauri::async_runtime::block_on(async {
                let err = perform_standalone_cli_install(
                    &ctx,
                    &feed_v12,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    |_| panic!("no elevation"),
                )
                .await
                .expect_err("update MUST fail closed on unsafe user `.lock`");
                assert_eq!(err.code, "install_failed");
            });
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));
            assert_eq!(fs::read(&receipt_file).unwrap(), receipt_before);

            // Subcase 1C: Post-lock slot ownership re-check!
            // Restore valid 0600 `.lock`. Hold lock in background thread while starting `repair`
            // (with late PATH-selected user slot!). While `repair` waits on the lock, replace
            // `active_link` with a third-party CLI! When lock is released, `repair` MUST re-verify
            // slot ownership and ABORT without overwriting the third-party CLI!
            fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600)).unwrap();
            let third_party = create_fake_binary(&root.join("third-party-cli"), "9.9.9");
            let entered = Arc::new(AtomicBool::new(false));
            let ent_t = Arc::clone(&entered);
            let um_t = user_managed.clone();
            let link_t = active_link.clone();
            let tp_t = third_party.clone();
            let holder = thread::spawn(move || {
                let _lk = ScopeFileLock::acquire(&um_t).unwrap();
                ent_t.store(true, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(140));
                // Replace the user slot with a third-party CLI while `repair` is waiting on the lock!
                fs::remove_file(&link_t).unwrap();
                fs::copy(&tp_t, &link_t).unwrap();
                fs::set_permissions(&link_t, fs::Permissions::from_mode(0o755)).unwrap();
            });
            while !entered.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(5));
            }
            let race_repair = install_cli_with_roots_receipt_path_and_runner(
                &global_target_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                CliInstallOptions {
                    repair_only: true,
                    ..Default::default()
                },
                false,
                |_| panic!("no elevation"),
            );
            holder.join().unwrap();
            assert_eq!(
                race_repair.outcome,
                CliActionOutcomeKind::ExistingCommandFound,
                "post-lock re-check MUST block repair after slot became third-party"
            );
            assert!(
                !fs::symlink_metadata(&active_link)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "third-party regular file MUST be preserved untouched"
            );
            assert_eq!(
                fs::read(&active_link).unwrap(),
                fs::read(&third_party).unwrap(),
                "third-party CLI bytes MUST be 100% preserved"
            );

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 2: Elevated global repair & uninstall enforce identical POSIX + ACL + identity
        //     lock checks (group-writable `.lock` or symlink `.lock` aborts with 0 mutations)! ---
        {
            let sandbox = make_private_tmp_sandbox("fail-closed-global-lock");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let global_bin = sandbox.join("global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755)).unwrap();
            let active_link = global_bin.join("alibai");
            let home_dir = sandbox.join("home");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
            fs::create_dir_all(managed_cli_versions_dir(&global_managed)).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(
                global_managed.parent().unwrap(),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o755)).unwrap();
            let v11_bin = create_fake_binary(
                &managed_cli_versions_dir(&global_managed).join("0.11.0/bin/alibai"),
                "0.11.0",
            );
            let global_current = managed_cli_current_link(&global_managed);
            std::os::unix::fs::symlink(&v11_bin, &global_current).unwrap();
            std::os::unix::fs::symlink(&global_current, &active_link).unwrap();

            // Corrupt global `.lock` to group/world-writable `0666`!
            let g_lock = managed_cli_lock_path(&global_managed);
            fs::write(&g_lock, b"").unwrap();
            fs::set_permissions(&g_lock, fs::Permissions::from_mode(0o666)).unwrap();

            let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let elev_called = Arc::new(AtomicBool::new(false));
            let elev_called_r = Arc::clone(&elev_called);
            let g_repair = install_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                None,
                true,
                CliInstallOptions {
                    repair_only: true,
                    elevate: true,
                    ..Default::default()
                },
                true,
                move |_cmd| {
                    elev_called_r.store(true, Ordering::SeqCst);
                    ElevatedExecResult::Succeeded
                },
            );
            assert_eq!(g_repair.outcome, CliActionOutcomeKind::Failed);
            assert!(
                !elev_called.load(Ordering::SeqCst),
                "elevated global repair MUST fail closed before running when global `.lock` is unsafe"
            );
            assert_eq!(fs::read_link(&active_link).unwrap(), global_current);

            let elev_called_u = Arc::clone(&elev_called);
            let g_uninst = uninstall_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                None,
                true,
                true,
                true,
                true,
                move |_cmd| {
                    elev_called_u.store(true, Ordering::SeqCst);
                    ElevatedExecResult::Succeeded
                },
            );
            assert!(!g_uninst.failed.is_empty());
            assert!(g_uninst.removed.is_empty());
            assert!(
                !elev_called.load(Ordering::SeqCst),
                "elevated global uninstall MUST fail closed when global `.lock` is unsafe"
            );
            assert_eq!(fs::read_link(&active_link).unwrap(), global_current);
            assert!(v11_bin.is_file());

            // Also verify the elevated Perl scripts themselves reject a `0666` `.lock` created AFTER
            // command generation (runtime TOCTOU defense inside Perl)!
            fs::set_permissions(&g_lock, fs::Permissions::from_mode(0o600)).unwrap();
            let g_exp = crate::cli_install::capture_elevated_target_expectation(&active_link, true)
                .unwrap();
            let repair_cmd = crate::cli_install::build_elevated_install_shell_command_with_scope_lock(
                &active_link,
                &fs::canonicalize(&sidecar).unwrap(),
                &g_exp,
                "toctou-1",
                Some(&global_managed),
                &policy,
                true,
            )
            .unwrap();
            let uninst_cmd =
                crate::cli_install::build_elevated_uninstall_shell_command_with_policy_and_lock(
                    &[(active_link.clone(), global_current.clone())],
                    std::slice::from_ref(&active_link),
                    Some(&global_managed),
                    true,
                    &policy,
                    true,
                )
                .unwrap();

            // Tamper `.lock` to 0666 right before executing the Perl scripts!
            fs::set_permissions(&g_lock, fs::Permissions::from_mode(0o666)).unwrap();
            let out_r = Command::new("/bin/sh").arg("-c").arg(&repair_cmd).output().unwrap();
            assert_eq!(
                out_r.status.code(),
                Some(73),
                "elevated install/repair Perl script MUST reject group/world-writable `.lock` with exit 73; stderr={}",
                String::from_utf8_lossy(&out_r.stderr)
            );
            let out_u = Command::new("/bin/sh").arg("-c").arg(&uninst_cmd).output().unwrap();
            assert_eq!(
                out_u.status.code(),
                Some(73),
                "elevated uninstall Perl script MUST reject group/world-writable `.lock` with exit 73; stderr={}",
                String::from_utf8_lossy(&out_u.stderr)
            );
            assert_eq!(fs::read_link(&active_link).unwrap(), global_current);
            assert!(v11_bin.is_file());

            let _ = fs::remove_dir_all(&sandbox);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_interrupted_first_transition_reports_bundled_and_retries_exact_same_release() {
        use crate::cli_install::{
            inspect_cli_status_with_roots_and_receipt_path, load_cli_install_receipt_from_path,
            save_cli_install_receipt_to_path,
        };
        use std::os::unix::fs::PermissionsExt;

        let kp = TestMinisignKeypair::generate();
        let server_v11 = start_version_mock_server(&kp, "0.11.0");
        let feed_v11 = make_test_feed(&server_v11, &kp);

        // --- Part 1: User scope interrupted first transition ---
        // External `active_link` still points to bundled 0.10.0, while internal `current` was
        // already flipped to unpublished `versions/0.11.0/bin/alibai`.
        {
            let root = make_temp_dir("interrupted-first-user");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar =
                create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "0.10.0");
            let sidecar_canon = fs::canonicalize(&sidecar).unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar_canon, &active_link).unwrap();

            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let v11_dir = managed_cli_versions_dir(&user_managed).join("0.11.0");
            let v11_bin = create_fake_binary(&v11_dir.join("bin/alibai"), "0.11.0");
            let v11_bin_sha = compute_sha256_hex(&fs::read(&v11_bin).unwrap());
            write_immutable_version_metadata(
                &v11_dir,
                "0.11.0",
                &"2".repeat(64),
                &v11_bin_sha,
                "2026-01-01T00:00:00Z",
            )
            .unwrap();
            let managed_current = managed_cli_current_link(&user_managed);
            std::os::unix::fs::symlink(&v11_bin, &managed_current).unwrap();
            let receipt_file = root.join("config/cli-install-receipt.json");
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &sidecar_canon).unwrap();

            // Status check MUST report bundled 0.10.0 as active (NOT unpublished 0.11.0!)
            // and MUST NOT write state.json or rewrite receipt.json to claim 0.11.0 is active!
            let st = inspect_cli_status_with_roots_and_receipt_path(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                true,
            );
            assert_eq!(st.status, CliStatusKind::InstalledBundled);
            assert_eq!(st.active_version.as_deref(), Some("0.10.0"));
            assert!(!managed_cli_state_path(&user_managed).exists());
            let rec_before = load_cli_install_receipt_from_path(&receipt_file).unwrap();
            assert_eq!(PathBuf::from(&rec_before.target_path), sidecar_canon);

            // Retrying exact same `0.11.0` release MUST SUCCEED cleanly (NOT `already_up_to_date`!)
            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &root.join("unused-global"),
                global_ownership_policy: GlobalRootOwnershipPolicy::strict_root(),
                receipt: Some(&rec_before),
                global_receipt: None,
                current_app_version: "0.2.1",
                host_macos_version: Some("15.0"),
                is_admin_user: false,
                elevate: false,
                allow_elevated_override_for_qa: false,
                verification_mode: BinaryVerificationMode::TestScript,
                save_receipt_to_config: false,
                receipt_path_override: Some(&receipt_file),
            };
            tauri::async_runtime::block_on(async {
                let (ver, status) = perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    |_| panic!("no elevation"),
                )
                .await
                .expect("retrying exact same 0.11.0 after interrupted first transition MUST succeed");
                assert_eq!(ver, "0.11.0");
                assert_eq!(status.status, CliStatusKind::InstalledStandalone);
                assert_eq!(status.active_version.as_deref(), Some("0.11.0"));
            });
            assert_eq!(fs::read_link(&active_link).unwrap(), managed_current);
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));
            assert!(managed_cli_state_path(&user_managed).is_file());
            let rec_after = load_cli_install_receipt_from_path(&receipt_file).unwrap();
            assert_eq!(PathBuf::from(&rec_after.target_path), managed_current);

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 2: Global scope interrupted first transition ---
        // External global link still points to bundled 0.10.0, while global `current` already
        // points to unpublished `versions/0.11.0/bin/alibai`.
        {
            let sandbox = make_private_tmp_sandbox("interrupted-first-global");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let sidecar_canon = fs::canonicalize(&sidecar).unwrap();
            let global_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            let active_link = global_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar_canon, &active_link).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o555)).unwrap();

            let home_dir = sandbox.join("home");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
            let g_v11_dir = managed_cli_versions_dir(&global_managed).join("0.11.0");
            let g_v11_bin = create_fake_binary(&g_v11_dir.join("bin/alibai"), "0.11.0");
            let g_v11_bin_sha = compute_sha256_hex(&fs::read(&g_v11_bin).unwrap());
            write_immutable_version_metadata(
                &g_v11_dir,
                "0.11.0",
                &"3".repeat(64),
                &g_v11_bin_sha,
                "2026-01-01T00:00:00Z",
            )
            .unwrap();
            let global_current = managed_cli_current_link(&global_managed);
            std::os::unix::fs::symlink(&g_v11_bin, &global_current).unwrap();
            for d in [
                sandbox.join("global-root"),
                global_managed.parent().unwrap().to_path_buf(),
                global_managed.clone(),
                managed_cli_versions_dir(&global_managed),
                g_v11_dir.clone(),
                g_v11_dir.join("bin"),
            ] {
                fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
            }

            let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let st = inspect_cli_status_with_roots(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                true,
                true,
            );
            assert_eq!(st.status, CliStatusKind::InstalledBundled);
            assert_eq!(st.active_version.as_deref(), Some("0.10.0"));

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&global_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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
            let gb = global_bin.clone();
            tauri::async_runtime::block_on(async {
                let (ver, status) = perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    move |shell_cmd| {
                        fs::set_permissions(&gb, fs::Permissions::from_mode(0o755)).unwrap();
                        let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                        fs::set_permissions(&gb, fs::Permissions::from_mode(0o555)).unwrap();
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
                .expect("retrying exact same global 0.11.0 after interrupted first transition MUST succeed");
                assert_eq!(ver, "0.11.0");
                assert_eq!(status.status, CliStatusKind::InstalledStandalone);
                assert_eq!(status.active_version.as_deref(), Some("0.11.0"));
            });
            assert_eq!(fs::read_link(&active_link).unwrap(), global_current);
            assert_eq!(probe_cli_version(&active_link).as_deref(), Some("0.11.0"));
            assert!(managed_cli_state_path(&global_managed).is_file());
            assert!(managed_cli_receipt_path(&global_managed).is_file());

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_post_flip_crash_before_state_and_receipt_recovery_user_and_global() {
        use crate::cli_install::{
            install_cli_with_roots_receipt_path_and_runner,
            inspect_cli_status_with_roots_and_receipt_path, load_cli_install_receipt_from_path,
            load_global_cli_install_receipt_with_policy, save_cli_install_receipt_to_path,
        };
        use std::os::unix::fs::PermissionsExt;

        let kp = TestMinisignKeypair::generate();
        let server_v11 = start_version_mock_server(&kp, "0.11.0");
        let feed_v11 = make_test_feed(&server_v11, &kp);

        // --- Part 1: User scope post-flip crash before state.json & receipt.json write ---
        {
            let root = make_temp_dir("post-flip-crash-user");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar =
                create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "0.10.0");
            let sidecar_canon = fs::canonicalize(&sidecar).unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar_canon, &active_link).unwrap();
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let receipt_file = root.join("config/cli-install-receipt.json");

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &root.join("unused-global"),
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
                receipt_path_override: Some(&receipt_file),
            };
            tauri::async_runtime::block_on(async {
                perform_standalone_cli_install(
                    &ctx, &feed_v11, None, "darwin", "aarch64", |_, _, _| {}, |_| panic!(),
                )
                .await
                .unwrap();
            });

            let immutable = load_managed_version_metadata(
                &managed_cli_versions_dir(&user_managed).join("0.11.0"),
                None,
            )
            .unwrap();
            let managed_current = managed_cli_current_link(&user_managed);

            // Simulate crash right after flip: delete state.json AND leave stale bundled receipt!
            fs::remove_file(managed_cli_state_path(&user_managed)).unwrap();
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &sidecar_canon).unwrap();

            let recovered_status = inspect_cli_status_with_roots_and_receipt_path(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                true,
            );
            assert_eq!(recovered_status.status, CliStatusKind::InstalledStandalone);
            assert_eq!(recovered_status.active_version.as_deref(), Some("0.11.0"));

            // Verify BOTH state.json AND receipt.json were reconstructed cleanly!
            let rec_state: ManagedCliStateFile = serde_json::from_str(
                &fs::read_to_string(managed_cli_state_path(&user_managed)).unwrap(),
            )
            .unwrap();
            assert_eq!(rec_state.version, "0.11.0");
            assert_eq!(rec_state.sha256.as_deref(), Some(immutable.archive_sha256.as_str()));
            assert_eq!(
                rec_state.binary_sha256.as_deref(),
                Some(immutable.binary_sha256.as_str())
            );
            let rec_receipt = load_cli_install_receipt_from_path(&receipt_file).unwrap();
            assert_eq!(PathBuf::from(&rec_receipt.link_path), active_link);
            assert_eq!(PathBuf::from(&rec_receipt.target_path), managed_current);

            // Also verify missing receipt.json is reconstructed from scratch!
            fs::remove_file(&receipt_file).unwrap();
            let _ = inspect_cli_status_with_roots_and_receipt_path(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                true,
            );
            let rec_receipt2 = load_cli_install_receipt_from_path(&receipt_file).unwrap();
            assert_eq!(PathBuf::from(&rec_receipt2.target_path), managed_current);

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 2: Global scope post-flip crash before state.json & receipt.json write ---
        // Must NEVER attempt unprivileged writes, MUST accurately report active resolved version
        // `0.11.0`, AND MUST expose clean elevated recovery via BOTH repair (`repair_only: true`)
        // AND same-version update retry (`perform_standalone_cli_install`)!
        {
            let sandbox = make_private_tmp_sandbox("post-flip-crash-global");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let global_bin = sandbox.join("readonly-global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            let active_link = global_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o555)).unwrap();

            let home_dir = sandbox.join("home");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
            fs::create_dir_all(global_managed.parent().unwrap()).unwrap();
            fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755))
                .unwrap();
            fs::set_permissions(
                global_managed.parent().unwrap(),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();

            let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
            let run_mock_elev = |gb: PathBuf, gm: PathBuf| {
                move |shell_cmd: &str| {
                    let _ = fs::set_permissions(&gb, fs::Permissions::from_mode(0o755));
                    let _ = fs::set_permissions(&gm, fs::Permissions::from_mode(0o755));
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    let _ = fs::set_permissions(&gb, fs::Permissions::from_mode(0o555));
                    let _ = fs::set_permissions(&gm, fs::Permissions::from_mode(0o555));
                    if out.status.success() {
                        ElevatedExecResult::Succeeded
                    } else {
                        ElevatedExecResult::Failed(
                            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                        )
                    }
                }
            };

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&global_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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
            tauri::async_runtime::block_on(async {
                perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    run_mock_elev(global_bin.clone(), global_managed.clone()),
                )
                .await
                .unwrap();
            });

            let immutable = load_managed_version_metadata(
                &managed_cli_versions_dir(&global_managed).join("0.11.0"),
                Some(&policy),
            )
            .unwrap();
            let global_current = managed_cli_current_link(&global_managed);

            // Simulate post-flip crash BEFORE state.json & receipt.json were written,
            // and keep `global_managed` read-only (`0555`) to prove ZERO unprivileged writes!
            fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o755)).unwrap();
            fs::remove_file(managed_cli_state_path(&global_managed)).unwrap();
            fs::remove_file(managed_cli_receipt_path(&global_managed)).unwrap();
            fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o555)).unwrap();

            // 1. Read-only status accurately reports resolved `0.11.0` without unprivileged writes!
            let st = inspect_cli_status_with_roots(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                true,
                true,
            );
            assert_eq!(st.status, CliStatusKind::InstalledStandalone);
            assert_eq!(st.active_version.as_deref(), Some("0.11.0"));
            assert!(!managed_cli_state_path(&global_managed).exists());
            assert!(!managed_cli_receipt_path(&global_managed).exists());

            // 2. Non-elevated repair respects admin elevation (PermissionDenied, 0 writes)!
            let no_elev_repair = install_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                None,
                true,
                CliInstallOptions {
                    repair_only: true,
                    elevate: false,
                    ..Default::default()
                },
                true,
                |_| panic!("must not elevate when elevate=false"),
            );
            assert_eq!(no_elev_repair.outcome, CliActionOutcomeKind::PermissionDenied);
            assert!(!managed_cli_state_path(&global_managed).exists());
            assert!(!managed_cli_receipt_path(&global_managed).exists());

            // 3. Elevated repair recovers BOTH state.json AND receipt.json while keeping standalone 0.11.0 live!
            let elev_repair = install_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                None,
                true,
                CliInstallOptions {
                    repair_only: true,
                    elevate: true,
                    ..Default::default()
                },
                true,
                run_mock_elev(global_bin.clone(), global_managed.clone()),
            );
            assert_eq!(elev_repair.outcome, CliActionOutcomeKind::Repaired);
            assert_eq!(elev_repair.status.status, CliStatusKind::InstalledStandalone);
            assert_eq!(elev_repair.status.active_version.as_deref(), Some("0.11.0"));
            let g_state: ManagedCliStateFile = serde_json::from_str(
                &fs::read_to_string(managed_cli_state_path(&global_managed)).unwrap(),
            )
            .unwrap();
            assert_eq!(g_state.version, "0.11.0");
            assert_eq!(g_state.sha256.as_deref(), Some(immutable.archive_sha256.as_str()));
            assert_eq!(g_state.binary_sha256.as_deref(), Some(immutable.binary_sha256.as_str()));
            let g_rec = load_global_cli_install_receipt_with_policy(&global_managed, &policy)
                .unwrap()
                .unwrap();
            assert_eq!(PathBuf::from(&g_rec.link_path), active_link);
            assert_eq!(PathBuf::from(&g_rec.target_path), global_current);

            // 4. Delete state.json & receipt.json again -> same-version elevated update retry ALSO recovers both!
            fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o755)).unwrap();
            fs::remove_file(managed_cli_state_path(&global_managed)).unwrap();
            fs::remove_file(managed_cli_receipt_path(&global_managed)).unwrap();
            fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o555)).unwrap();
            tauri::async_runtime::block_on(async {
                let (ver, st_rec) = perform_standalone_cli_install(
                    &ctx,
                    &feed_v11,
                    None,
                    "darwin",
                    "aarch64",
                    |_, _, _| {},
                    run_mock_elev(global_bin.clone(), global_managed.clone()),
                )
                .await
                .expect("same-version global update retry MUST recover missing state & receipt");
                assert_eq!(ver, "0.11.0");
                assert_eq!(st_rec.status, CliStatusKind::InstalledStandalone);
                assert_eq!(st_rec.active_version.as_deref(), Some("0.11.0"));
            });
            assert!(managed_cli_state_path(&global_managed).is_file());
            let g_rec2 = load_global_cli_install_receipt_with_policy(&global_managed, &policy)
                .unwrap()
                .unwrap();
            assert_eq!(PathBuf::from(&g_rec2.target_path), global_current);

            let _ = fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755));
            let _ = fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_uninstall_protects_referenced_versions_and_broken_current_no_bulk_pruning() {
        use crate::cli_install::{
            uninstall_cli_with_roots_receipt_path_and_runner, CliCleanupItemReason,
        };
        use std::os::unix::fs::PermissionsExt;

        // --- Part 1: User uninstall with broken `current`, no valid receipt, and remaining
        //     external link preserves valid `versions/0.11.0` & managed files! ---
        {
            let root = make_temp_dir("uninstall-protect-user");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar =
                create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "0.10.0");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let v11_bin = create_fake_binary(
                &managed_cli_versions_dir(&user_managed).join("0.11.0/bin/alibai"),
                "0.11.0",
            );
            let managed_current = managed_cli_current_link(&user_managed);
            // `current` is broken (points to missing 0.12.0), while valid `versions/0.11.0` exists!
            std::os::unix::fs::symlink(
                managed_cli_versions_dir(&user_managed).join("0.12.0/bin/alibai"),
                &managed_current,
            )
            .unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&managed_current, &active_link).unwrap();

            let res = uninstall_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                None,
                false,
                false,
                false,
                true,
                |_| panic!("no elevation"),
            );
            assert!(res.failed.is_empty());
            assert!(res.removed.is_empty());
            assert!(
                fs::symlink_metadata(&active_link).is_ok(),
                "uncertain external link must be preserved"
            );
            assert!(
                v11_bin.is_file(),
                "valid previous version 0.11.0 MUST be protected when current is broken and link remains"
            );
            assert!(
                res.skipped.iter().any(|s| {
                    s.path == user_managed.display().to_string()
                        && s.reason == CliCleanupItemReason::OwnershipUncertain
                }),
                "managed root protection must be reported in skipped"
            );

            // Even with a matching user install receipt for the dangling terminal symlink,
            // removing `~/.local/bin/alibai` succeeds cleanly while valid `versions/0.11.0`
            // behind broken `current` is still preserved by default!
            let user_receipt = crate::cli_install::CliInstallReceipt {
                link_path: active_link.display().to_string(),
                target_path: managed_current.display().to_string(),
            };
            let res_with_receipt = uninstall_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                Some(&user_receipt),
                None,
                None,
                false,
                false,
                false,
                true,
                |_| panic!("no elevation"),
            );
            assert!(res_with_receipt.failed.is_empty());
            assert!(
                fs::symlink_metadata(&active_link).is_err(),
                "receipt-backed user terminal symlink must be cleanly removable"
            );
            assert!(
                v11_bin.is_file(),
                "valid version 0.11.0 must remain preserved by default when current is broken"
            );
            assert!(
                res_with_receipt.skipped.iter().any(|s| {
                    s.path == user_managed.display().to_string()
                        && s.reason == CliCleanupItemReason::OwnershipUncertain
                }),
                "preserved user managed root must be reported in skipped"
            );

            // Also test direct external link into `versions/0.11.0/bin/alibai` while `current` points to `0.12.0`!
            let v12_bin = create_fake_binary(
                &managed_cli_versions_dir(&user_managed).join("0.12.0/bin/alibai"),
                "0.12.0",
            );
            std::os::unix::fs::symlink(&v11_bin, &active_link).unwrap();

            let res2 = uninstall_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                None,
                false,
                false,
                false,
                true,
                |_| panic!("no elevation"),
            );
            assert!(res2.failed.is_empty());
            assert!(
                v11_bin.is_file() && v12_bin.is_file(),
                "uninstall MUST protect managed versions when an external link references versions/0.11.0"
            );

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 2: Global elevated uninstall protects valid versions BOTH when broken `current`
        //     exists pre-flight AND when an external reference appears right before elevated lock! ---
        {
            let sandbox = make_private_tmp_sandbox("uninstall-protect-global");
            let uid = current_test_uid();
            let sidecar = create_fake_binary(
                &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
                "0.10.0",
            );
            let global_bin = sandbox.join("global-bin");
            fs::create_dir_all(&global_bin).unwrap();
            fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755)).unwrap();
            let active_link = global_bin.join("alibai");
            let home_dir = sandbox.join("home");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
            let g_v11_bin = create_fake_binary(
                &managed_cli_versions_dir(&global_managed).join("0.11.0/bin/alibai"),
                "0.11.0",
            );
            let global_current = managed_cli_current_link(&global_managed);
            for d in [
                sandbox.join("global-root"),
                global_managed.parent().unwrap().to_path_buf(),
                global_managed.clone(),
                managed_cli_versions_dir(&global_managed),
                managed_cli_versions_dir(&global_managed).join("0.11.0"),
                managed_cli_versions_dir(&global_managed).join("0.11.0/bin"),
            ] {
                fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
            }
            let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());

            // 2A. Broken `current` + valid 0.11.0 + no external link -> MUST protect valid 0.11.0!
            std::os::unix::fs::symlink(
                managed_cli_versions_dir(&global_managed).join("0.12.0/bin/alibai"),
                &global_current,
            )
            .unwrap();
            let res_broken = uninstall_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                None,
                true,
                true,
                true,
                true,
                |_| panic!("should not invoke elevated deletion when broken current protects valid versions"),
            );
            assert!(res_broken.failed.is_empty());
            assert!(
                g_v11_bin.is_file(),
                "global uninstall MUST protect valid 0.11.0 when current is broken"
            );

            // 2B. Inside-lock re-check in ELEVATED_GLOBAL_CLI_UNINSTALL_PERL:
            //     `current` is valid 0.11.0, NO external link exists when Rust queues elevated cleanup,
            //     then an external link referencing `global_managed/versions/0.11.0/bin/alibai` appears
            //     BEFORE Perl acquires `<global_root>/.lock` -> Perl MUST detect it and protect 0.11.0!
            fs::remove_file(&global_current).unwrap();
            std::os::unix::fs::symlink(&g_v11_bin, &global_current).unwrap();
            fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o555)).unwrap();
            let link_race = active_link.clone();
            let v11_race = g_v11_bin.clone();
            let gm_race = global_managed.clone();
            let res_race = uninstall_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&global_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                Some(&global_managed),
                &policy,
                None,
                None,
                None,
                true,
                true,
                true,
                true,
                move |shell_cmd| {
                    // External reference appears right before elevated Perl runs!
                    std::os::unix::fs::symlink(&v11_race, &link_race).unwrap();
                    fs::set_permissions(&gm_race, fs::Permissions::from_mode(0o755)).unwrap();
                    let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                    if out.status.success() {
                        ElevatedExecResult::Succeeded
                    } else {
                        ElevatedExecResult::Failed(
                            String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                        )
                    }
                },
            );
            assert!(
                g_v11_bin.is_file(),
                "elevated global uninstall MUST re-check external references inside lock and protect 0.11.0"
            );
            assert!(
                res_race.skipped.iter().any(|s| {
                    s.path == global_managed.display().to_string()
                        && s.reason == CliCleanupItemReason::OwnershipUncertain
                }),
                "protected global root should be recorded as skipped (not failed); failed={:?} skipped={:?}",
                res_race.failed,
                res_race.skipped
            );

            let _ = fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o755));
            let _ = fs::remove_dir_all(&sandbox);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn test_first_user_transition_no_plain_rename_fallback_and_post_swap_crash_recovery() {
        use crate::cli_install::{
            inspect_cli_status_with_roots_and_receipt_path, load_cli_install_receipt_from_path,
            managed_cli_pending_swap_path, save_cli_install_receipt_to_path,
        };
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let kp = TestMinisignKeypair::generate();
        let server_v11 = start_version_mock_server(&kp, "0.11.0");
        let feed_v11 = make_test_feed(&server_v11, &kp);

        // --- Part 1: When atomic swap (`renamex_np(RENAME_SWAP)`) is unsupported (`ENOTSUP`),
        //     NEVER fall back to destructive plain `rename()`; preserve existing bundled command
        //     with exact same inode and abort cleanly! ---
        {
            let root = make_temp_dir("swap-unsupported-user");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar =
                create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "0.10.0");
            let sidecar_canon = fs::canonicalize(&sidecar).unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar_canon, &active_link).unwrap();
            let link_meta_before = fs::symlink_metadata(&active_link).unwrap();
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let receipt_file = root.join("config/cli-install-receipt.json");
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &sidecar_canon).unwrap();

            let _guard = set_test_force_swap_unsupported(&active_link);
            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &root.join("unused-global"),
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
                receipt_path_override: Some(&receipt_file),
            };
            tauri::async_runtime::block_on(async {
                let err = perform_standalone_cli_install(
                    &ctx, &feed_v11, None, "darwin", "aarch64", |_, _, _| {}, |_| panic!(),
                )
                .await
                .expect_err("unsupported atomic swap MUST abort without plain rename fallback");
                assert_eq!(err.code, "atomic_swap_unsupported");
            });

            let link_meta_after = fs::symlink_metadata(&active_link).unwrap();
            assert_eq!(
                (link_meta_after.dev(), link_meta_after.ino()),
                (link_meta_before.dev(), link_meta_before.ino()),
                "existing external link inode MUST stay 100% untouched when atomic swap is unsupported"
            );
            assert_eq!(fs::read_link(&active_link).unwrap(), sidecar_canon);
            assert!(!managed_cli_pending_swap_path(&user_managed).exists());
            assert!(!managed_cli_current_link(&user_managed).exists());
            let leftover_tmps: Vec<_> = fs::read_dir(&user_bin)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".alibai-link-tmp-"))
                .collect();
            assert!(leftover_tmps.is_empty(), "no temp symlinks left behind");

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 2: Post-swap crash immediately after legitimate `renamex_np` -> re-entry
        //     cleans up the leftover external temp symlink + journal AND reconstructs both
        //     `state.json` and `receipt.json` cleanly! ---
        {
            let root = make_temp_dir("post-swap-crash-legit");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar =
                create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "0.10.0");
            let sidecar_canon = fs::canonicalize(&sidecar).unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar_canon, &active_link).unwrap();
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let receipt_file = root.join("config/cli-install-receipt.json");
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &sidecar_canon).unwrap();

            let _crash_guard = set_test_simulate_post_swap_crash(&active_link);
            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &root.join("unused-global"),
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
                receipt_path_override: Some(&receipt_file),
            };
            tauri::async_runtime::block_on(async {
                let err = perform_standalone_cli_install(
                    &ctx, &feed_v11, None, "darwin", "aarch64", |_, _, _| {}, |_| panic!(),
                )
                .await
                .expect_err("simulated post-swap crash");
                assert_eq!(err.code, "simulated_post_swap_crash");
            });

            // Immediately after crash: journal & leftover swapped external temp link exist!
            assert!(managed_cli_pending_swap_path(&user_managed).is_file());
            let tmps_before: Vec<_> = fs::read_dir(&user_bin)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".alibai-link-tmp-"))
                .collect();
            assert_eq!(tmps_before.len(), 1);

            // Real production re-entry recovers leftover temp link, journal, state.json, AND receipt.json!
            let recovered = inspect_cli_status_with_roots_and_receipt_path(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                true,
            );
            assert_eq!(recovered.status, CliStatusKind::InstalledStandalone);
            assert_eq!(recovered.active_version.as_deref(), Some("0.11.0"));
            assert!(!managed_cli_pending_swap_path(&user_managed).exists());
            let tmps_after: Vec<_> = fs::read_dir(&user_bin)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".alibai-link-tmp-"))
                .collect();
            assert!(
                tmps_after.is_empty(),
                "leftover swapped external temp link MUST be cleaned up on re-entry"
            );
            assert!(managed_cli_state_path(&user_managed).is_file());
            let rec = load_cli_install_receipt_from_path(&receipt_file).unwrap();
            assert_eq!(
                PathBuf::from(&rec.target_path),
                managed_cli_current_link(&user_managed)
            );

            let _ = fs::remove_dir_all(&root);
        }

        // --- Part 3: Post-swap crash immediately after a third-party CLI RACED into `active_link`
        //     right before `renamex_np` -> re-entry swaps the raced-in third-party entry BACK to
        //     `active_link` with 100% intact content & inode, cleans up staged temp & journal! ---
        {
            let root = make_temp_dir("post-swap-crash-race");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar =
                create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "0.10.0");
            let sidecar_canon = fs::canonicalize(&sidecar).unwrap();
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar_canon, &active_link).unwrap();
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let receipt_file = root.join("config/cli-install-receipt.json");
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &sidecar_canon).unwrap();

            let raced_payload = b"#!/bin/sh\necho third-party-raced-payload-9.9.9\n".to_vec();
            let raced_ino_cell = Arc::new(Mutex::new(None::<(u64, u64)>));
            let raced_ino_cb = Arc::clone(&raced_ino_cell);
            let raced_payload_cb = raced_payload.clone();
            let _pre_swap_guard = set_test_pre_swap_hook(&active_link, Box::new(move |dest| {
                fs::remove_file(dest).unwrap();
                fs::write(dest, &raced_payload_cb).unwrap();
                fs::set_permissions(dest, fs::Permissions::from_mode(0o755)).unwrap();
                let m = fs::symlink_metadata(dest).unwrap();
                *raced_ino_cb.lock().unwrap() = Some((m.dev(), m.ino()));
            }));
            let _crash_guard = set_test_simulate_post_swap_crash(&active_link);

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &root.join("unused-global"),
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
                receipt_path_override: Some(&receipt_file),
            };
            tauri::async_runtime::block_on(async {
                let err = perform_standalone_cli_install(
                    &ctx, &feed_v11, None, "darwin", "aarch64", |_, _, _| {}, |_| panic!(),
                )
                .await
                .expect_err("simulated post-swap crash after race");
                assert_eq!(err.code, "simulated_post_swap_crash");
            });

            // Right after crash: our staged symlink is at `active_link`, and the raced-in
            // third-party regular file is sitting safely in `.alibai-link-tmp-*`!
            let expected_raced_id = raced_ino_cell.lock().unwrap().unwrap();
            assert!(fs::symlink_metadata(&active_link)
                .unwrap()
                .file_type()
                .is_symlink());
            assert!(managed_cli_pending_swap_path(&user_managed).is_file());

            // Real production re-entry restores the raced-in third-party file BACK to `active_link`!
            let recovered = inspect_cli_status_with_roots_and_receipt_path(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                true,
            );
            assert_eq!(recovered.status, CliStatusKind::ExistingOther);
            let restored_meta = fs::symlink_metadata(&active_link).unwrap();
            assert!(
                !restored_meta.file_type().is_symlink() && restored_meta.is_file(),
                "raced-in third-party file MUST be restored as regular file at active_link"
            );
            assert_eq!(
                (restored_meta.dev(), restored_meta.ino()),
                expected_raced_id,
                "raced-in third-party file MUST keep exact same (dev, ino) without losing a byte"
            );
            assert_eq!(fs::read(&active_link).unwrap(), raced_payload);
            assert!(!managed_cli_pending_swap_path(&user_managed).exists());
            assert!(!managed_cli_current_link(&user_managed).exists());
            let tmps_after: Vec<_> = fs::read_dir(&user_bin)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with(".alibai-link-tmp-"))
                .collect();
            assert!(tmps_after.is_empty(), "staged temp link cleaned up after rollback");

            let _ = fs::remove_dir_all(&root);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn unlocked_writes_eliminated_for_skipped_uninstall_lock_and_pre_lock_staging() {
        use crate::cli_install::{
            managed_cli_lock_path, managed_cli_staging_dir, save_cli_install_receipt_to_path,
            set_test_after_uninstall_lock_hook, uninstall_cli_with_roots_receipt_path_and_runner,
        };
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        // Part A: When uninstall skips acquiring the user-scope lock (initially no user work),
        // concurrently appearing user link, managed root, and receipt MUST experience ZERO writes!
        {
            let root = make_temp_dir("uninstall-skipped-lock-zero-writes");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            let global_bin = root.join("global-bin");
            fs::create_dir_all(&user_bin).unwrap();
            fs::create_dir_all(&global_bin).unwrap();
            let sidecar =
                create_fake_binary(&root.join("Alibai.app/Contents/MacOS/alibai-sidecar"), "0.10.0");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let receipt_file = home_dir.join("Library/Application Support/dev.alibai.desktop/cli-install-receipt.json");
            let user_link = user_bin.join("alibai");
            let global_link = global_bin.join("alibai");

            // At uninstall entry: NO user link, NO user_managed dir, NO receipt_file -> user lock skipped!
            assert!(!user_managed.exists());
            assert!(!user_link.exists());
            assert!(!receipt_file.exists());

            let um_hook = user_managed.clone();
            let ul_hook = user_link.clone();
            let rf_hook = receipt_file.clone();
            let expected_link_id = Arc::new(Mutex::new(None::<(u64, u64)>));
            let link_id_hook = Arc::clone(&expected_link_id);
            set_test_after_uninstall_lock_hook(Box::new(move || {
                let v11_bin = create_fake_binary(
                    &managed_cli_versions_dir(&um_hook).join("0.11.0/bin/alibai"),
                    "0.11.0",
                );
                let cur = managed_cli_current_link(&um_hook);
                std::os::unix::fs::symlink(&v11_bin, &cur).unwrap();
                fs::write(managed_cli_state_path(&um_hook), r#"{"version":"0.11.0"}"#).unwrap();
                std::os::unix::fs::symlink(&cur, &ul_hook).unwrap();
                let m = fs::symlink_metadata(&ul_hook).unwrap();
                *link_id_hook.lock().unwrap() = Some((m.dev(), m.ino()));
                save_cli_install_receipt_to_path(&rf_hook, &ul_hook, &cur).unwrap();
            }));

            let res = uninstall_cli_with_roots_receipt_path_and_runner(
                &global_link,
                Some(&sidecar),
                &[user_bin.clone(), global_bin.clone()],
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                false,
                false,
                true,
                |_| panic!("no elevation expected"),
            );

            assert!(res.removed.is_empty(), "skipped-lock user scope MUST have 0 removals");
            let link_meta_after = fs::symlink_metadata(&user_link).expect("user link must remain intact");
            assert_eq!(
                (link_meta_after.dev(), link_meta_after.ino()),
                expected_link_id.lock().unwrap().unwrap(),
                "user link inode must be untouched"
            );
            assert!(
                managed_cli_versions_dir(&user_managed).join("0.11.0/bin/alibai").is_file(),
                "user managed version dir must remain untouched"
            );
            assert!(managed_cli_state_path(&user_managed).is_file());
            assert!(receipt_file.is_file(), "user receipt must remain untouched");
            assert!(
                !managed_cli_lock_path(&user_managed).exists(),
                "uninstall must NOT create .lock in a skipped scope"
            );

            let _ = fs::remove_dir_all(&root);
        }

        // Part B: User-scope download & extraction MUST stage OUTSIDE `user_managed_root` so
        // ZERO writes touch `user_managed_root` before `ScopeFileLock::acquire` succeeds!
        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("staging-outside-managed-root");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar = create_fake_binary(&root.join("bundled/alibai-sidecar"), "0.10.0");
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();

            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            fs::create_dir_all(&user_managed).unwrap();
            fs::set_permissions(&user_managed, fs::Permissions::from_mode(0o700)).unwrap();
            // Make `.lock` group/world-writable (`0666`) so lock verification fails AFTER download+extract!
            let bad_lock = managed_cli_lock_path(&user_managed);
            fs::write(&bad_lock, b"").unwrap();
            fs::set_permissions(&bad_lock, fs::Permissions::from_mode(0o666)).unwrap();

            let global_managed = root.join("global-managed");
            let kp = TestMinisignKeypair::generate();
            let server = start_version_mock_server(&kp, "0.11.0");
            let feed = make_test_feed(&server, &kp);

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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

            let um_obs = user_managed.clone();
            let saw_installing = Arc::new(AtomicBool::new(false));
            let saw_inst_cb = Arc::clone(&saw_installing);
            let err = perform_standalone_cli_install(
                &ctx,
                &feed,
                None,
                "darwin",
                "aarch64",
                move |phase, _, _| {
                    // At EVERY pre-lock phase (Downloading, Verifying, Installing entry),
                    // `user_managed` MUST contain ONLY the original `.lock` (zero staging dir!).
                    let entries: Vec<String> = fs::read_dir(&um_obs)
                        .unwrap()
                        .flatten()
                        .map(|e| e.file_name().to_string_lossy().into_owned())
                        .collect();
                    assert_eq!(
                        entries,
                        vec![".lock".to_owned()],
                        "ZERO writes allowed inside user_managed_root during {phase:?} before lock"
                    );
                    if phase == CliUpdaterPhase::Installing {
                        saw_inst_cb.store(true, Ordering::SeqCst);
                    }
                },
                |_| panic!("must not elevate"),
            )
            .await
            .expect_err("bad .lock must fail closed when acquiring scope lock");

            assert!(saw_installing.load(Ordering::SeqCst), "must have completed download+extract before lock");
            assert_eq!(err.code, "install_failed");
            assert!(!managed_cli_staging_dir(&user_managed).exists());
            let entries_after: Vec<String> = fs::read_dir(&user_managed)
                .unwrap()
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(entries_after, vec![".lock".to_owned()]);

            let _ = fs::remove_dir_all(&root);
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn global_mirror_missing_status_flag_and_offline_local_repair_only_recovery() {
        use crate::cli_install::{
            install_cli_with_roots_receipt_path_and_runner, CliActionOutcomeKind, CliInstallOptions,
        };
        use std::os::unix::fs::PermissionsExt;

        let sandbox = make_private_tmp_sandbox("global-mirror-flag-recovery");
        let uid = current_test_uid();
        let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
        let sidecar = create_fake_binary(
            &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "0.10.0",
        );
        let global_bin = sandbox.join("global-bin");
        fs::create_dir_all(&global_bin).unwrap();
        fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let active_link = global_bin.join("alibai");
        let home_dir = sandbox.join("home");
        let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
        let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
        fs::create_dir_all(managed_cli_versions_dir(&global_managed)).unwrap();
        fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(global_managed.parent().unwrap(), fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o755)).unwrap();

        let v11_dir = managed_cli_versions_dir(&global_managed).join("0.11.0");
        let v11_bin = create_fake_binary(&v11_dir.join("bin/alibai"), "0.11.0");
        fs::set_permissions(&v11_dir, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(v11_dir.join("bin"), fs::Permissions::from_mode(0o755)).unwrap();
        let bin_bytes = fs::read(&v11_bin).unwrap();
        let bin_sha = compute_sha256_hex(&bin_bytes);
        let archive_sha = "1111111111111111111111111111111111111111111111111111111111111111";
        write_immutable_version_metadata(
            &v11_dir,
            "0.11.0",
            archive_sha,
            &bin_sha,
            "2026-12-15T00:00:00Z",
        )
        .unwrap();
        fs::set_permissions(
            managed_cli_version_metadata_path(&v11_dir),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();

        let global_current = managed_cli_current_link(&global_managed);
        std::os::unix::fs::symlink(&v11_bin, &global_current).unwrap();
        std::os::unix::fs::symlink(&global_current, &active_link).unwrap();

        // Mirror metadata (`state.json` & `receipt.json`) are MISSING (simulating post-flip crash).
        assert!(!managed_cli_state_path(&global_managed).exists());
        assert!(!managed_cli_receipt_path(&global_managed).exists());

        // 1. Status inspection surfaces `metadata_needs_recovery: true` while keeping `InstalledStandalone`.
        let status_missing = inspect_cli_status_with_roots_and_receipt_path(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            true,
        );
        assert_eq!(status_missing.status, CliStatusKind::InstalledStandalone);
        assert_eq!(status_missing.cli_scope, Some(CliInstallScope::Global));
        assert_eq!(status_missing.active_version.as_deref(), Some("0.11.0"));
        assert!(
            status_missing.metadata_needs_recovery,
            "published global standalone CLI with missing mirror files MUST report metadata_needs_recovery = true"
        );
        let updater_snap =
            CliUpdaterStatusSnapshot::from_cli_status(&status_missing, "0.2.1".to_owned(), false);
        assert!(
            updater_snap.metadata_needs_recovery,
            "updater snapshot MUST surface metadata_needs_recovery even when feed is unconfigured/offline"
        );

        // 2. Non-admin or un-elevated `repair_only` returns PermissionDenied with manual_command = None
        //    and NEVER reverts to bundled sidecar!
        let denied_no_elev = install_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            CliInstallOptions {
                repair_only: true,
                elevate: false,
                ..Default::default()
            },
            true,
            |_| panic!("must not elevate when elevate=false"),
        );
        assert_eq!(denied_no_elev.outcome, CliActionOutcomeKind::PermissionDenied);
        assert!(denied_no_elev.manual_command.is_none());
        assert_eq!(fs::read_link(&active_link).unwrap(), global_current);

        let denied_non_admin = install_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            false,
            CliInstallOptions {
                repair_only: true,
                elevate: true,
                ..Default::default()
            },
            true,
            |_| panic!("must not elevate for non-admin"),
        );
        assert_eq!(denied_non_admin.outcome, CliActionOutcomeKind::PermissionDenied);
        assert!(denied_non_admin.manual_command.is_none());
        assert_eq!(fs::read_link(&active_link).unwrap(), global_current);

        // 3. Elevated `repair_only` recovers BOTH `state.json` and `receipt.json` completely
        //    offline (ZERO remote feed), preserves standalone v0.11.0 & symlink, and clears the flag!
        let recovered = install_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            CliInstallOptions {
                repair_only: true,
                elevate: true,
                ..Default::default()
            },
            true,
            |shell_cmd| {
                let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                if out.status.success() {
                    ElevatedExecResult::Succeeded
                } else {
                    ElevatedExecResult::Failed(String::from_utf8_lossy(&out.stderr).trim().to_owned())
                }
            },
        );
        assert_eq!(recovered.outcome, CliActionOutcomeKind::Repaired);
        assert_eq!(recovered.status.status, CliStatusKind::InstalledStandalone);
        assert_eq!(recovered.status.active_version.as_deref(), Some("0.11.0"));
        assert!(!recovered.status.metadata_needs_recovery);
        assert_eq!(fs::read_link(&active_link).unwrap(), global_current);
        assert!(managed_cli_state_path(&global_managed).is_file());
        assert!(managed_cli_receipt_path(&global_managed).is_file());

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn elevated_global_perl_uninstall_preserves_versions_behind_broken_current() {
        use crate::cli_install::{
            build_elevated_uninstall_shell_command_with_policy_and_lock, managed_cli_lock_path,
            uninstall_cli_with_roots_receipt_path_and_runner, CliCleanupItemReason,
        };
        use std::os::unix::fs::PermissionsExt;

        let sandbox = make_private_tmp_sandbox("elevated-perl-standalone-guard");
        let uid = current_test_uid();
        let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
        let sidecar = create_fake_binary(
            &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "0.10.0",
        );
        let home_dir = sandbox.join("home");
        let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
        let global_bin = sandbox.join("global-bin");
        fs::create_dir_all(&global_bin).unwrap();
        fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let active_link = global_bin.join("alibai");

        let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
        fs::create_dir_all(managed_cli_versions_dir(&global_managed)).unwrap();
        fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(global_managed.parent().unwrap(), fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o755)).unwrap();

        let v11_dir = managed_cli_versions_dir(&global_managed).join("0.11.0");
        let v11_bin = create_fake_binary(&v11_dir.join("bin/alibai"), "0.11.0");
        fs::set_permissions(&v11_dir, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(v11_dir.join("bin"), fs::Permissions::from_mode(0o755)).unwrap();
        let global_current = managed_cli_current_link(&global_managed);
        // Broken `current` symlink while valid version 0.11.0 still exists!
        std::os::unix::fs::symlink(
            managed_cli_versions_dir(&global_managed).join("0.99.0/bin/alibai"),
            &global_current,
        )
        .unwrap();
        // External link points ONLY to the bundled sidecar (NOT into `global_managed`).
        std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();

        // Case 1: Removing a bundled symlink alone MUST NOT allow Perl to prune `global_managed`!
        let cmd_bundled_only = build_elevated_uninstall_shell_command_with_policy_and_lock(
            &[(active_link.clone(), sidecar.clone())],
            std::slice::from_ref(&active_link),
            Some(&global_managed),
            true,
            &policy,
            true,
        )
        .unwrap();
        let out_bundled = Command::new("/bin/sh")
            .arg("-c")
            .arg(&cmd_bundled_only)
            .output()
            .unwrap();
        assert_eq!(
            out_bundled.status.code(),
            Some(79),
            "bundled-link-only removal MUST exit 79 and protect valid versions behind broken current (stderr: {})",
            String::from_utf8_lossy(&out_bundled.stderr)
        );
        assert!(fs::symlink_metadata(&active_link).is_err(), "bundled link itself was removed");
        assert!(
            v11_bin.is_file(),
            "valid standalone version 0.11.0 MUST be preserved when only a bundled link was removed"
        );
        assert!(fs::symlink_metadata(&global_current).is_ok());

        // Case 2a: Removing an unauthenticated dangling link (`active_link -> global_current`
        // without receipt) MUST STILL protect valid version 0.11.0 (exit 79)!
        std::os::unix::fs::symlink(&global_current, &active_link).unwrap();
        let cmd_unauth = build_elevated_uninstall_shell_command_with_policy_and_lock(
            &[(active_link.clone(), global_current.clone())],
            std::slice::from_ref(&active_link),
            Some(&global_managed),
            true,
            &policy,
            true,
        )
        .unwrap();
        let out_unauth = Command::new("/bin/sh")
            .arg("-c")
            .arg(&cmd_unauth)
            .output()
            .unwrap();
        assert_eq!(
            out_unauth.status.code(),
            Some(79),
            "unauthenticated dangling standalone link MUST exit 79 and protect valid versions (stderr: {})",
            String::from_utf8_lossy(&out_unauth.stderr)
        );
        assert!(fs::symlink_metadata(&active_link).is_err(), "expected dangling link itself was removed");
        assert!(v11_bin.is_file(), "valid 0.11.0 must remain preserved when current is broken");

        // Case 2b: Preserve-by-default rule — EVEN with a matching safe `receipt.json`,
        // when `current` is broken while valid versions exist, BOTH Perl AND Rust MUST remove
        // only the owned terminal symlink and preserve `versions/0.11.0` untouched!
        std::os::unix::fs::symlink(&global_current, &active_link).unwrap();
        crate::cli_install::save_cli_install_receipt_to_path(
            &managed_cli_receipt_path(&global_managed),
            &active_link,
            &global_current,
        )
        .unwrap();
        fs::set_permissions(
            managed_cli_receipt_path(&global_managed),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        let cmd_broken_with_receipt = build_elevated_uninstall_shell_command_with_policy_and_lock(
            &[(active_link.clone(), global_current.clone())],
            std::slice::from_ref(&active_link),
            Some(&global_managed),
            true,
            &policy,
            true,
        )
        .unwrap();
        let out_broken_with_receipt = Command::new("/bin/sh")
            .arg("-c")
            .arg(&cmd_broken_with_receipt)
            .output()
            .unwrap();
        assert_eq!(
            out_broken_with_receipt.status.code(),
            Some(79),
            "elevated Perl MUST preserve valid versions behind broken current even when receipt matches (stderr: {})",
            String::from_utf8_lossy(&out_broken_with_receipt.stderr)
        );
        assert!(
            fs::symlink_metadata(&active_link).is_err(),
            "owned terminal symlink must still be cleanly removable"
        );
        assert!(
            v11_bin.is_file(),
            "valid version 0.11.0 must be preserved by default whenever current is broken"
        );

        // Same scenario through full Rust uninstall (receipt-backed dangling owned link + broken current):
        std::os::unix::fs::symlink(&global_current, &active_link).unwrap();
        let rust_broken_res = uninstall_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            true,
            true,
            true,
            |shell_cmd| {
                let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
                if out.status.success() {
                    ElevatedExecResult::Succeeded
                } else {
                    ElevatedExecResult::Failed(
                        String::from_utf8_lossy(&out.stderr).trim().to_owned(),
                    )
                }
            },
        );
        assert!(rust_broken_res.failed.is_empty(), "failed={:?}", rust_broken_res.failed);
        assert!(
            fs::symlink_metadata(&active_link).is_err(),
            "Rust uninstall must cleanly remove receipt-backed owned terminal symlink"
        );
        assert!(
            rust_broken_res
                .removed
                .iter()
                .any(|item| item.path == active_link.display().to_string()),
            "removed symlink must be reported in removed"
        );
        assert!(
            v11_bin.is_file(),
            "Rust uninstall must preserve valid version 0.11.0 when current is broken"
        );
        assert!(
            rust_broken_res.skipped.iter().any(|s| {
                s.path == global_managed.display().to_string()
                    && s.reason == CliCleanupItemReason::OwnershipUncertain
            }),
            "preserved global managed root must be reported as skipped (OwnershipUncertain); skipped={:?}",
            rust_broken_res.skipped
        );

        // Case 3: When `current` IS valid and confirmed (`global_current -> v11_bin`), normal
        // uninstall cleanly removes BOTH the owned symlink AND `global_managed` versions while
        // preserving `.lock`!
        fs::remove_file(&global_current).unwrap();
        std::os::unix::fs::symlink(&v11_bin, &global_current).unwrap();
        std::os::unix::fs::symlink(&global_current, &active_link).unwrap();
        let cmd_valid = build_elevated_uninstall_shell_command_with_policy_and_lock(
            &[(active_link.clone(), global_current.clone())],
            std::slice::from_ref(&active_link),
            Some(&global_managed),
            true,
            &policy,
            true,
        )
        .unwrap();
        let out_valid = Command::new("/bin/sh")
            .arg("-c")
            .arg(&cmd_valid)
            .output()
            .unwrap();
        assert!(
            out_valid.status.success(),
            "valid confirmed current with no remaining external references must uninstall cleanly (stderr: {})",
            String::from_utf8_lossy(&out_valid.stderr)
        );
        assert!(fs::symlink_metadata(&active_link).is_err());
        assert!(!v11_bin.exists(), "versions dir should be removed when current is valid and confirmed");
        assert!(managed_cli_lock_path(&global_managed).is_file(), ".lock must be preserved");

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn unresolved_pending_swap_journal_preserved_and_post_verify_rollback_requires_proven_identity() {
        use crate::cli_install::{
            recover_pending_external_swap_locked, save_cli_install_receipt_to_path,
            uninstall_cli_with_roots_receipt_path_and_runner, CliCleanupItemReason,
            PendingSwapRecoveryOutcome,
        };
        use std::os::unix::fs::MetadataExt;

        // Part A: Unresolved `.pending-swap.json` + `.current-tmp-*` MUST be preserved untouched
        // across normal cleanup (`reconcile_user_managed_scope_full`), uninstall, AND new updates!
        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("unresolved-swap-journal-protected");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar = create_fake_binary(&root.join("bundled/alibai-sidecar"), "0.10.0");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let receipt_file = home_dir.join("cli-install-receipt.json");
            let active_link = user_bin.join("alibai");
            let global_managed = root.join("global-managed");

            let v11_bin = create_fake_binary(
                &managed_cli_versions_dir(&user_managed).join("0.11.0/bin/alibai"),
                "0.11.0",
            );
            let managed_current = managed_cli_current_link(&user_managed);
            std::os::unix::fs::symlink(&v11_bin, &managed_current).unwrap();
            std::os::unix::fs::symlink(&managed_current, &active_link).unwrap();
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &managed_current).unwrap();

            // Create a preserved swapped temp entry inside `user_managed` whose sole copy is `.current-tmp-999`
            // and an unresolved `.pending-swap.json` whose `staged_ino` does NOT match `managed_current`!
            let preserved_tmp = user_managed.join(".current-tmp-999");
            let preserved_payload = b"#!/bin/sh\necho preserved-sole-copy\n";
            fs::write(&preserved_tmp, preserved_payload).unwrap();
            let preserved_meta_before = fs::symlink_metadata(&preserved_tmp).unwrap();

            let journal = PendingExternalSwapJournal {
                dest_link: managed_current.display().to_string(),
                tmp_link: preserved_tmp.display().to_string(),
                expected_dev: 0,
                expected_ino: 999_999_991,
                expected_raw_target: "/nonexistent/old".to_owned(),
                staged_dev: 0,
                staged_ino: 999_999_992, // mismatches `managed_current` -> cannot prove dest identity!
                staged_target: "/nonexistent/staged".to_owned(),
                prev_current_target: Some(v11_bin.display().to_string()),
            };
            let journal_path = write_pending_swap_journal(&user_managed, &journal).unwrap();
            let journal_bytes_before = fs::read(&journal_path).unwrap();

            // 1. Direct recovery returns Unresolved and preserves BOTH files.
            {
                let _lock = ScopeFileLock::acquire(&user_managed).unwrap();
                let outcome = recover_pending_external_swap_locked(&user_managed);
                assert!(matches!(outcome, PendingSwapRecoveryOutcome::Unresolved { .. }));

                // 2. Normal cleanup (`reconcile_user_managed_scope_full`) MUST NOT delete `.current-tmp-999` or journal!
                reconcile_user_managed_scope_full(
                    &user_managed,
                    Some(&active_link),
                    Some(&receipt_file),
                    true,
                    true,
                );
            }
            assert_eq!(fs::read(&journal_path).unwrap(), journal_bytes_before);
            let tmp_after_reconcile = fs::symlink_metadata(&preserved_tmp).unwrap();
            assert_eq!(
                (tmp_after_reconcile.dev(), tmp_after_reconcile.ino()),
                (preserved_meta_before.dev(), preserved_meta_before.ino())
            );
            assert_eq!(fs::read(&preserved_tmp).unwrap(), preserved_payload);

            // 3. New standalone update attempt MUST abort with `pending_swap_unresolved` and NEVER overwrite journal!
            let kp = TestMinisignKeypair::generate();
            let server_v12 = start_version_mock_server(&kp, "0.12.0");
            let feed_v12 = make_test_feed(&server_v12, &kp);
            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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
                receipt_path_override: Some(&receipt_file),
            };
            let upd_err = perform_standalone_cli_install(
                &ctx,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("must not elevate"),
            )
            .await
            .expect_err("must abort cleanly when unresolved swap journal exists");
            assert_eq!(upd_err.code, "pending_swap_unresolved");
            assert_eq!(fs::read(&journal_path).unwrap(), journal_bytes_before);
            assert_eq!(fs::read(&preserved_tmp).unwrap(), preserved_payload);

            // 4. Uninstall MUST protect `user_managed` and preserve `.pending-swap.json` + `.current-tmp-999`!
            let uninst = uninstall_cli_with_roots_receipt_path_and_runner(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                false,
                false,
                true,
                |_| panic!("no elevation"),
            );
            assert!(
                uninst.skipped.iter().any(|s| {
                    s.path == user_managed.display().to_string()
                        && s.reason == CliCleanupItemReason::OwnershipUncertain
                }),
                "uninstall MUST protect managed root when unresolved swap journal exists"
            );
            assert_eq!(fs::read(&journal_path).unwrap(), journal_bytes_before);
            assert_eq!(fs::read(&preserved_tmp).unwrap(), preserved_payload);

            let _ = fs::remove_dir_all(&root);
        });

        // Part B: Post-verification failure path MUST refuse rollback when slot identity cannot be
        // positively proven (changed inode/entry), preserving the new entry untouched!
        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("post-verify-rollback-identity-guard");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar = create_fake_binary(&root.join("bundled/alibai-sidecar"), "0.10.0");
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = root.join("global-managed");
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar, &active_link).unwrap();

            let kp = TestMinisignKeypair::generate();
            let server_v11 = start_version_mock_server(&kp, "0.11.0");
            let feed_v11 = make_test_feed(&server_v11, &kp);

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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

            let raced_payload = b"#!/bin/sh\necho third-party-post-verify\n";
            let raced_id = Arc::new(Mutex::new(None::<(u64, u64)>));
            let raced_id_cb = Arc::clone(&raced_id);
            let _pv_guard1 = set_test_pre_post_verify_hook(&active_link, Box::new(move |al, _cur| {
                // Replace `active_link` right before post-swap verification -> triggers failure
                // AND changes slot identity so rollback MUST refuse to overwrite!
                let tmp = al.with_extension("raced-file");
                fs::write(&tmp, raced_payload).unwrap();
                fs::rename(&tmp, al).unwrap();
                let m = fs::symlink_metadata(al).unwrap();
                *raced_id_cb.lock().unwrap() = Some((m.dev(), m.ino()));
            }));

            let err = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("must not elevate"),
            )
            .await
            .expect_err("post-verify check must fail after external replacement");
            assert_eq!(err.code, "verification_failed");

            let after_meta = fs::symlink_metadata(&active_link).unwrap();
            assert!(
                !after_meta.file_type().is_symlink() && after_meta.is_file(),
                "rollback MUST NOT overwrite active_link when its identity changed"
            );
            assert_eq!(
                (after_meta.dev(), after_meta.ino()),
                raced_id.lock().unwrap().unwrap()
            );
            assert_eq!(fs::read(&active_link).unwrap(), raced_payload);

            // Also test existing standalone upgrade (`0.11.0 -> 0.12.0`) where `managed_current`
            // identity changes right before post-verify -> rollback MUST refuse to overwrite it!
            let managed_current = managed_cli_current_link(&user_managed);
            fs::remove_file(&active_link).unwrap();
            std::os::unix::fs::symlink(&managed_current, &active_link).unwrap();
            let server_v12 = start_version_mock_server(&kp, "0.12.0");
            let feed_v12 = make_test_feed(&server_v12, &kp);
            let alt_target = create_fake_binary(&root.join("alt/alibai"), "0.99.0");
            let alt_cur_id = Arc::new(Mutex::new(None::<(u64, u64)>));
            let alt_cur_id_cb = Arc::clone(&alt_cur_id);
            let alt_target_cb = alt_target.clone();
            let _pv_guard2 = set_test_pre_post_verify_hook(&active_link, Box::new(move |_al, cur| {
                replace_symlink_atomic(&alt_target_cb, cur).unwrap();
                let m = fs::symlink_metadata(cur).unwrap();
                *alt_cur_id_cb.lock().unwrap() = Some((m.dev(), m.ino()));
            }));

            let err2 = perform_standalone_cli_install(
                &ctx,
                &feed_v12,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("must not elevate"),
            )
            .await
            .expect_err("post-verify check must fail when managed_current changed");
            assert_eq!(err2.code, "verification_failed");

            let cur_after = fs::symlink_metadata(&managed_current).unwrap();
            assert_eq!(
                (cur_after.dev(), cur_after.ino()),
                alt_cur_id.lock().unwrap().unwrap(),
                "rollback MUST NOT overwrite managed_current when its identity changed"
            );
            assert_eq!(fs::read_link(&managed_current).unwrap(), alt_target);

            let _ = fs::remove_dir_all(&root);
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn explicit_metadata_recovery_ipc_is_idempotent_and_never_reverts_to_bundled() {
        use crate::cli_install::{
            install_cli_with_roots_receipt_path_and_runner, CliActionOutcomeKind, CliInstallOptions,
        };
        use std::os::unix::fs::PermissionsExt;

        let sandbox = make_private_tmp_sandbox("metadata-recovery-idempotent");
        let uid = current_test_uid();
        let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
        let sidecar = create_fake_binary(
            &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "0.10.0",
        );
        let global_bin = sandbox.join("global-bin");
        fs::create_dir_all(&global_bin).unwrap();
        fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let active_link = global_bin.join("alibai");
        let home_dir = sandbox.join("home");
        let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
        let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
        fs::create_dir_all(managed_cli_versions_dir(&global_managed)).unwrap();
        fs::set_permissions(sandbox.join("global-root"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(global_managed.parent().unwrap(), fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&global_managed, fs::Permissions::from_mode(0o755)).unwrap();

        let v11_dir = managed_cli_versions_dir(&global_managed).join("0.11.0");
        let v11_bin = create_fake_binary(&v11_dir.join("bin/alibai"), "0.11.0");
        fs::set_permissions(&v11_dir, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(v11_dir.join("bin"), fs::Permissions::from_mode(0o755)).unwrap();
        let bin_sha = compute_sha256_hex(&fs::read(&v11_bin).unwrap());
        let archive_sha = "2222222222222222222222222222222222222222222222222222222222222222";
        write_immutable_version_metadata(
            &v11_dir,
            "0.11.0",
            archive_sha,
            &bin_sha,
            "2026-12-15T00:00:00Z",
        )
        .unwrap();
        fs::set_permissions(
            managed_cli_version_metadata_path(&v11_dir),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();

        let global_current = managed_cli_current_link(&global_managed);
        std::os::unix::fs::symlink(&v11_bin, &global_current).unwrap();
        std::os::unix::fs::symlink(&global_current, &active_link).unwrap();

        let run_mock_sh = |shell_cmd: &str| {
            let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
            if out.status.success() {
                ElevatedExecResult::Succeeded
            } else {
                ElevatedExecResult::Failed(String::from_utf8_lossy(&out.stderr).trim().to_owned())
            }
        };

        // 1. First explicit metadata-recovery call recovers BOTH mirrors and keeps standalone 0.11.0.
        let first = install_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            CliInstallOptions {
                repair_only: true,
                metadata_recovery_only: true,
                elevate: true,
                ..Default::default()
            },
            true,
            run_mock_sh,
        );
        assert_eq!(first.outcome, CliActionOutcomeKind::Repaired);
        assert_eq!(first.status.status, CliStatusKind::InstalledStandalone);
        assert_eq!(first.status.active_version.as_deref(), Some("0.11.0"));
        assert!(!first.status.metadata_needs_recovery);
        assert_eq!(fs::read_link(&active_link).unwrap(), global_current);
        assert!(managed_cli_state_path(&global_managed).is_file());
        assert!(managed_cli_receipt_path(&global_managed).is_file());

        // 2. Repeated / stale explicit metadata-recovery call MUST be a pure idempotent no-op:
        //    MUST NOT elevate, MUST keep verified standalone v0.11.0 & link intact, and
        //    MUST NEVER fall through to bundled CLI v0.10.0!
        let repeated = install_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            CliInstallOptions {
                repair_only: true,
                metadata_recovery_only: true,
                elevate: true,
                ..Default::default()
            },
            true,
            |_| panic!("idempotent metadata recovery MUST NOT invoke elevation when already healthy"),
        );
        assert_eq!(repeated.outcome, CliActionOutcomeKind::AlreadyInstalled);
        assert_eq!(repeated.status.status, CliStatusKind::InstalledStandalone);
        assert_eq!(repeated.status.active_version.as_deref(), Some("0.11.0"));
        assert!(!repeated.status.metadata_needs_recovery);
        assert_eq!(fs::read_link(&active_link).unwrap(), global_current);

        // 3. Explicit bundled reinstall (`replace_existing: true, metadata_recovery_only: false`)
        //    MUST STILL work cleanly when the user intentionally requests switching back to bundled!
        let bundled_reinstall = install_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            CliInstallOptions {
                replace_existing: true,
                repair_only: false,
                metadata_recovery_only: false,
                elevate: true,
                user_scope: false,
            },
            true,
            run_mock_sh,
        );
        assert_eq!(bundled_reinstall.outcome, CliActionOutcomeKind::Installed);
        assert_eq!(bundled_reinstall.status.status, CliStatusKind::InstalledBundled);
        assert_eq!(bundled_reinstall.status.active_version.as_deref(), Some("0.10.0"));
        assert_eq!(
            fs::canonicalize(&active_link).unwrap(),
            fs::canonicalize(&sidecar).unwrap()
        );

        // 4. Stale metadata-recovery call when active CLI is NOT standalone (e.g. bundled or missing)
        //    MUST fail safely without rewriting the link or elevating!
        let stale_non_standalone = install_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            CliInstallOptions {
                repair_only: true,
                metadata_recovery_only: true,
                elevate: true,
                ..Default::default()
            },
            true,
            |_| panic!("stale metadata recovery on non-standalone CLI must not elevate"),
        );
        assert_eq!(stale_non_standalone.outcome, CliActionOutcomeKind::Failed);
        assert_eq!(
            stale_non_standalone.status.status,
            CliStatusKind::InstalledBundled
        );

        let _ = fs::remove_dir_all(&sandbox);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn first_user_transition_post_verify_resolution_failure_rolls_back_with_deferred_mirrors() {
        use crate::cli_install::{
            inspect_cli_status_with_roots_and_receipt_path, load_cli_install_receipt_from_path,
            save_cli_install_receipt_to_path,
        };
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let kp = TestMinisignKeypair::generate();
        let server_v11 = start_version_mock_server(&kp, "0.11.0");
        let feed_v11 = make_test_feed(&server_v11, &kp);

        // Part A: Missing new binary right before post-verify on first user-scope transition ->
        // MUST route into common rollback (NOT return early!), restore working bundled CLI v0.10.0,
        // clean up `current`, and keep deferred mirrors (`state.json` absent, `receipt.json` matching bundled)!
        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("post-verify-missing-bin-rollback");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar = create_fake_binary(&root.join("bundled/alibai-sidecar"), "0.10.0");
            let sidecar_canon = fs::canonicalize(&sidecar).unwrap();
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = root.join("global-managed");
            let receipt_file = home_dir.join("cli-install-receipt.json");
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar_canon, &active_link).unwrap();
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &sidecar_canon).unwrap();

            let v11_bin = managed_cli_versions_dir(&user_managed).join("0.11.0/bin/alibai");
            let v11_bin_cb = v11_bin.clone();
            let _pv_guard = set_test_pre_post_verify_hook(
                &active_link,
                Box::new(move |_al, _cur| {
                    // Delete newly activated binary right before post-verify -> canonicalize fails!
                    fs::remove_file(&v11_bin_cb).unwrap();
                }),
            );

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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
                receipt_path_override: Some(&receipt_file),
            };

            let err = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("must not elevate"),
            )
            .await
            .expect_err("missing activated binary must fail post-verify");
            assert_eq!(err.code, "verification_failed");

            // External link MUST be rolled back to working bundled CLI v0.10.0!
            assert_eq!(fs::canonicalize(&active_link).unwrap(), sidecar_canon);
            assert!(
                fs::symlink_metadata(managed_cli_current_link(&user_managed)).is_err(),
                "newly created managed current link must be rolled back when identity proven"
            );
            assert!(
                !managed_cli_state_path(&user_managed).exists(),
                "deferred state.json MUST NOT be published when post-verify fails"
            );
            let rec_after = load_cli_install_receipt_from_path(&receipt_file).unwrap();
            assert_eq!(
                PathBuf::from(&rec_after.target_path),
                sidecar_canon,
                "deferred receipt.json MUST still point to live bundled sidecar"
            );
            let status_after = inspect_cli_status_with_roots_and_receipt_path(
                &active_link,
                Some(&sidecar),
                std::slice::from_ref(&user_bin),
                &[],
                Some(&home_dir),
                Some(&user_managed),
                None,
                &GlobalRootOwnershipPolicy::strict_root(),
                None,
                None,
                Some(&receipt_file),
                false,
                true,
            );
            assert_eq!(status_after.status, CliStatusKind::InstalledBundled);
            assert_eq!(status_after.active_version.as_deref(), Some("0.10.0"));

            let _ = fs::remove_dir_all(&root);
        });

        // Part B: Non-executable new binary with pre-existing `managed_current` -> MUST roll back
        // BOTH `active_link` -> bundled v0.10.0 AND `managed_current` -> prior `0.10.5` losslessly!
        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("post-verify-nonexec-rollback");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar = create_fake_binary(&root.join("bundled/alibai-sidecar"), "0.10.0");
            let sidecar_canon = fs::canonicalize(&sidecar).unwrap();
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = root.join("global-managed");
            let receipt_file = home_dir.join("cli-install-receipt.json");
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar_canon, &active_link).unwrap();
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &sidecar_canon).unwrap();

            let prev_v105_bin = create_fake_binary(
                &managed_cli_versions_dir(&user_managed).join("0.10.5/bin/alibai"),
                "0.10.5",
            );
            let managed_current = managed_cli_current_link(&user_managed);
            std::os::unix::fs::symlink(&prev_v105_bin, &managed_current).unwrap();

            let v11_bin = managed_cli_versions_dir(&user_managed).join("0.11.0/bin/alibai");
            let v11_bin_cb = v11_bin.clone();
            let _pv_guard = set_test_pre_post_verify_hook(
                &active_link,
                Box::new(move |_al, _cur| {
                    // Strip execute bit right before post-verify -> invalid executable!
                    fs::set_permissions(&v11_bin_cb, fs::Permissions::from_mode(0o644)).unwrap();
                }),
            );

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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
                receipt_path_override: Some(&receipt_file),
            };

            let err = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("must not elevate"),
            )
            .await
            .expect_err("non-executable activated binary must fail post-verify");
            assert_eq!(err.code, "verification_failed");

            assert_eq!(fs::canonicalize(&active_link).unwrap(), sidecar_canon);
            assert_eq!(
                fs::read_link(&managed_current).unwrap(),
                prev_v105_bin,
                "pre-existing managed_current MUST be restored losslessly on proven rollback"
            );
            assert!(!managed_cli_state_path(&user_managed).exists());
            assert_eq!(
                PathBuf::from(load_cli_install_receipt_from_path(&receipt_file).unwrap().target_path),
                sidecar_canon
            );

            let _ = fs::remove_dir_all(&root);
        });

        // Part C: Uncertain internal `managed_current` identity during first-transition rollback ->
        // external `active_link` (proven) rolls back to bundled v0.10.0, while raced-in
        // `managed_current` (different inode!) is preserved untouched and mirrors stay clean!
        tauri::async_runtime::block_on(async {
            let root = make_temp_dir("post-verify-uncertain-current-id");
            let home_dir = root.join("home");
            let user_bin = home_dir.join(".local/bin");
            fs::create_dir_all(&user_bin).unwrap();
            let sidecar = create_fake_binary(&root.join("bundled/alibai-sidecar"), "0.10.0");
            let sidecar_canon = fs::canonicalize(&sidecar).unwrap();
            let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
            let global_managed = root.join("global-managed");
            let receipt_file = home_dir.join("cli-install-receipt.json");
            let active_link = user_bin.join("alibai");
            std::os::unix::fs::symlink(&sidecar_canon, &active_link).unwrap();
            save_cli_install_receipt_to_path(&receipt_file, &active_link, &sidecar_canon).unwrap();

            let v11_bin = managed_cli_versions_dir(&user_managed).join("0.11.0/bin/alibai");
            let v11_bin_cb = v11_bin.clone();
            let raced_cur_id = Arc::new(Mutex::new(None::<(u64, u64)>));
            let raced_cur_id_cb = Arc::clone(&raced_cur_id);
            let _pv_guard = set_test_pre_post_verify_hook(
                &active_link,
                Box::new(move |_al, cur| {
                    // Delete v11_bin AND replace `managed_current` with a NEW symlink inode
                    // pointing to the exact same target string -> inode identity mismatch!
                    fs::remove_file(&v11_bin_cb).unwrap();
                    replace_symlink_atomic(&v11_bin_cb, cur).unwrap();
                    let m = fs::symlink_metadata(cur).unwrap();
                    *raced_cur_id_cb.lock().unwrap() = Some((m.dev(), m.ino()));
                }),
            );

            let ctx = StandaloneInstallContext {
                target_link: &active_link,
                sidecar_bin: Some(&sidecar),
                path_dirs: std::slice::from_ref(&user_bin),
                extra_dirs: &[],
                home: Some(&home_dir),
                user_managed_root: &user_managed,
                global_managed_root: &global_managed,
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
                receipt_path_override: Some(&receipt_file),
            };

            let err = perform_standalone_cli_install(
                &ctx,
                &feed_v11,
                None,
                "darwin",
                "aarch64",
                |_, _, _| {},
                |_| panic!("must not elevate"),
            )
            .await
            .expect_err("must fail post-verify");
            assert_eq!(err.code, "verification_failed");

            // External `active_link` rolled back to bundled v0.10.0, deferred mirrors untouched,
            // AND `managed_current` with changed inode preserved untouched!
            assert_eq!(fs::canonicalize(&active_link).unwrap(), sidecar_canon);
            let cur_after = fs::symlink_metadata(managed_cli_current_link(&user_managed)).unwrap();
            assert_eq!(
                (cur_after.dev(), cur_after.ino()),
                raced_cur_id.lock().unwrap().unwrap(),
                "rollback MUST NOT remove/overwrite managed_current when its (dev, ino) changed"
            );
            assert!(!managed_cli_state_path(&user_managed).exists());
            assert_eq!(
                PathBuf::from(load_cli_install_receipt_from_path(&receipt_file).unwrap().target_path),
                sidecar_canon
            );

            let _ = fs::remove_dir_all(&root);
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn rust_and_perl_global_uninstall_parity_rejects_prefix_and_exec_tricks() {
        use crate::cli_install::{
            build_elevated_uninstall_shell_command_with_policy_and_lock, managed_cli_lock_path,
            save_cli_install_receipt_to_path, uninstall_cli_with_roots_receipt_path_and_runner,
            validate_global_managed_cli, CliCleanupItemReason,
        };
        use std::os::unix::fs::PermissionsExt;

        let sandbox = make_private_tmp_sandbox("uninstall-rust-perl-parity");
        let uid = current_test_uid();
        let policy = GlobalRootOwnershipPolicy::for_isolated_test(uid, sandbox.clone());
        let sidecar = create_fake_binary(
            &sandbox.join("Alibai.app/Contents/MacOS/alibai-sidecar"),
            "0.10.0",
        );
        let global_bin = sandbox.join("global-bin");
        fs::create_dir_all(&global_bin).unwrap();
        fs::set_permissions(&global_bin, fs::Permissions::from_mode(0o755)).unwrap();
        let active_link = global_bin.join("alibai");
        let home_dir = sandbox.join("home");
        let user_managed = home_dir.join("Library/Application Support/dev.alibai.desktop/cli");
        let global_managed = sandbox.join("global-root/dev.alibai.desktop/cli");
        fs::create_dir_all(managed_cli_versions_dir(&global_managed)).unwrap();
        for d in [
            sandbox.join("global-root"),
            global_managed.parent().unwrap().to_path_buf(),
            global_managed.clone(),
            managed_cli_versions_dir(&global_managed),
        ] {
            fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let v11_dir = managed_cli_versions_dir(&global_managed).join("0.11.0");
        let v11_bin = create_fake_binary(&v11_dir.join("bin/alibai"), "0.11.0");
        fs::set_permissions(&v11_dir, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(v11_dir.join("bin"), fs::Permissions::from_mode(0o755)).unwrap();
        let global_current = managed_cli_current_link(&global_managed);
        // Broken `current` while valid 0.11.0 exists!
        std::os::unix::fs::symlink(
            managed_cli_versions_dir(&global_managed).join("0.99.0/bin/alibai"),
            &global_current,
        )
        .unwrap();

        let run_mock_sh = |shell_cmd: &str| {
            let out = Command::new("/bin/sh").arg("-c").arg(shell_cmd).output().unwrap();
            if out.status.success() {
                ElevatedExecResult::Succeeded
            } else {
                ElevatedExecResult::Failed(String::from_utf8_lossy(&out.stderr).trim().to_owned())
            }
        };

        // 1. Path-prefix traversal trick: raw target starts with `<global_managed>/` yet
        //    traverses `../../..` to resolve live to bundled sidecar!
        //    BOTH Rust AND Perl MUST reject it as a standalone slot reference and preserve 0.11.0!
        let prefix_trick_target = global_managed.join("../../../Alibai.app/Contents/MacOS/alibai-sidecar");
        assert!(prefix_trick_target.starts_with(&global_managed));
        assert_eq!(
            fs::canonicalize(&prefix_trick_target).unwrap(),
            fs::canonicalize(&sidecar).unwrap()
        );
        std::os::unix::fs::symlink(&prefix_trick_target, &active_link).unwrap();

        // 1A. Rust uninstall with elevated Perl runner:
        let rust_prefix_res = uninstall_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            true,
            true,
            true,
            run_mock_sh,
        );
        assert!(rust_prefix_res.failed.is_empty(), "failed={:?}", rust_prefix_res.failed);
        assert!(
            v11_bin.is_file(),
            "Rust uninstall MUST NOT treat path-prefix-only bundled link as standalone slot; 0.11.0 must be preserved"
        );
        assert!(
            rust_prefix_res.skipped.iter().any(|s| {
                s.path == global_managed.display().to_string()
                    && s.reason == CliCleanupItemReason::OwnershipUncertain
            }),
            "protected global root should be recorded as skipped"
        );

        // 1B. Direct elevated Perl script with the exact same path-prefix traversal link:
        std::os::unix::fs::symlink(&prefix_trick_target, &active_link).unwrap();
        let perl_prefix_cmd = build_elevated_uninstall_shell_command_with_policy_and_lock(
            &[(active_link.clone(), prefix_trick_target.clone())],
            std::slice::from_ref(&active_link),
            Some(&global_managed),
            true,
            &policy,
            true,
        )
        .unwrap();
        let perl_prefix_out = Command::new("/bin/sh")
            .arg("-c")
            .arg(&perl_prefix_cmd)
            .output()
            .unwrap();
        assert_eq!(
            perl_prefix_out.status.code(),
            Some(79),
            "Perl uninstall MUST reject path-prefix traversal trick (exit 79) and preserve 0.11.0 (stderr: {})",
            String::from_utf8_lossy(&perl_prefix_out.stderr)
        );
        assert!(v11_bin.is_file());

        // 2. Raw-parent-inside-root dangling trick (`<global_managed>/bogus-nonexistent`):
        //    Perl MUST reject it (exit 79) and preserve 0.11.0!
        let bogus_inside_root = global_managed.join("bogus-nonexistent");
        std::os::unix::fs::symlink(&bogus_inside_root, &active_link).unwrap();
        let perl_bogus_cmd = build_elevated_uninstall_shell_command_with_policy_and_lock(
            &[(active_link.clone(), bogus_inside_root.clone())],
            std::slice::from_ref(&active_link),
            Some(&global_managed),
            true,
            &policy,
            true,
        )
        .unwrap();
        let perl_bogus_out = Command::new("/bin/sh")
            .arg("-c")
            .arg(&perl_bogus_cmd)
            .output()
            .unwrap();
        assert_eq!(
            perl_bogus_out.status.code(),
            Some(79),
            "Perl uninstall MUST reject raw-parent-inside-root non-current link (stderr: {})",
            String::from_utf8_lossy(&perl_bogus_out.stderr)
        );
        assert!(v11_bin.is_file());

        // 3. Execute-bit-only trick on `current`: point `current` to `versions/0.11.0/bin/alibai`
        //    with execute bit set BUT group/world-writable POSIX mode `0o777`!
        //    BOTH Rust `validate_global_managed_cli` AND Perl `validate_global_managed_current_bin`
        //    MUST reject it and preserve 0.11.0!
        fs::remove_file(&global_current).unwrap();
        std::os::unix::fs::symlink(&v11_bin, &global_current).unwrap();
        fs::set_permissions(&v11_bin, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(
            validate_global_managed_cli(Some(&global_managed), &policy, false).is_none(),
            "Rust validate_global_managed_cli MUST reject world-writable 0o777 executable"
        );
        let perl_world_writable_cmd = build_elevated_uninstall_shell_command_with_policy_and_lock(
            &[],
            std::slice::from_ref(&active_link),
            Some(&global_managed),
            true,
            &policy,
            true,
        )
        .unwrap();
        let perl_ww_out = Command::new("/bin/sh")
            .arg("-c")
            .arg(&perl_world_writable_cmd)
            .output()
            .unwrap();
        assert_eq!(
            perl_ww_out.status.code(),
            Some(79),
            "Perl uninstall MUST reject world-writable 0o777 current binary (exit 79) in parity with Rust (stderr: {})",
            String::from_utf8_lossy(&perl_ww_out.stderr)
        );
        assert!(v11_bin.is_file());

        // Restore POSIX 0o755 and also test unsafe macOS write ACL parity on `versions/0.11.0/bin/alibai`!
        fs::set_permissions(&v11_bin, fs::Permissions::from_mode(0o755)).unwrap();
        #[cfg(target_os = "macos")]
        {
            let acl_add = Command::new("/bin/chmod")
                .args(["+a", "everyone allow write"])
                .arg(&v11_bin)
                .output();
            if acl_add.as_ref().is_ok_and(|o| o.status.success()) {
                assert!(
                    validate_global_managed_cli(Some(&global_managed), &policy, false).is_none(),
                    "Rust validate_global_managed_cli MUST reject unsafe macOS write ACL"
                );
                let perl_acl_cmd = build_elevated_uninstall_shell_command_with_policy_and_lock(
                    &[],
                    std::slice::from_ref(&active_link),
                    Some(&global_managed),
                    true,
                    &policy,
                    true,
                )
                .unwrap();
                let perl_acl_out = Command::new("/bin/sh")
                    .arg("-c")
                    .arg(&perl_acl_cmd)
                    .output()
                    .unwrap();
                assert_eq!(
                    perl_acl_out.status.code(),
                    Some(79),
                    "Perl uninstall MUST reject unsafe macOS write ACL on current target (exit 79) (stderr: {})",
                    String::from_utf8_lossy(&perl_acl_out.stderr)
                );
                assert!(v11_bin.is_file());
                let _ = Command::new("/bin/chmod").args(["-N"]).arg(&v11_bin).output();
            }
        }

        // 4. Valid live authenticated standalone installation uninstall MUST succeed cleanly
        //    through BOTH Rust and elevated Perl while preserving `.lock`!
        std::os::unix::fs::symlink(&global_current, &active_link).unwrap();
        save_cli_install_receipt_to_path(
            &managed_cli_receipt_path(&global_managed),
            &active_link,
            &global_current,
        )
        .unwrap();
        fs::set_permissions(
            managed_cli_receipt_path(&global_managed),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(
            validate_global_managed_cli(Some(&global_managed), &policy, false).is_some(),
            "valid safe standalone installation must pass Rust validation"
        );
        let valid_uninstall = uninstall_cli_with_roots_receipt_path_and_runner(
            &active_link,
            Some(&sidecar),
            std::slice::from_ref(&global_bin),
            &[],
            Some(&home_dir),
            Some(&user_managed),
            Some(&global_managed),
            &policy,
            None,
            None,
            None,
            true,
            true,
            true,
            true,
            run_mock_sh,
        );
        assert!(valid_uninstall.failed.is_empty(), "failed={:?}", valid_uninstall.failed);
        assert!(fs::symlink_metadata(&active_link).is_err());
        assert!(!v11_bin.exists(), "valid standalone installation versions must uninstall cleanly");
        assert!(
            managed_cli_lock_path(&global_managed).is_file(),
            ".lock must remain preserved after clean global uninstall"
        );

        let _ = fs::remove_dir_all(&sandbox);
    }
}
